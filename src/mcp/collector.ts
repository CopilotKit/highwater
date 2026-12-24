/**
 * MCP housekeeping, run by the collector (the schema owner) after its hourly collect (spec sections 8.4, 11, 14):
 *   1. the action request runner: fails rows stranded in `running` past a bound and requests of a grant /mcp would
 *      refuse today (revoked, expired, idle, or a person no longer authorized or no longer an admin); claims every
 *      other queued request of a live grant in one statement, so two collector runs at the same moment never apply one
 *      twice; acknowledges only an open alert, with the fixed label `MCP grant <id>` (a person's acknowledgement is
 *      never overwritten); a named connector collect does not read now is not_applicable; runs one extra collect for
 *      the union of the readable requested connectors;
 *   2. cleanup of MCP rows, exactly as section 11 says (a used refresh token of a live grant is kept, even past its own
 *      expires_at, so a replay is always seen as reuse and revokes the grant);
 *   3. `mcp_daily`, once per local day: counts only.
 * The stages are isolated: a failing one logs its stage and SQLSTATE code only, and the next still runs.
 * Every time comparison takes `o.now` as a parameter (no now() in SQL). Logs carry ids, codes and counts only.
 */
import type pg from "pg";
import type { SpendConfig } from "../config/index.ts";
import { rawPair } from "../connectors/raw.ts";
import { getMarker, inTransaction, type Db } from "../db.ts";
import type { CollectSummary } from "../spend/run.ts";
import { DAY_MS, localParts } from "../time.ts";
import { failureOf, flagsFor } from "./principal.ts";
import { getGrant, type GrantRow } from "./store.ts";
import type { LogFn } from "./types.ts";

export interface HousekeepingOptions {
  config: SpendConfig;
  /** The schema owner (the collector's DATABASE_URL). */
  db: Db;
  env: Record<string, string | undefined>;
  now: Date;
  log: LogFn;
  /** One forced collect for `only` (undefined: every enabled connector); the caller sets force: true. */
  collect: (only: string[] | undefined) => Promise<CollectSummary>;
}

/** Fixed result codes written to mcp_action_request.result (never vendor text). */
export type ActionResult = "acknowledged" | "not_applicable" | "collected" | "collect_failed" | "collect_error" | "error" | "grant_ended" | "stale";

/** The window mcp_daily counts: the 24 hours up to the run. */
const DAILY_WINDOW_MS = DAY_MS;
/** A tool name as the registry names them; anything else is counted as "other" so no client text reaches a log. */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** A request still `running` this long after its claim was stranded by a crashed or failed run (never a live one). */
const STALE_RUNNING_MS = 6 * 60 * 60_000;

/** A Postgres SQLSTATE (five characters) when the error carries one; never the error's text. */
function errorCode(e: unknown): string {
  const code = e && typeof e === "object" && "code" in e ? e.code : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "error";
}

/** The three stages run isolated: one failing never skips the others (so retention cleanup keeps running). */
export async function mcpHousekeeping(o: HousekeepingOptions): Promise<void> {
  const stages: [string, (o: HousekeepingOptions) => Promise<void>][] = [
    ["actions", runActions],
    ["cleanup", cleanup],
    ["daily", daily],
  ];
  for (const [stage, run] of stages) {
    try {
      await run(o);
    } catch (e) {
      o.log({ event: "mcp_housekeeping_stage_failed", stage, code: errorCode(e) });
    }
  }
}

// ---------- 1. action request runner ----------

interface Claimed {
  id: string;
  grant_id: string;
  action: "collect" | "acknowledge";
  connector: string | null;
  alert_id: string | null;
}

async function finish(o: HousekeepingOptions, r: Claimed, ok: boolean, result: ActionResult): Promise<void> {
  await o.db.query("update mcp_action_request set state = $2, result = $3, finished_at = $4 where id = $1 and state = 'running'", [r.id, ok ? "done" : "failed", result, o.now]);
  o.log({ event: "mcp_action_applied", id: Number(r.id), action: r.action, result });
}

/** Fails requests in one statement, logging each one; `where` names the rows ($1 = result, $2 = o.now, then `more`). */
async function failWhere(o: HousekeepingOptions, result: ActionResult, where: string, more: unknown[] = []): Promise<void> {
  const ended = (
    await o.db.query<{ id: string; action: Claimed["action"] }>(
      `update mcp_action_request set state = 'failed', result = $1, started_at = coalesce(started_at, $2), finished_at = $2 where ${where} returning id, action`,
      [result, o.now, ...more],
    )
  ).rows.sort((a, b) => Number(a.id) - Number(b.id));
  for (const r of ended) o.log({ event: "mcp_action_applied", id: Number(r.id), action: r.action, result });
}

/**
 * MCP acknowledges only an open alert: recordAction's guard also lets acknowledged -> acknowledged through, which
 * would overwrite the person who acknowledged it (action_by, action_on). Otherwise the same columns recordAction sets.
 */
async function acknowledge(o: HousekeepingOptions, alertId: number, day: string, by: string): Promise<boolean> {
  const r = await o.db.query("update alert set state = 'acknowledged', action_on = $2, action_by = $3, updated_at = now() where id = $1 and state = 'open'", [alertId, day, by]);
  return (r.rowCount ?? 0) > 0;
}

/** No token is involved here: an expiry that never passes, so failureOf judges the grant alone. */
const NO_TOKEN_EXPIRY = new Date(8.64e15);

/**
 * Whether /mcp would still let this grant's person run an operate tool today: failureOf's grant checks pass (revoked,
 * expiry, idle, resource, the person's policy) and the person has the effective operate flag (an admin, operate scope).
 */
function mayOperate(g: GrantRow, o: HousekeepingOptions): boolean {
  return failureOf(g, NO_TOKEN_EXPIRY, o.config, o.now) === null && flagsFor(g.scopes, g.person, o.config).operate;
}

/** A connector id collect reads now: enabled and not push-only (run.ts reads only connectors with a fetch/collect). */
function readable(config: SpendConfig, id: string): boolean {
  const k = config.connectors.find((x) => x.id === id);
  return !!k && k.enabled && rawPair(k.connector) !== null;
}

async function runActions(o: HousekeepingOptions): Promise<void> {
  // Rows a crashed or failed run left `running` past the bound: failed, never re-applied (cleanup then ages them out).
  await failWhere(o, "stale", "state = 'running' and started_at <= $3", [new Date(o.now.getTime() - STALE_RUNNING_MS)]);
  // Requests whose grant was revoked (e.g. refresh reuse), ran out, or went idle after queueing are never applied
  // (the idle bound is failureOf's: last used at or before now - idle_grant_days).
  const idleDays = o.config.web.mcp.idle_grant_days;
  await failWhere(
    o,
    "grant_ended",
    "state = 'queued' and grant_id in (select id from mcp_grant where revoked_at is not null or expires_at <= $2 or last_used_at <= $2::timestamptz - $3::float8 * interval '1 day')",
    [idleDays],
  );
  // So are requests of a grant /mcp would refuse today (wrong resource, person no longer authorized or no longer an admin).
  const queuedIds = (await o.db.query<{ id: string }>("select distinct grant_id as id from mcp_action_request where state = 'queued'")).rows;
  const refused: number[] = [];
  for (const { id } of queuedIds) {
    const g = await getGrant(o.db, Number(id));
    if (g && !mayOperate(g, o)) refused.push(g.id);
  }
  if (refused.length) await failWhere(o, "grant_ended", "state = 'queued' and grant_id = any($3::bigint[])", [refused]);
  // One conditional statement: a concurrent run blocks on the row locks, then sees state = 'running' and skips them.
  // The join repeats the live-grant test, so a grant revoked between the two statements is not applied either.
  const claimed = (
    await o.db.query<Claimed>(
      `update mcp_action_request r set state = 'running', started_at = $1 from mcp_grant g
        where r.state = 'queued' and g.id = r.grant_id and g.revoked_at is null and g.expires_at > $1
          and g.last_used_at > $1::timestamptz - $2::float8 * interval '1 day'
        returning r.id, r.grant_id, r.action, r.connector, r.alert_id`,
      [o.now, idleDays],
    )
  ).rows.sort((a, b) => Number(a.id) - Number(b.id));
  if (!claimed.length) return;
  const day = localParts(o.now, o.config.org.time_zone).date;
  for (const r of claimed.filter((x) => x.action === "acknowledge")) {
    let result: ActionResult;
    try {
      result = (await acknowledge(o, Number(r.alert_id), day, `MCP grant ${r.grant_id}`)) ? "acknowledged" : "not_applicable";
    } catch {
      result = "error";
    }
    await finish(o, r, result === "acknowledged", result);
  }
  // A named connector collect would not read (push-only, or disabled or removed since queueing) is not_applicable:
  // collect's `good` says nothing about it, so it is never stored as collected (or collect_failed).
  const asked = claimed.filter((x) => x.action === "collect");
  for (const r of asked.filter((x) => x.connector != null && !readable(o.config, x.connector))) await finish(o, r, false, "not_applicable");
  const collects = asked.filter((x) => x.connector == null || readable(o.config, x.connector));
  if (!collects.length) return;
  const only = collects.some((r) => r.connector == null) ? undefined : [...new Set(collects.map((r) => String(r.connector)))].sort();
  let result: ActionResult;
  try {
    result = (await o.collect(only)).good ? "collected" : "collect_failed";
  } catch {
    // The error text may be a vendor's: never stored or logged here (the collect itself logs its own lines).
    result = "collect_error";
  }
  for (const r of collects) await finish(o, r, result === "collected", result);
}

// ---------- 2. cleanup (spec section 11) ----------

async function cleanup(o: HousekeepingOptions): Promise<void> {
  const counts = await inTransaction(o.db, o.log, "mcp cleanup", async (c) => {
    const n = async (sql: string) => (await c.query(sql, [o.now])).rowCount ?? 0;
    const authCodes = await n("delete from mcp_auth_code where expires_at <= $1 or used_at is not null");
    const deviceCodes = await n("delete from mcp_device_code where expires_at <= $1 or used_at is not null");
    // Grants past expires_at by 30 days go, with their tokens and action requests.
    const old = "select id from mcp_grant where expires_at <= $1::timestamptz - interval '30 days'";
    let tokens = await n(`delete from mcp_token where grant_id in (${old})`);
    let requests = await n(`delete from mcp_action_request where grant_id in (${old})`);
    const grants = await n(`delete from mcp_grant where id in (${old})`);
    // Tokens: access past expiry; unused refresh past expiry; used refresh only when the grant has ended.
    tokens += await n(
      `delete from mcp_token t where (t.kind = 'access' and t.expires_at <= $1)
         or (t.kind = 'refresh' and t.used_at is null and t.expires_at <= $1)
         or (t.kind = 'refresh' and t.used_at is not null
             and exists (select 1 from mcp_grant g where g.id = t.grant_id and (g.revoked_at is not null or $1 >= g.expires_at)))`,
    );
    requests += await n("delete from mcp_action_request where state in ('done', 'failed') and finished_at <= $1::timestamptz - interval '30 days'");
    // Clients with no grant 30 days after registration (and no live code that still names them).
    const clients = await n(
      `delete from mcp_client c where c.created_at <= $1::timestamptz - interval '30 days'
         and not exists (select 1 from mcp_grant g where g.client_id = c.client_id)
         and not exists (select 1 from mcp_auth_code a where a.client_id = c.client_id)
         and not exists (select 1 from mcp_device_code d where d.client_id = c.client_id)`,
    );
    const audit = await n("delete from mcp_audit where at < $1::timestamptz - interval '13 months'");
    return { auth_codes: authCodes, device_codes: deviceCodes, tokens, grants, action_requests: requests, clients, audit };
  });
  o.log({ event: "mcp_cleanup", ...counts });
}

// ---------- 3. mcp_daily (spec section 14) ----------

async function daily(o: HousekeepingOptions): Promise<void> {
  const day = localParts(o.now, o.config.org.time_zone).date;
  const marker = `mcp_daily:${day}`;
  if (await getMarker(o.db, marker)) return;
  // Claim the day and count in one transaction: a failed count rolls the claim back, so a later run that day logs
  // the line. A concurrent run blocks on the marker row, then sees the conflict and logs nothing.
  const line = await inTransaction(o.db, o.log, "mcp daily", (c) => dailyCounts(o, c, marker));
  if (line) o.log({ event: "mcp_daily", day, ...line });
}

async function dailyCounts(o: HousekeepingOptions, db: pg.PoolClient, marker: string): Promise<Record<string, unknown> | undefined> {
  // Claim the day atomically (putMarker cannot say whether it inserted), so two runs at the same moment log it once.
  const claimed = await db.query("insert into marker (name) values ($1) on conflict do nothing returning name", [marker]);
  if (!claimed.rows.length) return undefined;
  const from = new Date(o.now.getTime() - DAILY_WINDOW_MS);
  const window = [from, o.now];
  // Count calls, not rows: a call whose release failed has a follow-up row (same call_id, tool and admin; outcome error,
  // delivered false), so every count is distinct call_id. denied and rate_limited count the decision on the first row:
  // the follow-up only says the answer did not reach the client, and its outcome (error) matches neither filter.
  const perTool = await db.query<{ tool: string; n: string }>("select tool, count(distinct call_id) as n from mcp_audit where at > $1 and at <= $2 group by tool order by tool", window);
  const calls: Record<string, number> = {};
  for (const r of perTool.rows) {
    const k = TOOL_NAME.test(r.tool) ? r.tool : "other";
    calls[k] = (calls[k] ?? 0) + Number(r.n);
  }
  const totals = (
    await db.query<{ denied: string; rate_limited: string; admin_calls: string }>(
      `select count(distinct call_id) filter (where outcome = 'denied_scope') as denied,
         count(distinct call_id) filter (where outcome = 'rate_limited') as rate_limited,
         count(distinct call_id) filter (where admin) as admin_calls
       from mcp_audit where at > $1 and at <= $2`,
      window,
    )
  ).rows[0];
  const active = (
    await db.query<{ n: string }>(
      `select count(*) as n from mcp_grant where revoked_at is null and expires_at > $1 and last_used_at > $1::timestamptz - $2::float8 * interval '1 day'`,
      [o.now, o.config.web.mcp.idle_grant_days],
    )
  ).rows[0];
  const requests = (await db.query<{ n: string }>("select count(*) as n from mcp_action_request where at > $1 and at <= $2", window)).rows[0];
  return {
    calls,
    denied: Number(totals.denied),
    rate_limited: Number(totals.rate_limited),
    active_grants: Number(active.n),
    admin_calls: Number(totals.admin_calls),
    action_requests: Number(requests.n),
  };
}
