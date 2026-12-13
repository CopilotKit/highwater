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
  creator_user_id?: string | null;
}

/** The management API client for one key. */
export function openrouterClient(o: { fetchImpl: FetchLike; apiKey: string; log?: LogFn; sleep?: (ms: number) => Promise<void> }): VendorClient {
  return vendorClient({ source: SOURCE, base: BASE, headers: bearer(o.apiKey), fetchImpl: o.fetchImpl, log: o.log, sleep: o.sleep });
}

/** Every key, by offset. A body without a `data` list is a changed API, not "no keys". */
export function listKeys(client: VendorClient): Promise<OpenRouterKey[]> {
  return client.pages<OpenRouterKey, number>("/api/v1/keys", async (offset) => {
    const body = (await client.get(`/keys?offset=${offset ?? 0}`)) as { data?: unknown };
    if (!Array.isArray(body?.data)) throw unexpectedShape(SOURCE, "/api/v1/keys");
    const data = body.data as OpenRouterKey[];
    return { items: data, next: nextOffset(offset, data.length, PAGE) };
  });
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
