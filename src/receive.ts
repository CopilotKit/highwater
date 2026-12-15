import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { gunzipSync } from "node:zlib";
import type { ConnectorConfig } from "./config/index.ts";
import { ReceiveError, type ReceiveContext, type Receiver } from "./connectors/types.ts";
import { clientIp } from "./cloudflare.ts";
import { addReported, inTransaction, type Db } from "./db.ts";
import { errorDetail, safeError } from "./errors.ts";
import { pushState, rawExists, writePushed } from "./raw-store.ts";

/**
 * The push path for every source that sends to us (Connector.receive), the counterpart of collect's read: POST to the
 * receiver's path, checked in this order (none of it reads the body until the sender is known):
 *
 *   1. other paths under the receiver's prefix: 404, unread (OTLP logs and traces, which carry prompt content)
 *   2. a rate limit across every sender (requests_per_minute): 429 with Retry-After
 *   3. the ingest key, Authorization: Bearer, compared in constant time: 401
 *   4. the content type and encoding (identity or gzip): 415; the body size before and after gunzip: 413
 *
 * then one transaction: a resent push (same raw-record key) is answered 200 and counted nothing; a new one is prepared
 * against the receiver's state (receiver.prepare), written to the raw store, derived (connector.derive) and its reported
 * usage added. Each request is logged once as `push_request` (connector, outcome, status, counts, ms): never the key,
 * never a person.
 */

type Log = (m: Record<string, unknown>) => void;

export interface PushEndpointOptions {
  connector: ConnectorConfig;
  key: string;
  /** The ingest login: writes this connector's raw records, push state and reported usage only. */
  db: Db;
  timeZone: string;
  log: Log;
  clock?: () => Date;
}

const sha = (s: string) => createHash("sha256").update(s).digest();

/** Is `header` "Bearer <key>"? Both sides are hashed first, so the comparison takes the same time whatever the input. */
export function bearerMatches(header: string | undefined, key: string): boolean {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return timingSafeEqual(sha(m?.[1] ?? ""), sha(key)) && m != null && key.length > 0;
}

/** A token bucket: `perMinute` requests a minute, bursts up to that many. */
export function rateLimiter(perMinute: number, clock: () => number = Date.now): () => { ok: boolean; retryAfterS: number } {
  let tokens = perMinute;
  let at = clock();
  const perMs = perMinute / 60_000;
  return () => {
    const now = clock();
    tokens = Math.min(perMinute, tokens + (now - at) * perMs);
    at = now;
    if (tokens >= 1) {
      tokens -= 1;
      return { ok: true, retryAfterS: 0 };
    }
    return { ok: false, retryAfterS: Math.max(1, Math.ceil((1 - tokens) / perMs / 1000)) };
  };
}

class TooLarge extends Error {
  override readonly name = "TooLarge";
}

/** The body, at most `max` bytes; TooLarge past that (the rest is not read). */
function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let n = 0;
    req.on("data", (b: Buffer) => {
      n += b.length;
      if (n > max) {
        req.pause();
        reject(new TooLarge());
        return;
      }
      parts.push(b);
    });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

/** A request handler for one push connector. Returns false for a path outside its prefix (web.ts goes on to the login gate). */
export function pushEndpoint(o: PushEndpointOptions): (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean> {
  const k = o.connector;
  const rx = k.connector.receive as Receiver<unknown> | undefined;
  const derive = k.connector.derive?.bind(k.connector);
  if (!rx || !derive) throw new Error(`connector ${k.id} does not receive pushes`);
  const { key, db, timeZone, log } = o;
  const clock = o.clock ?? (() => new Date());
  const { maxBodyBytes: max, requestsPerMinute } = rx.limits(k.options);
  const limit = rateLimiter(requestsPerMinute);
  log({ event: "push_endpoint", connector: k.id, path: rx.path, refused_prefix: rx.prefix, max_body_bytes: max, requests_per_minute: requestsPerMinute });

  return async (req, res, url) => {
    if (!url.pathname.startsWith(rx.prefix)) return false;
    const t0 = Date.now();
    const method = req.method ?? "GET";
    const done = (status: number, outcome: string, extra: Record<string, unknown> = {}, headers: Record<string, string | number> = {}, body?: string) => {
      // Close the connection on a refusal: an unread body must not be taken for the next request.
      const close = status >= 400 && !req.complete ? { Connection: "close" } : {};
      res.writeHead(status, { "Content-Type": "application/json", ...headers, ...close }).end(body ?? (status < 400 ? "" : JSON.stringify({ code: status, message: outcome })));
      // A refusal names the client address when the origin lock is on (cloudflare.ts): an accepted push never does.
      const ip = status >= 400 ? clientIp(req) : undefined;
      log({ event: "push_request", connector: k.id, path: url.pathname, method, status, outcome, ms: Date.now() - t0, ...(ip !== undefined ? { ip } : {}), ...extra });
      return true;
    };

    if (url.pathname !== rx.path) return done(404, "not_accepted");
    if (method !== "POST") return done(405, "method", {}, { Allow: "POST" });
    const rate = limit();
    if (!rate.ok) return done(429, "rate_limited", { retry_after_s: rate.retryAfterS }, { "Retry-After": rate.retryAfterS });
    if (!bearerMatches(req.headers.authorization, key)) return done(401, "unauthorized", { reason: req.headers.authorization ? "wrong_key" : "no_key" }, { "WWW-Authenticate": "Bearer" });

    const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (!rx.contentTypes.includes(type)) return done(415, "content_type", { content_type: type.slice(0, 60) });
    const zip = (req.headers["content-encoding"] ?? "identity").toLowerCase();
    if (zip !== "identity" && zip !== "gzip") return done(415, "content_encoding", { content_encoding: zip.slice(0, 30) });
    const declared = Number(req.headers["content-length"] ?? NaN);
    if (declared > max) return done(413, "too_large", { bytes: declared, max });

    let body: Buffer;
    try {
      const raw = await readBody(req, max);
      body = zip === "gzip" ? gunzipSync(raw, { maxOutputLength: max }) : raw;
    } catch (e) {
      // gunzip past maxOutputLength throws a RangeError (ERR_BUFFER_TOO_LARGE).
      if (e instanceof TooLarge || e instanceof RangeError) return done(413, "too_large", { max, gzip: zip === "gzip" });
      return done(400, "unreadable", { error: safeError(e), ...errorDetail(e) });
    }

    const now = clock();
    const ctx: ReceiveContext<unknown> = { id: k.id, options: k.options, now, timeZone, log };
    let record;
    try {
      record = rx.decode(body, type, ctx);
    } catch (e) {
      if (!(e instanceof ReceiveError)) return done(400, "bad_request", { content_type: type, bytes: body.length, error: safeError(e), ...errorDetail(e) });
      return done(400, "bad_request", { content_type: type, bytes: body.length, error: e.message });
    }

    try {
      const r = await inTransaction(db, log, `push ${k.id}`, async (c) => {
        // One push at a time per connector: a receiver's state is read, then written.
        await c.query("select pg_advisory_xact_lock(hashtext($1))", [`push:${k.id}`]);
        if (await rawExists(c, k.id, record.kind, record.key)) return null;
        const stored = rx.prepare ? await rx.prepare(record, pushState(c, k.id), ctx) : record;
        await writePushed(c, k.id, stored);
        const out = derive([stored], { id: k.id, options: k.options, timeZone, window: { from: stored.day ?? "", to: stored.day ?? "", backfill: false }, now, log });
        const rows = await addReported(c, k.id, out.reported ?? []);
        return { stored, out, rows };
      });
      const common = { gzip: zip === "gzip", bytes: body.length, key: record.key.slice(0, 12) };
      if (!r) return done(200, "duplicate", { ...common, ...(rx.describeRecord?.(record) ?? {}) }, { "Content-Type": type }, rx.okBody(type));
      const reported = r.out.reported ?? [];
      return done(
        200,
        "stored",
        {
          ...common,
          ...(rx.describeRecord?.(r.stored) ?? {}),
          reported_rows: r.rows,
          people: new Set(reported.map((u) => u.person)).size,
          models: [...new Set(reported.map((u) => u.model))],
          days: [...new Set(reported.map((u) => u.date))],
          cost: Math.round(reported.filter((u) => u.metric === "cost").reduce((t, u) => t + u.value, 0) * 1e4) / 1e4,
        },
        { "Content-Type": type },
        rx.okBody(type),
      );
    } catch (e) {
      // Retryable for the sender (OTLP retries 503): nothing was stored, the transaction rolled back.
      return done(503, "store_failed", { bytes: body.length, error: safeError(e), ...errorDetail(e) });
    }
  };
}

/**
 * A push source that cannot take pushes here (pushEnvProblem: its key or database login is not set): logged once at
 * start as `push_disabled`, and every request under its prefix is answered 503 unread (`push_request`, outcome
 * "disabled"), so the web service starts and serves everything else.
 */
export function pushDisabled(o: { connector: ConnectorConfig; reason: string; log: Log }): (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean> {
  const rx = o.connector.connector.receive;
  if (!rx) throw new Error(`connector ${o.connector.id} does not receive pushes`);
  o.log({ event: "push_disabled", connector: o.connector.id, path: rx.path, reason: o.reason, answer: 503 });
  return async (req, res, url) => {
    if (!url.pathname.startsWith(rx.prefix)) return false;
    res.writeHead(503, { "Content-Type": "application/json", ...(req.complete ? {} : { Connection: "close" }) }).end(JSON.stringify({ code: 503, message: "disabled" }));
    o.log({ event: "push_request", connector: o.connector.id, path: url.pathname, method: req.method ?? "GET", status: 503, outcome: "disabled" });
    return true;
  };
}
