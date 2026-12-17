import { ConnectorError } from "../../errors.ts";
import { ApiError, unexpectedShape } from "../../http.ts";
import type { FetchLike, LogFn } from "../../types.ts";
import { bearer, fieldCursor, vendorClient, type VendorClient } from "../client.ts";
import { parseAmount } from "../money.ts";

/**
 * The xAI Management API (docs.x.ai, Management API: auth and billing): the client, the team the management key
 * belongs to, the key list, the usage series, the prepaid balance and the postpaid spending limit. Spend (spend.ts)
 * and the runway monitor (monitor.ts) both read through here.
 */
export const SOURCE = "xai";
const BASE = "https://management-api.x.ai";
const PAGE = 100;

/** One item of GET /auth/teams/{teamId}/api-keys. The docs' own example sends `disabled` as a string. */
export interface XaiKey {
  apiKeyId: string;
  name?: string | null;
  redactedApiKey?: string | null;
  /** The user who created the key. */
  userId?: string | null;
  createTime?: string | null;
  disabled?: boolean | string | null;
  expireTime?: string | null;
}

/** One point of a usage series: its bucket start (UTC) and the requested values, in request order. */
export interface UsagePoint {
  timestamp?: string;
  values?: unknown[];
}

/** One series of POST /v1/billing/teams/{team_id}/usage: its group values in `groupBy` order. */
export interface UsageSeries {
  group?: unknown[];
  groupLabels?: unknown[];
  dataPoints?: UsagePoint[];
}

/** The management API client for one management key. */
export function xaiClient(o: { fetchImpl: FetchLike; apiKey: string; log?: LogFn; sleep?: (ms: number) => Promise<void> }): VendorClient {
  return vendorClient({ source: SOURCE, base: BASE, headers: bearer(o.apiKey), fetchImpl: o.fetchImpl, log: o.log, sleep: o.sleep });
}

/**
 * The team the management key belongs to, from GET /auth/management-keys/validation (no ACL needed): `scopeId` of a
 * team-scoped key, else the deprecated `teamId`. No config: the key says its team. A key scoped to an organization
 * names no single team, so it fails loud rather than guess one.
 */
export async function teamId(client: VendorClient): Promise<string> {
  const path = "/auth/management-keys/validation";
  const body = (await client.get(path)) as { scope?: unknown; scopeId?: unknown; teamId?: unknown } | null;
  if (body == null || typeof body !== "object") throw unexpectedShape(SOURCE, path);
  if (body.scope === "SCOPE_TEAM" && typeof body.scopeId === "string" && body.scopeId) return body.scopeId;
  if (typeof body.teamId === "string" && body.teamId) return body.teamId;
  throw new ConnectorError(`xai: the management key is not scoped to one team (scope ${typeof body.scope === "string" ? body.scope : "unknown"}); use a team management key`);
}

const teamPath = (team: string) => encodeURIComponent(team);

/**
 * Every API key of the team, by `paginationToken`. The last page has no token. A page without an `apiKeys` list is
 * a changed API, not "no keys".
 */
export function listKeys(client: VendorClient, team: string): Promise<XaiKey[]> {
  const path = "/auth/teams/{teamId}/api-keys";
  return client.pages<XaiKey, string>(path, async (token) => {
    const body = (await client.get(`/auth/teams/${teamPath(team)}/api-keys?pageSize=${PAGE}${token ? `&paginationToken=${encodeURIComponent(token)}` : ""}`, { path })) as { apiKeys?: unknown } | null;
    if (!Array.isArray(body?.apiKeys)) throw unexpectedShape(SOURCE, path);
    const items = (body.apiKeys as XaiKey[]).filter((k) => k && typeof k.apiKeyId === "string" && k.apiKeyId);
    return { items, next: items.length ? fieldCursor(body, "paginationToken") : null };
  });
}

/** A key that fails every request: disabled (a boolean or the string "true"), or past its expiry. */
export function keyDisabled(k: XaiKey, now: Date): boolean {
  if (k.disabled === true || (typeof k.disabled === "string" && k.disabled.toLowerCase() === "true")) return true;
  const exp = k.expireTime ? Date.parse(k.expireTime) : NaN;
  return Number.isFinite(exp) && exp <= now.getTime();
}

/** "YYYY-MM-DD HH:MM:SS" (the usage API's time format) for an instant, in UTC. */
export function usageTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** A usage timestamp as epoch ms: ISO, or "YYYY-MM-DD HH:MM:SS" read as UTC. NaN when it does not parse. */
export function pointTime(ts: unknown): number {
  if (typeof ts !== "string") return NaN;
  const s = ts.trim().replace(" ", "T");
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
}

/**
 * The `usd` series from `start` to `end` (epoch ms, end exclusive), per `timeUnit` bucket and grouped by `groupBy`.
 * `limitReached` means xAI cut the answer short: it throws, so a partial read is never stored or alerted on.
 */
export async function readUsage(client: VendorClient, team: string, o: { start: number; end: number; timeUnit: "TIME_UNIT_DAY" | "TIME_UNIT_HOUR"; groupBy: string[] }): Promise<UsageSeries[]> {
  const path = "/v1/billing/teams/{team_id}/usage";
  const body = {
    analyticsRequest: {
      timeRange: { startTime: usageTime(o.start), endTime: usageTime(o.end), timezone: "Etc/UTC" },
      timeUnit: o.timeUnit,
      values: [{ name: "usd", aggregation: "AGGREGATION_SUM" }],
      groupBy: o.groupBy,
    },
  };
  const res = (await client.post(`/v1/billing/teams/${teamPath(team)}/usage`, JSON.stringify(body), { headers: { "Content-Type": "application/json" }, path })) as { timeSeries?: unknown; limitReached?: unknown } | null;
  if (!Array.isArray(res?.timeSeries)) throw unexpectedShape(SOURCE, path);
  if (res.limitReached === true) throw new ApiError(SOURCE, path, 200, "usage answer incomplete (limitReached); stopped so a partial read is not used");
  return res.timeSeries as UsageSeries[];
}

/** A `{ val: "<USD cents>" }` amount in dollars; null when it is missing or not a number. */
function centsVal(v: unknown): number | null {
  const n = parseAmount((v as { val?: unknown } | null | undefined)?.val);
  return n == null ? null : n / 100;
}

/**
 * The prepaid credit balance in dollars, from GET /prepaid/balance: `total` is the sum of the balance changes, where a
 * purchase is negative and spend positive, so what is left is its negation. A body without a readable total is a
 * changed API, not a zero balance.
 */
export async function readBalance(client: VendorClient, team: string): Promise<number> {
  const path = "/v1/billing/teams/{team_id}/prepaid/balance";
  const body = (await client.get(`/v1/billing/teams/${teamPath(team)}/prepaid/balance`, { path })) as { total?: unknown } | null;
  const total = centsVal(body?.total);
  if (total == null) throw unexpectedShape(SOURCE, path);
  return -total;
}

/**
 * The postpaid spending limit in dollars, from GET /postpaid/spending-limits: the effective limit (`effectiveSl`,
 * else `softSl`). null when it is 0 (usage limited to prepaid credits) or missing. A body without `spendingLimits` is a
 * changed API.
 */
export async function readSpendingLimit(client: VendorClient, team: string): Promise<number | null> {
  const path = "/v1/billing/teams/{team_id}/postpaid/spending-limits";
  const body = (await client.get(`/v1/billing/teams/${teamPath(team)}/postpaid/spending-limits`, { path })) as { spendingLimits?: Record<string, unknown> } | null;
  const l = body?.spendingLimits;
  if (l == null || typeof l !== "object") throw unexpectedShape(SOURCE, path);
  const usd = centsVal(l.effectiveSl) ?? centsVal(l.softSl);
  return usd != null && usd > 0 ? usd : null;
}
