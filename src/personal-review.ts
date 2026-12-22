import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connectorSecrets, type SpendConfig } from "./config/index.ts";
import { BREX_KINDS, isBrexDashboardUrl, transactionDashboardUrls, type BrexTransaction } from "./connectors/brex/index.ts";
import { PERSONAL_REASON } from "./connectors/spend-source/classify.ts";
import { configuredReviewIdsOf } from "./connectors/spend-source/index.ts";
import { getMarker, putMarker, type Db, type PersonalCharge } from "./db.ts";
import { errorDetail, safeError } from "./errors.ts";
import { fetchWithRetry } from "./http.ts";
import { rawRecord } from "./raw-store.ts";
import { SlackApi } from "./outputs/slack-api.ts";
import { slackEscape as esc } from "./outputs/sinks.ts";
import { addDays, fmtDay, localParts, reachedLocal } from "./time.ts";
import type { FetchLike, LogFn } from "./types.ts";

/**
 * The finance reviewers' private digest of personal-looking card charges (outputs.personal_review).
 *
 * Each morning (outputs.digest.time, the first collect at or after it) the collector sends each reviewer a Slack DM
 * from the bot: the personal-looking charges posted in the last FLAG_WINDOW_DAYS that no reviewer has decided on,
 * each with its merchant, amount, day, cardholder, card, why it was flagged, a link to the dashboard and, for a Brex
 * charge Brex has an expense for, a link to that expense in Brex (brexLinks), and two buttons. It goes only on a day with a charge no digest listed before (flag_digest_item); a day without one sends
 * nothing (`flag_digest_none`). Charges listed before and still undecided come again with the new ones.
 *
 * The buttons post to POST /slack/actions on the web (slackActionsEndpoint), signed with the app's signing secret.
 * "Looks fine" stores `cleared`, "Follow up" stores `follow_up` and replies with a message to paste to the cardholder
 * (followUpDraft); either way the charge is never listed again (flag_review). A decision does not change how the
 * charge is counted: the dashboard's "Mark as company" does that.
 *
 * Privacy: names, cards and merchants go to the reviewers' DMs only. Never to a channel, Notion, the public digest or
 * the log: the log lines here carry counts, transaction ids and Slack's error codes. A dry run sends nothing and logs
 * counts only (`flag_digest_preview`).
 */

/** How far back a digest looks for undecided charges (by posted day). */
export const FLAG_WINDOW_DAYS = 14;
/** The path the app's interactivity request URL names: <web.public_url>/slack/actions. */
export const SLACK_ACTIONS_PATH = "/slack/actions";
export const ACTION_CLEARED = "flag_cleared";
export const ACTION_FOLLOW_UP = "flag_follow_up";
/** One per local day the reviewers' digest was done (`dry-` before it for a dry run's), and one per reviewer it reached. */
const DIGEST_PREFIX = "flag-digest#";
/** Charges per message: two blocks each, plus the heading, under Slack's 50 blocks. */
const ITEMS_PER_MESSAGE = 20;
/** How old a signed request may be (Slack's own advice: five minutes), either way. */
const MAX_SKEW_S = 300;
const MAX_BODY = 64 * 1024;
/** A card vendor's transaction id, as dashboard/review.ts takes it. */
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * A personal-looking charge in the reviewers' digest: `isNew` when no digest listed it before; `connector` the card
 * source that holds it; `brexUrl` its page in the Brex dashboard, when Brex has one for it (brexLinks).
 */
export interface FlagItem extends PersonalCharge {
  isNew: boolean;
  connector?: string;
  brexUrl?: string | null;
}

const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The card as the digest shows it: its name and ••last four, or just ••last four when it has no name of its own. */
function cardText(c: Pick<PersonalCharge, "card" | "cardLast4">): string {
  const four = c.cardLast4 ? `••${c.cardLast4}` : null;
  const named = c.card && c.card !== c.cardLast4 ? c.card : null;
  return named && four ? `${named} (${four})` : (four ?? named ?? "card unknown");
}

/**
 * The message a reviewer pastes to the cardholder after "Follow up": warm and neutral, it asks what the charge was
 * for so it can be categorised, and never says "personal".
 */
export function followUpDraft(c: Pick<PersonalCharge, "cardholder" | "cardLast4" | "card" | "merchant" | "amount" | "day">): string {
  const first = c.cardholder?.trim().split(/\s+/)[0] || "there";
  const card = c.cardLast4 ? `your card ••${c.cardLast4}` : c.card ? `your card ${c.card}` : "your card";
  return `Hi ${first}, quick one from finance: we're tidying up card categorisation and need a short description for this charge on ${card}: ${c.merchant}, ${money(c.amount)} on ${fmtDay(c.day)}. What was it for? Thanks!`;
}

type Block = { type: string; [k: string]: unknown };

/**
 * The digest as Slack messages (Block Kit), ITEMS_PER_MESSAGE charges each. `text` is the notification preview: a
 * count, never a name, card or merchant.
 */
export function flagDigestMessages(items: FlagItem[], dashboard: string | null): { text: string; blocks: Block[] }[] {
  const fresh = items.filter((i) => i.isNew).length;
  const open = items.length - fresh;
  const out: { text: string; blocks: Block[] }[] = [];
  for (let at = 0; at < items.length; at += ITEMS_PER_MESSAGE) {
    const part = items.slice(at, at + ITEMS_PER_MESSAGE);
    const head = at === 0 ? `*Card charges to check:* ${fresh} new${open ? `, ${open} still waiting for a decision` : ""}. Only you can see this message.` : "*Card charges to check* (continued)";
    const blocks: Block[] = [{ type: "section", text: { type: "mrkdwn", text: head } }];
    for (const c of part) {
      const link = dashboard ? ` · <${dashboard}/personal?month=${c.day.slice(0, 7)}|View on the dashboard>` : "";
      // Its page in Brex, to paste to the cardholder and to add a memo or category there later.
      const inBrex = isBrexDashboardUrl(c.brexUrl) && !/[<>|\s]/.test(c.brexUrl) ? ` · <${c.brexUrl}|Open in Brex>` : "";
      const lines = [
        `*${esc(c.merchant)}*  ${money(c.amount)} on ${fmtDay(c.day)}${c.isNew ? "" : "  _(still open)_"}`,
        `${esc(c.cardholder ?? "Cardholder unknown")} · card ${esc(cardText(c))}`,
        `Why flagged: ${esc(c.detail ?? "personal-looking")}${link}${inBrex}`,
      ];
      blocks.push({ type: "section", text: { type: "mrkdwn", text: lines.join("\n") } });
      blocks.push({
        type: "actions",
        block_id: `flag:${c.id}`,
        elements: [
          { type: "button", action_id: ACTION_CLEARED, text: { type: "plain_text", text: "Looks fine" }, style: "primary", value: c.id },
          { type: "button", action_id: ACTION_FOLLOW_UP, text: { type: "plain_text", text: "Follow up" }, value: c.id },
        ],
      });
    }
    out.push({ text: `${items.length} card ${items.length === 1 ? "charge" : "charges"} to check`, blocks });
  }
  return out;
}

/**
 * The undecided personal-looking charges posted in [fromDay, toDay], oldest first: not cleared or followed up here
 * (flag_review), and not marked as company in the dashboard (charge_review business, unless the config's
 * reviewed_charges name it: they win). Refunds are left out.
 */
export async function loadFlagItems(db: Db, fromDay: string, toDay: string, configured: string[]): Promise<FlagItem[]> {
  const r = await db.query<{ id: string; connector: string; day: string; merchant: string; amount: string; card: string | null; card_last4: string | null; cardholder: string | null; detail: string | null; is_new: boolean }>(
    `select h.external_id as id, h.connector, to_char(h.day, 'YYYY-MM-DD') as day, h.merchant, h.amount, h.card, h.card_last4, h.cardholder, h.detail,
       not exists (select 1 from flag_digest_item s where s.id = h.external_id) as is_new
     from held_charge h
     where h.disposition = 'excluded' and h.reason = $1 and h.day between $2 and $3 and h.amount > 0
       and not exists (select 1 from flag_review f where f.id = h.external_id)
       and not exists (select 1 from charge_review r where r.id = h.external_id and r.verdict = 'business' and r.id <> all($4::text[]))
     order by h.day, h.merchant, h.external_id`,
    [PERSONAL_REASON, fromDay, toDay, configured],
  );
  return r.rows.map((x) => ({ id: x.id, connector: x.connector, day: x.day, merchant: x.merchant, amount: Number(x.amount), card: x.card, cardLast4: x.card_last4, cardholder: x.cardholder, detail: x.detail, isNew: x.is_new }));
}

/**
 * Each reviewer's Slack user id: people.<id>.slack_id when a person in the config lists that email, else
 * users.lookupByEmail. null for a reviewer Slack does not know (or when there is no API to ask).
 */
export async function resolveReviewers(config: SpendConfig, api: SlackApi | null): Promise<{ email: string; id: string | null }[]> {
  const out: { email: string; id: string | null }[] = [];
  for (const email of config.outputs.personal_review.reviewers) {
    const person = Object.values(config.people).find((p) => p.emails.includes(email) && p.slack_id);
    out.push({ email, id: person?.slack_id ?? (api ? await api.userIdByEmail(email) : null) });
  }
  return out;
}

export interface FlagDigestOptions {
  config: SpendConfig;
  db: Db;
  env: Record<string, string | undefined>;
  now: Date;
  live: boolean;
  fetchImpl: FetchLike;
  log: LogFn;
  sleep?: (ms: number) => Promise<void>;
  dashboard: string | null;
}

/**
 * Sets each Brex charge's `brexUrl`: its expense's page in the Brex dashboard (brex transactionDashboardUrls), found from
 * the stored transaction (raw store) with that connector's token. Best effort: a source without a token, or a read that
 * fails, leaves its charges without a link and the digest goes as before. Logged as `flag_digest_brex_links` with counts
 * (and Brex's error for a failed read), never a link, a name or a merchant.
 */
async function brexLinks(o: FlagDigestOptions, items: FlagItem[]): Promise<void> {
  const t0 = Date.now();
  for (const k of o.config.connectors.filter((x) => x.type === "brex")) {
    const mine = items.filter((i) => i.connector === k.id);
    if (!mine.length) continue;
    const token = connectorSecrets(k, o.env).token_env;
    if (!token) {
      o.log({ event: "flag_digest_brex_links", connector: k.id, items: mine.length, linked: 0, reason: `no Brex token (${k.auth.token_env ?? "token_env"})` });
      continue;
    }
    try {
      const txs: BrexTransaction[] = [];
      for (const i of mine) {
        const t = (await rawRecord(o.db, k.id, BREX_KINDS.transaction, i.id))?.payload as BrexTransaction | undefined;
        if (t?.id === i.id) txs.push(t);
      }
      const urls = await transactionDashboardUrls(token, txs, o.fetchImpl, o.log);
      for (const i of mine) i.brexUrl = urls.get(i.id) ?? null;
      o.log({ event: "flag_digest_brex_links", connector: k.id, items: mine.length, stored: txs.length, linked: urls.size, ms: Date.now() - t0 });
    } catch (e) {
      o.log({ event: "flag_digest_brex_links", connector: k.id, items: mine.length, linked: 0, error: safeError(e), ms: Date.now() - t0 });
    }
  }
}

/**
 * The reviewers' digest, once per local day at or after outputs.digest.time. Returns whether it failed (a reviewer
 * not reached), so the run can count a failed post; a reviewer reached is remembered, so a retry goes only to the rest.
 */
export async function sendFlagDigest(o: FlagDigestOptions): Promise<{ failed: boolean }> {
  const { config, db, log, now } = o;
  const reviewers = config.outputs.personal_review.reviewers;
  if (!reviewers.length) return { failed: false };
  const tz = config.org.time_zone;
  const local = localParts(now, tz);
  if (!reachedLocal(now, tz, config.outputs.digest.time)) return { failed: false };
  const dayMarker = `${o.live ? "" : "dry-"}${DIGEST_PREFIX}${local.date}`;
  if (await getMarker(db, dayMarker)) return { failed: false };
  const items = await loadFlagItems(db, addDays(local.date, -FLAG_WINDOW_DAYS), local.date, configuredReviewIdsOf(config.connectors));
  const fresh = items.filter((i) => i.isNew).length;
  if (!fresh) {
    await putMarker(db, dayMarker);
    log({ event: "flag_digest_none", open: items.length });
    return { failed: false };
  }
  if (!o.live) {
    await putMarker(db, dayMarker);
    log({ event: "flag_digest_preview", reason: "dry run", reviewers: reviewers.length, items: items.length, new: fresh });
    return { failed: false };
  }
  const tokenEnv = config.outputs.slack.bot_token_env;
  const token = tokenEnv ? o.env[tokenEnv]?.trim() : undefined;
  if (!token) {
    log({ event: "flag_digest_failed", reason: `env var ${tokenEnv} is not set: no bot token`, items: items.length });
    return { failed: true };
  }
  const api = new SlackApi(token, o.fetchImpl, log, o.sleep);
  await brexLinks(o, items);
  const messages = flagDigestMessages(items, o.dashboard);
  let failed = 0;
  let reached = 0;
  let resolved: { email: string; id: string | null }[];
  try {
    resolved = await resolveReviewers(config, api);
  } catch (e) {
    log({ event: "flag_digest_failed", reason: "reviewer lookup", error: safeError(e), items: items.length });
    return { failed: true };
  }
  for (const [i, r] of resolved.entries()) {
    const marker = `${dayMarker}#${r.email}`;
    if (await getMarker(db, marker)) {
      reached++;
      continue;
    }
    if (!r.id) {
      failed++;
      log({ event: "flag_digest_failed", reviewer: i, reason: "no Slack user has this reviewer's email" });
      continue;
    }
    try {
      const dm = await api.openDm(r.id);
      for (const m of messages) await api.postMessage(dm, m.text, m.blocks);
      await putMarker(db, marker);
      reached++;
    } catch (e) {
      failed++;
      log({ event: "flag_digest_failed", reviewer: i, error: safeError(e) });
    }
  }
  if (reached) await db.query("insert into flag_digest_item (id, first_sent_at) select unnest($1::text[]), $2 on conflict do nothing", [items.map((i) => i.id), now]);
  if (!failed) await putMarker(db, dayMarker);
  log({ event: "flag_digest_sent", reviewers: reached, failed, items: items.length, new: fresh, messages: messages.length });
  return { failed: failed > 0 };
}

/** Whether a request is Slack's: signed with the signing secret over `v0:<timestamp>:<body>`, at most five minutes off. */
export function verifySlackSignature(secret: string, h: { timestamp: string | undefined; signature: string | undefined }, body: string, nowMs: number): "ok" | "unsigned" | "stale" | "bad_signature" {
  if (!h.timestamp || !h.signature) return "unsigned";
  const ts = Number(h.timestamp);
  if (!/^\d+$/.test(h.timestamp) || Math.abs(nowMs / 1000 - ts) > MAX_SKEW_S) return "stale";
  const want = Buffer.from(`v0=${createHmac("sha256", secret).update(`v0:${h.timestamp}:${body}`).digest("hex")}`);
  const got = Buffer.from(h.signature);
  return got.length === want.length && timingSafeEqual(got, want) ? "ok" : "bad_signature";
}

/** A button click, as the endpoint takes it from Slack's block_actions payload. */
interface Click {
  user: string;
  action: typeof ACTION_CLEARED | typeof ACTION_FOLLOW_UP;
  id: string;
  responseUrl: string;
}

function parseClick(body: string): Click | null {
  let p: unknown;
  try {
    p = JSON.parse(new URLSearchParams(body).get("payload") ?? "");
  } catch {
    return null;
  }
  if (!p || typeof p !== "object") return null;
  const o = p as { type?: unknown; user?: { id?: unknown }; response_url?: unknown; actions?: { action_id?: unknown; value?: unknown }[] };
  const a = Array.isArray(o.actions) ? o.actions[0] : undefined;
  const action = a?.action_id;
  if (o.type !== "block_actions" || typeof o.user?.id !== "string" || (action !== ACTION_CLEARED && action !== ACTION_FOLLOW_UP)) return null;
  if (typeof a?.value !== "string" || !ID.test(a.value)) return null;
  // The reply goes to Slack only: a response_url anywhere else is refused (no request to a host the payload names).
  if (typeof o.response_url !== "string" || !o.response_url.startsWith("https://hooks.slack.com/")) return null;
  return { user: o.user.id, action, id: a.value, responseUrl: o.response_url };
}

export interface SlackActionsOptions {
  config: SpendConfig;
  /** The web's read login: the charge's details for the reply. */
  db: Db;
  /** The review login (web.review_database_url_env): it stores the decision. Null: clicks are answered, nothing is stored. */
  reviewDb: Db | null;
  env: Record<string, string | undefined>;
  fetchImpl: FetchLike;
  log: LogFn;
  now?: () => number;
}

/** The endpoint, and idle(): resolves once every click answered so far has been acted on. */
export type SlackActionsHandler = ((req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>) & { idle: () => Promise<void> };

/**
 * POST /slack/actions: the digest's buttons (Slack interactivity). Outside the web login: a request is Slack's when
 * it is signed with the signing secret (verifySlackSignature), else 401 and nothing is read. A signed click gets its
 * 200 at once (Slack gives up after 3 s); the rest happens after. The person who clicked must be one of the reviewers
 * (their Slack ids, resolveReviewers); anyone else gets a reply saying so and nothing is stored. The decision is
 * stored in flag_review through the review login; the reply goes to the click's response_url (Slack only): a short
 * confirmation, or for "Follow up" the drafted message. A reply that fails after the decision is stored is logged
 * (`slack_action_reply_failed`), and the decision stands.
 * Logged as `slack_action` (the transaction id and the decision) or `slack_action_refused` (status and why), never
 * the body, a name or the card. Answers (req, res, url) => handled, like the push endpoints (receive.ts).
 */
export function slackActionsEndpoint(o: SlackActionsOptions): SlackActionsHandler {
  const { config, log } = o;
  const secretEnv = config.outputs.personal_review.signing_secret_env;
  const secret = o.env[secretEnv]?.trim() ?? "";
  const tokenEnv = config.outputs.slack.bot_token_env;
  const token = tokenEnv ? o.env[tokenEnv]?.trim() : undefined;
  const api = token ? new SlackApi(token, o.fetchImpl, log) : null;
  const now = o.now ?? Date.now;
  /** The reviewers' Slack ids, found once; a click from an id not among them looks again (a reviewer added to Slack later). */
  let ids: Set<string> | null = null;
  const isReviewer = async (user: string): Promise<boolean> => {
    if (ids?.has(user)) return true;
    ids = new Set((await resolveReviewers(config, api)).flatMap((r) => (r.id ? [r.id] : [])));
    return ids.has(user);
  };
  const reply = async (responseUrl: string, text: string) => {
    await fetchWithRetry(o.fetchImpl, "slack", responseUrl, { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }), path: "response_url", tries: 2 });
  };
  const send = (res: ServerResponse, status: number, text = "") => {
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end(text);
  };

  /** Clicks answered but not yet acted on. */
  const pending = new Set<Promise<void>>();

  const handler = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    if (url.pathname !== SLACK_ACTIONS_PATH) return false;
    const refuse = (status: number, reason: string) => {
      log({ event: "slack_action_refused", status, reason });
      send(res, status, status === 401 ? "unauthorized\n" : status === 405 ? "only POST\n" : "refused\n");
      return true;
    };
    if (!config.outputs.personal_review.reviewers.length) return refuse(404, "no reviewers configured");
    if (!secret) return refuse(503, `env var ${secretEnv} is not set`);
    if (req.method !== "POST") return refuse(405, "method");
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > MAX_BODY) return refuse(413, "body_too_large");
    }
    const ts = req.headers["x-slack-request-timestamp"];
    const sig = req.headers["x-slack-signature"];
    const verdict = verifySlackSignature(secret, { timestamp: typeof ts === "string" ? ts : undefined, signature: typeof sig === "string" ? sig : undefined }, body, now());
    if (verdict !== "ok") return refuse(401, verdict);
    const click = parseClick(body);
    if (!click) return refuse(400, "not a digest button click");
    // Slack wants an answer within 3 s: answer now, then decide (the outcome goes back through response_url).
    send(res, 200);
    const work = decide(click).finally(() => pending.delete(work));
    pending.add(work);
    return true;
  };

  /** Act on a signed click after Slack has had its 200. Never throws: every outcome is logged, and replied when it can be. */
  async function decide(click: Click): Promise<void> {
    const t0 = Date.now();
    const tell = async (text: string) => {
      try {
        await reply(click.responseUrl, text);
      } catch (e) {
        log({ event: "slack_action_reply_failed", level: "error", id: click.id, error: safeError(e) });
      }
    };
    let decision: "cleared" | "follow_up" | null = null;
    let text: string;
    try {
      if (!(await isReviewer(click.user))) {
        log({ event: "slack_action_refused", status: 200, reason: "not_reviewer", id: click.id });
        return await tell("Only the finance reviewers can decide on these charges. Nothing was changed.");
      }
      const row = (await o.db.query<{ day: string; merchant: string; amount: string; card: string | null; card_last4: string | null; cardholder: string | null }>(
        "select to_char(day, 'YYYY-MM-DD') as day, merchant, amount, card, card_last4, cardholder from held_charge where external_id = $1 and reason = $2 limit 1",
        [click.id, PERSONAL_REASON],
      )).rows[0];
      if (!row) {
        log({ event: "slack_action_refused", status: 200, reason: "no_charge", id: click.id });
        return await tell("That charge is no longer flagged, so there is nothing to decide.");
      }
      if (!o.reviewDb) {
        log({ event: "slack_action_refused", status: 200, reason: "no review login (web.review_database_url_env)", id: click.id });
        return await tell("Decisions can't be stored right now (the review login is not set up). Nothing was changed.");
      }
      decision = click.action === ACTION_CLEARED ? "cleared" : "follow_up";
      await o.reviewDb.query(
        "insert into flag_review (id, decision, reviewed_by) values ($1, $2, $3) on conflict (id) do update set decision = excluded.decision, reviewed_by = excluded.reviewed_by, reviewed_at = now()",
        [click.id, decision, click.user],
      );
      const c = { ...row, amount: Number(row.amount), cardLast4: row.card_last4 };
      const what = `${esc(c.merchant)}, ${money(c.amount)} on ${fmtDay(c.day)}`;
      text =
        decision === "cleared"
          ? `Marked as looks fine: ${what}. It won't come back in the digest.`
          : `Marked for follow-up: ${what}. Copy this and send it to ${esc(c.cardholder ?? "the cardholder")} as a DM:\n\`\`\`${esc(followUpDraft(c))}\`\`\``;
    } catch (e) {
      const { code } = errorDetail(e);
      log({ event: "slack_action_failed", level: "error", id: click.id, error: safeError(e), ...(code != null ? { code } : {}), ms: Date.now() - t0 });
      return await tell("Something went wrong and the decision was not saved. Please try the button again.");
    }
    // The decision is stored: a failed reply is logged, never undone.
    await tell(text);
    log({ event: "slack_action", id: click.id, decision, ms: Date.now() - t0 });
  }

  /** Resolves once every click taken so far has been acted on (tests; a clean shutdown). */
  const idle = async () => {
    while (pending.size) await Promise.all([...pending]);
  };
  return Object.assign(handler, { idle });
}
