import { unexpectedShape } from "../../http.ts";
import type { ResetPeriod } from "../../forecast.ts";
import type { FetchLike, LogFn } from "../../types.ts";
import { bearer, nextOffset, vendorClient, type VendorClient } from "../client.ts";

/** The OpenRouter management API: the client and the key list. Spend (spend.ts) and the runway monitor (monitor.ts) read through here. */
export const SOURCE = "openrouter";
const BASE = "https://openrouter.ai/api/v1";
const PAGE = 100;

/** Shape of one item from GET /api/v1/keys (docs: openrouter.ai/docs/features/provisioning-api-keys). */
export interface OpenRouterKey {
  hash: string;
  name: string | null;
  label: string | null;
  disabled: boolean;
  limit: number | null;
  limit_remaining: number | null;
  limit_reset: ResetPeriod | null;
  include_byok_in_limit?: boolean;
  usage: number;
  usage_daily: number;
  usage_weekly: number;
  usage_monthly: number;
  created_at: string;
  updated_at: string | null;
  /** The user who created the key; for an organization key, the member (docs: openrouter.ai/docs/api/api-reference/api-keys/list-api-keys). */
  creator_user_id?: string | null;
}

/** The management API client for one key. */
export function openrouterClient(o: { fetchImpl: FetchLike; apiKey: string; log?: LogFn; sleep?: (ms: number) => Promise<void> }): VendorClient {
  return vendorClient({ source: SOURCE, base: BASE, headers: bearer(o.apiKey), fetchImpl: o.fetchImpl, log: o.log, sleep: o.sleep });
}

/**
 * Every key, by offset. GET /keys has no page size and no total (docs: openrouter.ai/docs/api/api-reference/api-keys/list-api-keys),
 * so the server picks how many keys a page holds: the next offset counts the keys it returned, and the read ends at an
 * empty page. A body without a `data` list is a changed API, not "no keys".
 */
export function listKeys(client: VendorClient): Promise<OpenRouterKey[]> {
  return client.pages<OpenRouterKey, number>("/api/v1/keys", async (offset) => {
    const at = offset ?? 0;
    const body = (await client.get(`/keys?offset=${at}`)) as { data?: unknown };
    if (!Array.isArray(body?.data)) throw unexpectedShape(SOURCE, "/api/v1/keys");
    const data = body.data as OpenRouterKey[];
    return { items: data, next: data.length > 0 ? at + data.length : null };
  });
}

/** One item from GET /api/v1/organization/members (docs: openrouter.ai/docs/api/api-reference/organization/list-organization-members). */
export interface OpenRouterMember {
  id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
}

/** A member row as listMembers reads it: a field of the wrong type is null, and a row without a string or numeric id is skipped. */
function memberRow(x: unknown): OpenRouterMember | null {
  if (x == null || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  const id = typeof r.id === "string" || typeof r.id === "number" ? String(r.id) : "";
  return id ? { id, first_name: text(r.first_name), last_name: text(r.last_name), email: text(r.email) } : null;
}

/**
 * Every member of the organization the management key belongs to, by offset. The next offset counts the rows the
 * server returned (it may return fewer than `limit`) and stops at `total_count`, or at a short page when there is no
 * count. A body without a `data` list is a changed API. Rows of the wrong shape are skipped and counted, and a list
 * that ends short of `total_count` is logged: owner names are best effort, so neither fails the read.
 */
export async function listMembers(client: VendorClient, log?: LogFn): Promise<OpenRouterMember[]> {
  let total: number | null = null;
  let skipped = 0;
  const out = await client.pages<OpenRouterMember, number>("/api/v1/organization/members", async (offset) => {
    const at = offset ?? 0;
    const body = (await client.get(`/organization/members?offset=${at}&limit=${PAGE}`, { path: "/api/v1/organization/members" })) as { data?: unknown; total_count?: unknown };
    if (!Array.isArray(body?.data)) throw unexpectedShape(SOURCE, "/api/v1/organization/members");
    const rows: unknown[] = body.data;
    total = typeof body.total_count === "number" ? body.total_count : null;
    const items = rows.map(memberRow).filter((m): m is OpenRouterMember => m != null);
    skipped += rows.length - items.length;
    const next = total != null ? (rows.length > 0 && at + rows.length < total ? at + rows.length : null) : nextOffset(offset, rows.length, PAGE);
    return { items, next };
  });
  if (skipped) log?.({ event: "openrouter_members_skipped", rows: skipped });
  if (total != null && out.length + skipped < total) log?.({ event: "openrouter_members_truncated", members: out.length, total_count: total });
  return out;
}

/**
 * The `/credits` totals: credits bought to date and used to date. Anything without both numbers is a changed API, not
 * "no balance". The runway monitor reads the balance from it; the spend read stores the bought-to-date total each day.
 */
export async function readCredits(client: VendorClient): Promise<{ totalCredits: number; totalUsage: number }> {
  const body = (await client.get("/credits")) as { data?: { total_credits?: unknown; total_usage?: unknown } };
  const totalCredits = body?.data?.total_credits;
  const totalUsage = body?.data?.total_usage;
  if (typeof totalCredits !== "number" || typeof totalUsage !== "number") throw unexpectedShape(SOURCE, "/api/v1/credits");
  return { totalCredits, totalUsage };
}
