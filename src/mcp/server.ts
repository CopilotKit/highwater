import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { objectFromShape, safeParse } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { emailForLog } from "../auth/index.ts";
import type { SpendConfig } from "../config/index.ts";
import { readRuns } from "../dashboard/queries.ts";
import { errorFields } from "../errors.ts";
import { sourceFreshness } from "../freshness.ts";
import { PRODUCT } from "../name.ts";
import { rateLimiter } from "../receive.ts";
import { projectArgs, registerGuard } from "./audit.ts";
import { readUtf8Body } from "./body.ts";
import { requestIp } from "./ip.ts";
import { keyedLimiter } from "./limits.ts";
import { bearerOf, mayRun, resolvePrincipal } from "./principal.ts";
import { asOf } from "./read.ts";
import { envelope, toolResult } from "./redact.ts";
import { insertAudit } from "./store.ts";
import { type LogFn, type McpTool, type McpWiring, type Principal, ToolError, type ToolErrorCode, type ToolOutcome, type ToolResult } from "./types.ts";

/**
 * The /mcp endpoint (spec section 7 step 8, sections 8 and 9): Streamable HTTP, stateless (every request carries its
 * bearer token and is checked on its own; a fresh McpServer per request). In order: the per-address limit on failed
 * authentications (an address over it is refused before any token lookup; a valid token never counts), the principal
 * (resolvePrincipal; any failure is 401 with the same WWW-Authenticate header, so the client can start the OAuth flow
 * again), the global rate limit (valid tokens only), the per-grant rate limit (each 429 audited), then the MCP
 * request. tools/call runs through this
 * module's own handler, never the SDK's, so lookup, scope, input validation, the row cap, the result envelope and the
 * audit are ours: every tools/call writes exactly one mcp_audit row (the audit projection of its arguments, never a raw
 * free-text value) and one mcp_call log line (argument names only). That row is owed from the moment the call spends a
 * per-grant token, so a tools/call the SDK refuses before our handler runs is audited too. One path writes every owed
 * row (answerAudited, through the request's Exchange): when the row cannot be written, the answer it was meant to
 * cover is replaced by the fixed 500 internal. A parse error, an oversize body and a batch are refused before the token
 * is spent. Errors are fixed codes, never a message.
 */

/** A request body larger than this is refused (no tool takes more than a few small arguments). */
const MAX_BODY = 1024 * 1024;

export interface McpEndpointOptions {
  /** The live config object: web.auth and web.mcp are read on every request. */
  config: SpendConfig;
  wiring: McpWiring;
  log: LogFn;
  now: () => Date;
  /** The audit HMAC key (audit.ts auditKeyFrom over McpWiring.sessionSecret). */
  auditKey: Buffer;
  /** The Cloudflare origin lock is on: picks where the client address for the per-address limit comes from (requestIp). */
  cloudflareOn: boolean;
}

export type McpCallResult = {
  [k: string]: unknown;
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
};

/**
 * The key of the per-address failed-authentication bucket: an IPv4 address as it is; an IPv6 address by its /64 (one
 * client's usual allocation, so rotating addresses inside it does not reset the limit). An IPv4-mapped IPv6 address
 * is its IPv4 address.
 */
function ipBucket(ip: string): string {
  const addr = ip.split("%")[0];
  if (isIP(addr) !== 6) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (mapped) return mapped[1];
  // A dotted IPv4 tail fills the last two groups (it never reaches the /64).
  const groups = (s: string) => (s ? s.split(":") : []).flatMap((g) => (g.includes(".") ? ["0", "0"] : [g]));
  const [head, tail] = addr.split("::");
  const h = groups(head);
  const full = tail === undefined ? h : [...h, ...Array<string>(8 - h.length - groups(tail).length).fill("0"), ...groups(tail)];
  return `${full
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(":")}::/64`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v != null && typeof v === "object" && !Array.isArray(v);

/** A fixed-code error result (no envelope). */
export const toolError = (code: ToolErrorCode): McpCallResult => ({ content: [{ type: "text", text: code }], structuredContent: { error: code }, isError: true });

class TooLarge extends Error {}

/** One mcp_audit row and its mcp_call line. */
interface AuditEntry {
  tool: string;
  outcome: ToolOutcome;
  rows: number;
  admin: boolean;
  args: Record<string, unknown>;
  argNames: string[];
  ms: number;
  ran: boolean;
  code?: ToolErrorCode;
  /** false only when the answer this entry covers did not reach the client (asInternal); absent: delivered. */
  delivered?: false;
}

/** The audit side of one /mcp request whose per-grant token is spent (see exchange in mcpEndpoint). */
interface Exchange {
  /** callTool takes the row; false when the server already owns it (the request is answered; the tool must not run). */
  claim(): boolean;
  /** callTool's audit entry: the exchange writes it before callTool's answer leaves. */
  result(e: AuditEntry): void;
  /** serve resolved. */
  served(): void;
  /** serve threw. */
  failed(): void;
  /** Resolves when the owed row (if any) is written and the answer is out. */
  done(): Promise<void>;
}

/** The head of every fixed /mcp answer (the server's own, never the SDK's): JSON, never cached. */
const fixedHead = (extra: Record<string, string> = {}) => ({ "Content-Type": "application/json", "Cache-Control": "no-store", ...extra });
const INTERNAL_HEAD = fixedHead();
const INTERNAL_BODY = JSON.stringify({ error: "internal" });

/**
 * The entry when the answer that left is the fixed 500 (or none): outcome error, code internal, since the client did
 * not get the answer. Everything the tool did is kept (tool, args, ms, ran, and the rows and admin flag it produced):
 * the trail never loses that a tool ran (an operate tool may have committed). `rows` is what the tool produced;
 * `delivered: false` (mcp_audit.delivered, the mcp_call line) says the client did not get it.
 */
const asInternal = (e: AuditEntry): AuditEntry => ({ ...e, outcome: "error", code: "internal", delivered: false });

/** Where an answer's release failed: its own write threw (replay, fixed), or the connection closed before it finished. */
type ReleaseStage = "replay" | "fixed" | "send" | "closed";

/** Writes an answer; returns the stage when its write failed (the connection is then destroyed), else null. */
type Release = () => ReleaseStage | null;

/** How the release ended: null when the response finished (all of it handed to the connection), else "closed". */
const released = (res: ServerResponse): Promise<ReleaseStage | null> =>
  new Promise((resolve) => {
    if (res.writableFinished) return resolve(null);
    if (res.destroyed) return resolve("closed");
    const finish = () => {
      res.off("close", close);
      resolve(null);
    };
    const close = () => {
      res.off("finish", finish);
      resolve(res.writableFinished ? null : "closed");
    };
    res.once("finish", finish);
    res.once("close", close);
  });

/**
 * The handler for /mcp; false for any other path (or when the MCP is turned off). Only POST is served: the endpoint is
 * stateless, so a GET stream could never carry a message and there is no session to DELETE (both are 405).
 */
export function mcpEndpoint(o: McpEndpointOptions): (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean> {
  const { config, wiring, log, now, auditKey, cloudflareOn } = o;
  for (const t of wiring.tools) registerGuard(t);
  const byName = new Map(wiring.tools.map((t) => [t.name, t]));
  if (byName.size !== wiring.tools.length) throw new Error("mcp: two tools share a name");
  const clockMs = () => now().getTime();
  const global = rateLimiter(config.web.mcp.global_requests_per_minute, clockMs);
  const perIp = keyedLimiter(config.web.mcp.ip_auth_failures_per_minute, clockMs);
  const perGrant = keyedLimiter(config.web.mcp.requests_per_minute, clockMs);
  /**
   * A log line on the audited answer path: a sink that throws never stands between a claimed call and its row or its
   * answer (the line is lost, the row and the answer are not).
   */
  const say = (fields: Record<string, unknown>) => {
    try {
      log(fields);
    } catch {
      // A log sink that throws: the audit and the answer go on.
    }
  };
  /**
   * Token lookups in flight per address. Each one holds a token taken from the address's failed-authentication bucket
   * before it starts (given back when the token checks out), so however many requests arrive at once, at most that
   * bucket's size of lookups run per address; a request that finds the bucket empty while lookups are in flight waits
   * for one to settle (a refund may free a token) instead of being refused, so valid tokens are never throttled.
   */
  const lookups = new Map<string, { n: number; settled: Promise<void>; wake: () => void }>();
  const settleable = () => {
    let wake = () => {};
    const settled = new Promise<void>((r) => (wake = r));
    return { settled, wake };
  };
  async function reserveLookup(ip: string): Promise<{ ok: boolean; retryAfterS: number }> {
    for (;;) {
      const got = perIp(ip);
      if (got.ok) {
        const l = lookups.get(ip) ?? { n: 0, ...settleable() };
        l.n++;
        lookups.set(ip, l);
        return got;
      }
      const l = lookups.get(ip);
      if (!l) return got;
      await l.settled;
    }
  }
  function releaseLookup(ip: string, refund: boolean): void {
    if (refund) perIp.refund(ip);
    const l = lookups.get(ip);
    if (!l) return;
    l.n--;
    const { wake } = l;
    if (l.n === 0) lookups.delete(ip);
    else Object.assign(l, settleable());
    wake();
  }

  const challenge = () => `Bearer resource_metadata="${config.web.public_url ?? ""}/.well-known/oauth-protected-resource", scope="highwater:read"`;
  /** Every fixed /mcp answer the server writes itself (fixedHead: never cached). */
  const answer = (res: ServerResponse, status: number, body: unknown, extra?: Record<string, string>) => res.writeHead(status, fixedHead(extra)).end(JSON.stringify(body));
  const unauthorized = (res: ServerResponse) => answer(res, 401, { error: "invalid_token" }, { "WWW-Authenticate": challenge() });
  const tooMany = (res: ServerResponse, retryAfterS: number) => answer(res, 429, { error: "rate_limited" }, { "Retry-After": String(retryAfterS) });
  const internalError = (res: ServerResponse) => answer(res, 500, { error: "internal" });
  const rpcError = (res: ServerResponse, status: number, code: number, message: string) => answer(res, status, { jsonrpc: "2.0", id: null, error: { code, message } });

  /**
   * The projection of arguments that have not passed validation as a whole: a known field that passes its own schema
   * is projected as its audit kind says; a known field that fails is kept by name only; unknown fields (their names are
   * client text) are only counted.
   */
  function unsafeProjection(t: McpTool, args: Record<string, unknown>): { args: Record<string, unknown>; names: string[] } {
    const out: Record<string, unknown> = {};
    const names: string[] = [];
    let unknown = 0;
    for (const [k, v] of Object.entries(args)) {
      const schema = Object.hasOwn(t.input, k) ? t.input[k] : undefined;
      if (!schema) {
        unknown++;
        continue;
      }
      names.push(k);
      if (safeParse(schema, v).success) Object.assign(out, projectArgs({ [k]: t.audit[k] }, { [k]: v }, auditKey));
      else out[k] = { invalid: true };
    }
    if (unknown) out._unknown_fields = unknown;
    return { args: out, names };
  }

  /**
   * The one path that writes the audit row a spent per-grant token owes, then answers: `send` when the row was
   * written, else `fixed` (the fixed 500 internal) in its place, so the answer the row was meant to cover never leaves
   * unaudited. The per-grant 429 answers here directly, every tools/call through its Exchange. The mcp_call line (and
   * mcp_admin_call when a flagged principal's tool ran) records the answer that leaves: when the row fails, that is the
   * fixed 500 (asInternal: error, internal, with what the tool did kept), never the entry's own outcome. Never throws on a failed insert (logged as
   * mcp_audit_failed, with the outcome the lost row would have held).
   *
   * The row is written before the answer leaves, so its `delivered` can only say the answer was released to the
   * connection. With `track`, the release is then watched: when the answer's write fails or the connection closes before
   * the response finishes, the call gets one mcp_undelivered line (with the stage) and a follow-up row, appended
   * (mcp_audit is insert-only for highwater_mcp): the same call_id and identifying fields, delivered false, outcome
   * error, code internal. No follow-up when the first row was never written (the mcp_call line already says so).
   */
  async function answerAudited(p: Principal, e: AuditEntry, res: ServerResponse, send: Release, fixed: Release, track = true): Promise<void> {
    const callId = randomUUID();
    const row = (x: AuditEntry) => ({ callId, at: now(), grantId: p.grantId, clientId: p.clientId, person: p.person, tool: x.tool, args: x.args, outcome: x.outcome, rows: x.rows, admin: x.admin, ran: x.ran, delivered: x.delivered !== false, ms: x.ms });
    let audited = true;
    try {
      await insertAudit(wiring.db, row(e));
    } catch (err) {
      audited = false;
      say({ event: "mcp_audit_failed", tool: e.tool, outcome: e.outcome, grant_id: p.grantId, call_id: callId, ...errorFields(err) });
    }
    const got = audited ? e : asInternal(e);
    say({ event: "mcp_call", tool: got.tool, outcome: got.outcome, ...(got.code ? { code: got.code } : {}), rows: got.rows, admin: got.admin, ran: got.ran, delivered: got.delivered !== false, ms: Math.round(got.ms), grant_id: p.grantId, client_id: p.clientId, ...emailForLog(p.person), args: got.argNames, call_id: callId });
    if (got.ran && (p.admin || p.operate)) say({ event: "mcp_admin_call", tool: got.tool, grant_id: p.grantId, admin: p.admin, operate: p.operate, ...emailForLog(p.person) });
    // A connection already destroyed (the client left while the row was written) can never carry the answer. Node 22
    // still marks a write to it as finished (writableFinished true), so the release cannot be judged after the write.
    const gone = res.destroyed;
    const wrote = (audited ? send : fixed)();
    if (!audited || !track) return;
    const stage = wrote ?? (gone ? "closed" : await released(res));
    if (!stage) return;
    const f = asInternal(got);
    say({ event: "mcp_undelivered", tool: f.tool, outcome: f.outcome, code: f.code, ran: f.ran, delivered: false, stage, grant_id: p.grantId, client_id: p.clientId, call_id: callId });
    try {
      await insertAudit(wiring.db, row(f));
    } catch (err) {
      say({ event: "mcp_audit_failed", tool: f.tool, outcome: f.outcome, grant_id: p.grantId, stage: "follow_up", call_id: callId, ...errorFields(err) });
    }
  }

  /**
   * tools/call, in this order: lookup, scope, validation, run, row cap, envelope. It never writes the audit row: it
   * hands its entry to the request's Exchange (x.result), which writes it before the answer leaves. `x.claim()` runs
   * first, synchronously; when it fails the server already owns the row and has answered, so the tool never runs.
   */
  async function callTool(p: Principal, x: Exchange, name: unknown, rawArgs: unknown): Promise<McpCallResult> {
    if (!x.claim()) return toolError("internal");
    const t0 = performance.now();
    const ms = () => performance.now() - t0;
    /** Hand the audit entry to the exchange, then answer `out` (the exchange swaps in the 500 if the row fails). */
    const done = async (e: AuditEntry, out: McpCallResult): Promise<McpCallResult> => {
      x.result(e);
      return out;
    };
    const t = typeof name === "string" ? byName.get(name) : undefined;
    if (!t) return done({ tool: "-", outcome: "bad_input", code: "not_found", rows: 0, admin: false, args: {}, argNames: [], ms: ms(), ran: false }, toolError("not_found"));
    const args = rawArgs === undefined ? {} : rawArgs;
    if (!isRecord(args)) return done({ tool: t.name, outcome: "bad_input", code: "bad_input", rows: 0, admin: false, args: {}, argNames: [], ms: ms(), ran: false }, toolError("bad_input"));
    if (!mayRun(p, t)) {
      const u = unsafeProjection(t, args);
      return done({ tool: t.name, outcome: "denied_scope", code: "denied_scope", rows: 0, admin: false, args: u.args, argNames: u.names, ms: ms(), ran: false }, toolError("denied_scope"));
    }
    const unknownKey = Object.keys(args).some((k) => !Object.hasOwn(t.input, k));
    const parsed = unknownKey ? null : safeParse(objectFromShape(t.input), args);
    if (!parsed || !parsed.success || !isRecord(parsed.data)) {
      // The zod issues are never sent or logged: they can quote the value.
      const u = unsafeProjection(t, args);
      return done({ tool: t.name, outcome: "bad_input", code: "bad_input", rows: 0, admin: false, args: u.args, argNames: u.names, ms: ms(), ran: false }, toolError("bad_input"));
    }
    const input = parsed.data;
    const kept = projectArgs(t.audit, input, auditKey);
    const names = Object.keys(input).filter((k) => input[k] !== undefined);
    const at = now();
    // The run and everything after it share this try: a failure after the run (a malformed result, the envelope) is
    // a post-run failure of a call that ran (an operate tool may have committed), audited with the tool's own
    // arguments and duration, never left to the handler's catch as a call that did not run.
    let ran = false;
    // What the tool produced, once it ran: every later path (row cap, post-run failure) records it (016_mcp.sql rows).
    let produced = { rows: 0, admin: false };
    try {
      const result: ToolResult = await t.run({ principal: p, now: at, config, readDb: wiring.readDb, mcpDb: wiring.db, log }, input);
      ran = true;
      produced = { rows: typeof result?.rows === "number" ? result.rows : 0, admin: result?.admin === true };
      if (result.rows > config.web.mcp.max_rows) {
        // A tool bug (each tool caps its own list): its rows are withheld (the client gets internal). `rows` and `admin`
        // are what the tool produced, as on every other path (asInternal).
        say({ event: "mcp_tool_failed", tool: t.name, grant_id: p.grantId, stage: "row_cap", rows: result.rows, max_rows: config.web.mcp.max_rows });
        return done({ tool: t.name, outcome: "error", code: "internal", ...produced, args: kept, argNames: names, ms: ms(), ran: true }, toolError("internal"));
      }
      // Freshness is best effort: when it cannot be read the result still goes out, marked not fresh with no as_of.
      let a: { as_of: string | null; fresh: boolean } = { as_of: null, fresh: false };
      try {
        const runs = await readRuns(wiring.readDb);
        a = asOf(runs, config.org.time_zone, sourceFreshness(config, runs, at));
      } catch (e) {
        say({ event: "mcp_freshness_failed", tool: t.name, grant_id: p.grantId, ...errorFields(e) });
      }
      // The envelope is spread last: a tool's data can never replace as_of, fresh, truncated or basis.
      const structured = { ...result.data, ...envelope({ as_of: a.as_of, fresh: a.fresh, truncated: result.truncated }) };
      return done({ tool: t.name, outcome: "ok", rows: result.rows, admin: result.admin, args: kept, argNames: names, ms: ms(), ran: true }, toolResult(structured, result.admin));
    } catch (e) {
      // A tool's own refusal: the fixed code, audited as bad_input (as the unknown-tool not_found above); no message.
      // The run refused, so the call did not run (no mcp_admin_call), like every other bad_input.
      if (!ran && e instanceof ToolError) return done({ tool: t.name, outcome: "bad_input", code: e.code, rows: 0, admin: false, args: kept, argNames: names, ms: ms(), ran: false }, toolError(e.code));
      // The row first: a log sink that throws never leaves the claimed call without its entry.
      const out = done({ tool: t.name, outcome: "error", code: "internal", ...produced, args: kept, argNames: names, ms: ms(), ran: true }, toolError("internal"));
      say({ event: "mcp_tool_failed", tool: t.name, grant_id: p.grantId, stage: ran ? "post_run" : "run", ...errorFields(e) });
      return out;
    }
  }

  /** A registered tool's name in a tools/call body, else "-" (never a free-text client value). */
  const toolNameOf = (body: unknown): string => {
    if (!isRecord(body) || body.method !== "tools/call" || !isRecord(body.params)) return "-";
    const n = body.params.name;
    return typeof n === "string" && byName.has(n) ? n : "-";
  };

  const idKey = (id: string | number) => `${typeof id}:${id}`;

  /**
   * The SDK checks every tools/call against CallToolRequestSchema before our handler runs, and answers a failure itself
   * (no audit row, its own message). So a tools/call request whose params fail that schema gets params the SDK accepts,
   * and its raw name is kept by request id: our handler then audits it as malformed (not_found when the name is not a
   * registered tool, else bad_input) and the tool never runs. (A batch never gets here: it is refused before serve.)
   * A task-augmented call (`params.task`) passes that schema, but the SDK refuses it before our handler runs (this
   * server declares no tasks capability), so it is screened the same way.
   */
  function screenMalformed(m: unknown): Map<string, unknown> {
    const malformed = new Map<string, unknown>();
    if (!isRecord(m) || m.method !== "tools/call" || (typeof m.id !== "string" && typeof m.id !== "number")) return malformed;
    const taskAugmented = isRecord(m.params) && Object.hasOwn(m.params, "task");
    if (!taskAugmented && safeParse(CallToolRequestSchema, m).success) return malformed;
    malformed.set(idKey(m.id), isRecord(m.params) ? m.params.name : undefined);
    m.params = { name: "" };
    return malformed;
  }

  /**
   * The audit row a tools/call owes from the moment it spends a per-grant token, and the response it covers. The row
   * is written once, by answerAudited, before the first byte of the answer: the first write of the response is held,
   * the row written (callTool's entry when callTool claimed the call, else a refusal audited bad_input with no
   * arguments: the SDK's own JSON-RPC checks, its Accept, Content-Type or protocol-version checks, a serve failure, a
   * client that left), then the held writes are replayed, or replaced by the fixed 500 internal when the row could not
   * be written. The row is written once serve is over, so it records the answer that actually leaves: the entry as it
   * is only when its held answer is replayed whole; when the fixed 500 goes out (a serve failure or no handler with
   * nothing written, or a held answer serve left unfinished) or nothing does (the client left), outcome error, code
   * internal (asInternal), with what the tool did kept: tool, arguments, duration, ran and the rows it produced. Ownership is taken once (claim vs the
   * server), so two rows are impossible whatever order the SDK runs in. The hold state, not res.headersSent, decides
   * what a serve failure does: nothing written yet, the 500; an answer held, replayed when complete, else the 500 in its
   * place; an answer passed through, left alone if complete, else closed. `tool` is the request's tool name, taken
   * before screenMalformed rewrites the params, so every path audits the same name. Every request gets an exchange
   * (only a tools/call owes a row).
   */
  function exchange(p: Principal, res: ServerResponse, body: unknown, tool: string): Exchange {
    const owes = isRecord(body) && body.method === "tools/call";
    const t0 = performance.now();
    // Who writes the row: callTool ("tool", with its entry) or the server ("server", the refusal entry). Taken once.
    let owner: "none" | "tool" | "server" = "none";
    let entry: AuditEntry | null = null;
    let entryReady = () => {};
    const entryArrived = new Promise<void>((r) => (entryReady = r));
    // The response, as this exchange sees it: nothing written yet; writes held for the row; writes passed through; or
    // the server's own answer is out (or the client left) and later writes are dropped.
    let mode: "idle" | "holding" | "through" | "drop" = "idle";
    let started = false;
    // serve failed with a held answer it had not finished: that answer is never replayed (the 500 goes instead).
    let cut = false;
    let serveOver = () => {};
    const serveEnded = new Promise<void>((r) => (serveOver = r));
    let writing: Promise<void> | null = null;
    const real = { writeHead: res.writeHead, write: res.write, end: res.end, flushHeaders: res.flushHeaders };
    type Method = keyof typeof real;
    const queue: [Method, unknown[]][] = [];
    const forward = (m: Method, a: unknown[]): unknown => {
      started = true;
      return Reflect.apply(real[m], res, a);
    };
    /** The fixed 500 internal, written past the hold; anything the SDK writes after it is dropped. */
    const fixed: Release = () => {
      mode = "drop";
      if (started) {
        res.destroy();
        return "fixed";
      }
      try {
        forward("writeHead", [500, INTERNAL_HEAD]);
        forward("end", [INTERNAL_BODY]);
        return null;
      } catch {
        res.destroy();
        return "fixed";
      }
    };
    /** The held writes, in order (the SDK can send the whole body before end(), so all four methods are held). */
    const replay: Release = () => {
      mode = "through";
      try {
        for (const [m, a] of queue) forward(m, a);
        return null;
      } catch {
        // A replay the response refuses (it was already closed): end the connection rather than leave it open.
        res.destroy();
        return "replay";
      }
    };
    /** The client left before any answer: nothing is sent (and no release to watch). */
    const dropped: Release = () => null;
    /** Write the owed row through answerAudited, once; `send` is the answer it covers. */
    const settle = (send: Release) => {
      if (writing) return;
      if (owner === "none") owner = "server";
      writing = (async () => {
        if (owner === "tool") await entryArrived;
        // Only once serve is over is it known whether a held answer is whole.
        await serveEnded;
        const out = cut ? fixed : send;
        const e: AuditEntry = owner === "tool" && entry ? entry : { tool, outcome: "bad_input", code: "bad_input", rows: 0, admin: false, args: {}, argNames: [], ms: performance.now() - t0, ran: false };
        // The row records the answer that goes out: the entry itself only when its held answer is replayed; the fixed
        // 500 or no answer at all is error/internal, keeping everything the tool did (asInternal).
        // Its release is watched unless nothing is sent (the client left before any answer: the row already says so).
        await answerAudited(p, out === replay ? e : asInternal(e), res, out, fixed, out !== dropped);
      })().catch((err: unknown) => {
        try {
          log({ event: "mcp_request_failed", stage: "audit", grant_id: p.grantId, ...errorFields(err) });
        } catch {
          // A log sink that throws: the connection is still ended below.
        }
        res.destroy();
      });
    };
    const wrap = (m: Method) =>
      function (this: ServerResponse, ...a: unknown[]): unknown {
        if (mode === "idle") {
          if (owes) {
            mode = "holding";
            settle(replay);
          } else mode = "through";
        }
        if (mode === "through") return forward(m, a);
        if (mode === "holding") queue.push([m, a]);
        return m === "write" ? true : res;
      };
    res.writeHead = wrap("writeHead") as ServerResponse["writeHead"];
    res.write = wrap("write") as ServerResponse["write"];
    res.end = wrap("end") as ServerResponse["end"];
    res.flushHeaders = wrap("flushHeaders") as ServerResponse["flushHeaders"];
    // A client that left before any answer: the row is still owed (callTool's entry, or the refusal).
    // Once the client is gone nothing more can reach it, so the row does not wait for serve (which may never end then).
    res.once("close", () => {
      serveOver();
      if (owes && !writing) {
        mode = "drop";
        settle(dropped);
      }
    });
    return {
      claim() {
        if (owner !== "none") return false;
        owner = "tool";
        return true;
      },
      result(e) {
        if (entry) return;
        entry = e;
        entryReady();
      },
      served() {
        serveOver();
        // serve finished and nothing answered a call no handler took: the server answers (and owns the row). A call
        // callTool took is left alone: its answer, when the SDK writes it, is held for the row like any other.
        if (owes && mode === "idle" && owner === "none") {
          mode = "drop";
          settle(fixed);
        }
      },
      failed() {
        serveOver();
        if (mode === "idle") {
          if (owes) {
            mode = "drop";
            settle(fixed);
          } else fixed();
        } else if (mode === "through" && !res.writableEnded) res.destroy();
        // holding: a complete held answer is replayed as is; a partial one is cut (the 500 in its place); drop: the
        // server's answer stands.
        else if (mode === "holding") cut = !queue.some(([m]) => m === "end");
      },
      async done() {
        await writing;
      },
    };
  }

  async function serve(p: Principal, x: Exchange, req: IncomingMessage, res: ServerResponse, body: unknown, tool: string): Promise<void> {
    const server = new McpServer({ name: PRODUCT, version: "1" }, { capabilities: { tools: {} } });
    for (const t of wiring.tools) {
      // tools/list advertises the real schemas; tools/call never reaches this callback (replaced below).
      server.registerTool(t.name, { description: t.description, inputSchema: t.input, annotations: t.annotations }, () => toolError("internal"));
    }
    const malformed = screenMalformed(body);
    server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const key = idKey(extra.requestId);
      const t0 = performance.now();
      try {
        // A malformed call: its raw name, and arguments that are never an object (so a known tool answers bad_input).
        if (malformed.has(key)) return await callTool(p, x, malformed.get(key), null);
        return await callTool(p, x, request.params.name, request.params.arguments);
      } catch (e) {
        // callTool catches every failure from the run on; one before the run (lookup, validation, projection) still
        // hands the exchange an entry for the row (first: a log sink that throws never stands before it). The tool did
        // not run. (When callTool already handed its entry, this one is ignored.)
        x.result({ tool, outcome: "error", code: "internal", rows: 0, admin: false, args: {}, argNames: [], ms: performance.now() - t0, ran: false });
        say({ event: "mcp_tool_failed", tool, grant_id: p.grantId, ...errorFields(e) });
        return toolError("internal");
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    // The answer is out: a close that fails is logged, never left as an unhandled rejection (and never throws).
    const closeQuietly = (stage: string, close: () => Promise<void>) => {
      Promise.resolve()
        .then(close)
        .catch((err: unknown) => {
          try {
            log({ event: "mcp_request_failed", stage, grant_id: p.grantId, ...errorFields(err) });
          } catch {
            // A log sink that throws: nothing more to do.
          }
        });
    };
    res.on("close", () => {
      closeQuietly("close_transport", () => transport.close());
      closeQuietly("close_server", () => server.close());
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  return async (req, res, url) => {
    if (url.pathname !== "/mcp" || !config.web.mcp.enabled) return false;
    // The per-address limit counts failed authentications only (below). An address whose count is used up is refused
    // first, before any token lookup, so a flood of bad tokens is cut before database work; a valid token never counts,
    // so bots that share an address are not throttled by it. No principal: logged, not audited. Like every 429: ran
    // false, delivered true (the 429 is handed to the connection; this line is not watched further).
    const ip = ipBucket(requestIp(req, cloudflareOn));
    const fromIp = perIp.peek(ip);
    // Lookups in flight hold tokens they may give back: the request waits for them below rather than refused here.
    if (!fromIp.ok && !lookups.has(ip)) {
      log({ event: "mcp_call", outcome: "rate_limited", limit: "ip", retry_after_s: fromIp.retryAfterS, ran: false, delivered: true });
      tooMany(res, fromIp.retryAfterS);
      return true;
    }
    if (req.method !== "POST") {
      // Stateless: a GET would open an SSE stream nothing can ever write to, held until the client leaves.
      answer(res, 405, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "method not allowed" } }, { Allow: "POST" });
      return true;
    }
    // One failed authentication is taken from the address before the token is checked: no or a malformed token counts
    // at once (no lookup); a token's lookup holds its token until it settles (reserveLookup), given back when it checks
    // out (or the lookup itself failed), so parallel bad tokens cannot run more lookups than the bucket holds.
    const bearer = bearerOf(req.headers.authorization);
    const taken = bearer ? await reserveLookup(ip) : perIp(ip);
    if (!taken.ok) {
      log({ event: "mcp_call", outcome: "rate_limited", limit: "ip", retry_after_s: taken.retryAfterS, ran: false, delivered: true });
      tooMany(res, taken.retryAfterS);
      return true;
    }
    let resolved: Awaited<ReturnType<typeof resolvePrincipal>> | null = null;
    try {
      resolved = await resolvePrincipal(wiring.db, config, bearer, now());
    } catch (e) {
      // The token lookup itself failed (a database error): no principal, so logged, not audited; a fixed answer.
      log({ event: "mcp_request_failed", stage: "principal", ...errorFields(e) });
      internalError(res);
      return true;
    } finally {
      // Only a failed authentication keeps its token (a valid token, or a lookup that failed, gives it back).
      if (bearer) releaseLookup(ip, resolved == null || !("fail" in resolved));
    }
    if ("fail" in resolved) {
      // The failed authentication was counted above (no or malformed token: no lookup; a bad token: one lookup).
      log({ event: "mcp_auth_failed", reason: resolved.fail, path: "/mcp", ...(resolved.grantId != null ? { grant_id: resolved.grantId } : {}) });
      unauthorized(res);
      return true;
    }
    const p = resolved.ok;
    // The global limit counts requests with a valid token only, so requests with none cannot use it up. It is logged,
    // not audited, as before. Like every 429: ran false, delivered true.
    const g = global();
    if (!g.ok) {
      log({ event: "mcp_call", outcome: "rate_limited", limit: "global", retry_after_s: g.retryAfterS, ran: false, delivered: true });
      tooMany(res, g.retryAfterS);
      return true;
    }
    let body: unknown;
    try {
      body = JSON.parse(await readUtf8Body(req, MAX_BODY, () => new TooLarge("request body too large")));
    } catch (e) {
      if (e instanceof TooLarge) rpcError(res, 413, -32700, "request too large");
      else rpcError(res, 400, -32700, "parse error");
      return true;
    }
    if (Array.isArray(body)) {
      // A JSON-RPC batch would run N tool calls on one per-grant token (and MCP 2025-06-18 dropped batching).
      rpcError(res, 400, -32600, "batch requests are not supported");
      return true;
    }
    // The tool name every audit path records, taken once, before serve's screenMalformed rewrites the params.
    const tool = toolNameOf(body);
    const limited = perGrant(String(p.grantId));
    if (!limited.ok) {
      // Audited like a call: the 429 leaves only when its row is written, else the fixed 500 internal.
      const e: AuditEntry = { tool, outcome: "rate_limited", code: "rate_limited", rows: 0, admin: false, args: {}, argNames: [], ms: 0, ran: false };
      const writeOr = (stage: ReleaseStage, w: () => void): Release => () => {
        try {
          w();
          return null;
        } catch {
          res.destroy();
          return stage;
        }
      };
      await answerAudited(
        p,
        e,
        res,
        writeOr("send", () => tooMany(res, limited.retryAfterS)),
        writeOr("fixed", () => internalError(res)),
      );
      return true;
    }
    // The token is spent: from here a tools/call writes exactly one audit row on every path (or answers the 500).
    const x = exchange(p, res, body, tool);
    try {
      await serve(p, x, req, res, body, tool);
      x.served();
    } catch (e) {
      x.failed();
      log({ event: "mcp_request_failed", stage: "serve", grant_id: p.grantId, ...errorFields(e) });
    }
    await x.done();
    return true;
  };
}
