import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebUser } from "../auth/index.ts";
import type { SpendConfig } from "../config/index.ts";
import { classifyCharge, type ReviewedCharge } from "../connectors/spend-source/classify.ts";
import { configuredReviewIdsOf } from "../connectors/spend-source/index.ts";
import { storeChargeReview, type Db, type HeldClassification, type HeldForReview } from "../db.ts";
import { errorDetail, safeError } from "../errors.ts";

/**
 * POST /api/charges/:id/review: an admin's answer about one card charge, by the card vendor's transaction id. The
 * dashboard's [X] on a personal-looking charge ("Mark as company") sends {"verdict":"business"}. The review is stored
 * (charge_review) and the held charge classified again in one transaction, through the web's review login; every
 * later derive applies it too (classify.ts mergeReviews), so it survives collect and rederive.
 *
 * Refused: anyone but an admin (404, the same as an unknown path: dashboard/serve.ts adminOnly); a method other than
 * POST (405); a request whose Origin is not web.public_url's, or that a browser marks as cross-site (403: the session
 * cookie is SameSite=Lax, and this is the second check); a body that is not JSON (415: a plain form cannot send one,
 * and a cross-site script cannot without a CORS preflight, which is never answered); a bad body or id (400); a charge
 * the config's reviewed_charges decide (409: the config wins); no held charge with the id (404).
 * Logged as `charge_reviewed` (id, verdict, reason, who) or `charge_review_refused` (status and why, never the body).
 */
export type ReviewHandler = (req: IncomingMessage, res: ServerResponse, user: WebUser, id: string) => Promise<void>;

/** The address of a review: /api/charges/<transaction id>/review. */
export const REVIEW_PATH = /^\/api\/charges\/([^/]+)\/review$/;

/** A card vendor's transaction id: letters, digits and _ . : - only. */
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** The longest body read. {"verdict":"business"} is 22 bytes. */
const MAX_BODY = 2048;
const MAX_CATEGORY = 120;

const HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

class Refused extends Error {
  readonly status: number;
  readonly why: string;
  constructor(status: number, why: string, message: string) {
    super(message);
    this.status = status;
    this.why = why;
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) throw new Refused(413, "body_too_large", "the request body is too large");
  }
  return body;
}

/** The review a body asks for: {"verdict":"business"|"personal", "category"?: string}. */
function parseReview(body: string): { verdict: ReviewedCharge["verdict"]; category: string | null } {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    throw new Refused(400, "bad_json", "the body is not JSON");
  }
  const o = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  const verdict = o?.verdict;
  if (verdict !== "business" && verdict !== "personal") throw new Refused(400, "bad_verdict", 'verdict must be "business" or "personal"');
  const category = o?.category ?? null;
  if (category !== null && (typeof category !== "string" || !category.trim() || category.length > MAX_CATEGORY)) throw new Refused(400, "bad_category", `category must be a non-empty string of at most ${MAX_CATEGORY} characters`);
  return { verdict, category: category?.trim() ?? null };
}

/** The held charge as classify.ts sees it with this one review (a reviewed charge is always excluded, before every rule). */
function classifyWith(review: ReviewedCharge): (h: HeldForReview) => HeldClassification {
  return (h) => {
    const cls = classifyCharge({ id: h.externalId, descriptor: h.merchant, merchantName: "", mcc: h.mcc, cardName: h.card, amount: h.amount }, { reviewed: [review], merchants: [], exclude: [] });
    return cls.disposition === "excluded" ? { disposition: "excluded", reason: cls.reason, detail: cls.detail ?? null } : { disposition: "unclassified", reason: null, detail: null };
  };
}

export function reviewEndpoint(o: { config: SpendConfig; db: Db; log: (m: Record<string, unknown>) => void }): ReviewHandler {
  const { log, db } = o;
  const origin = o.config.web.public_url ? new URL(o.config.web.public_url).origin : null;
  // Charges the config decides, whatever the verdict: a click never overrides them.
  const configured = new Set(configuredReviewIdsOf(o.config.connectors));

  return async (req, res, user, rawId) => {
    const t0 = Date.now();
    const method = req.method ?? "GET";
    const send = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { ...HEADERS, ...headers }).end(`${JSON.stringify(body)}\n`);
    };
    let id: string | null = null;
    try {
      if (!user.admin) {
        log({ event: "web_not_found", path: "/api/charges/:id/review", reason: "admin_only", admin: false });
        return send(404, { ok: false, error: "not found" });
      }
      if (method !== "POST") throw new Refused(405, "method", "only POST");
      if (!origin || req.headers.origin !== origin) throw new Refused(403, "origin", "cross-site request refused");
      const site = req.headers["sec-fetch-site"];
      if (site != null && site !== "same-origin") throw new Refused(403, "sec_fetch_site", "cross-site request refused");
      if (!/^application\/json(\s*;|$)/i.test(req.headers["content-type"] ?? "")) throw new Refused(415, "content_type", "send the body as application/json");
      try {
        id = decodeURIComponent(rawId);
      } catch {
        throw new Refused(400, "bad_id", "not a transaction id");
      }
      if (!ID.test(id)) throw new Refused(400, "bad_id", "not a transaction id");
      const asked = parseReview(await readBody(req));
      if (configured.has(id)) throw new Refused(409, "configured", "the config's reviewed_charges decide this charge: change it there");
      const review: ReviewedCharge = { id, verdict: asked.verdict, category: asked.category, note: `${asked.verdict === "business" ? "marked company" : "marked personal"} in the dashboard by ${user.email}` };
      const held = await storeChargeReview(db, log, { ...review, reviewedBy: user.email }, classifyWith(review));
      if (held == null) throw new Refused(404, "no_charge", "no held charge has this transaction id");
      const reason = held[0]?.reason ?? null;
      log({ event: "charge_reviewed", id, verdict: review.verdict, category: review.category, reason, held: held.length, by: user.email, ms: Date.now() - t0 });
      return send(200, { ok: true, id, verdict: review.verdict, reason });
    } catch (e) {
      if (e instanceof Refused) {
        log({ event: "charge_review_refused", ...(id ? { id } : {}), method, status: e.status, reason: e.why, by: user.email });
        return send(e.status, { ok: false, error: e.message }, e.status === 405 ? { Allow: "POST" } : {});
      }
      const { code, stack } = errorDetail(e);
      log({ event: "charge_review_failed", ...(id ? { id } : {}), error: safeError(e), ...(code != null ? { code } : {}), ...(stack != null ? { stack } : {}), ms: Date.now() - t0 });
      if (!res.headersSent) send(503, { ok: false, error: "the review could not be stored; try again" });
    }
  };
}
