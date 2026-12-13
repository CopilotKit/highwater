import { unexpectedShape } from "../../http.ts";
import type { FetchLike, LogFn } from "../../types.ts";
import { bearer, lastIdCursor, nextPageCursor, vendorClient, type VendorClient } from "../client.ts";

/**
 * The OpenAI Admin API (developers.openai.com, organization): the client, the cursor-paged lists and the ONE reader of
 * GET /v1/organization/costs. Spend (spend.ts) and the runway monitor (monitor.ts) both read through here.
 */
export const SOURCE = "openai";
const BASE = "https://api.openai.com/v1/organization";
const COSTS = "/v1/organization/costs";

export interface OpenAIProject {
  id: string;
  name: string;
  status?: string;
  archived_at?: number | null;
}

/** Shape from GET /v1/organization/projects/{id}/api_keys (developers.openai.com API reference). */
export interface OpenAIKey {
  id: string;
  name: string;
  redacted_value?: string;
  created_at: number;
  last_used_at?: number | null;
  status?: string;
  owner?: {
    type: "user" | "service_account";
    user?: { id: string; email?: string; name?: string };
    service_account?: { id: string; name?: string };
  };
  spend_limit?: {
    threshold_amount: number; // USD cents
    interval: "month";
    enforcement?: { status: "inactive" | "enforcing" };
  } | null;
}

/** One result of a cost bucket. Which ids are set depends on the request's `group_by`. */
export interface CostResult {
  amount?: { value?: number | string | null; currency?: string | null };
  api_key_id?: string | null;
  project_id?: string | null;
  line_item?: string | null;
  model?: string | null;
  quantity?: number | null;
  quantity_unit?: string | null;
}

export interface CostBucket {
  start_time: number;
  end_time?: number;
  results?: CostResult[];
}

interface ListPage<T> {
  data?: T[];
  has_more?: boolean;
  last_id?: string | null;
}

interface CostPage {
  data?: CostBucket[];
  has_more?: boolean;
  next_page?: string | null;
}

/** The Admin API client for one key. */
export function openaiClient(o: { fetchImpl: FetchLike; apiKey: string; log?: LogFn; sleep?: (ms: number) => Promise<void> }): VendorClient {
  return vendorClient({ source: SOURCE, base: BASE, headers: bearer(o.apiKey), fetchImpl: o.fetchImpl, log: o.log, sleep: o.sleep });
}

/** Every item of a cursor-paged list (`after` = last id). A page without a `data` list is a changed API. */
export function listAll<T extends { id: string }>(client: VendorClient, path: string): Promise<T[]> {
  return client.pages<T, string>(path, async (after) => {
    const url = `${path}${path.includes("?") ? "&" : "?"}limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`;
    const page = (await client.get(url)) as ListPage<T>;
    if (!Array.isArray(page?.data)) throw unexpectedShape(SOURCE, new URL(`${BASE}${url}`).pathname);
    return { items: page.data, next: lastIdCursor(page, page.data.at(-1)?.id ?? null) };
  });
}

/**
 * Daily cost buckets from `start` (unix seconds) to `end` (exclusive; null = now), grouped by `groupBy` (`stats.pages` counts the pages read). At most 180
 * buckets per request (limit 1-180): callers keep each read within 180 days.
 */
export function readCosts(client: VendorClient, start: number, end: number | null, groupBy: string[], stats: { pages: number } = { pages: 0 }): Promise<CostBucket[]> {
  return client.pages<CostBucket, string>(COSTS, async (page) => {
    const q = new URLSearchParams({ start_time: String(start), ...(end != null ? { end_time: String(end) } : {}), bucket_width: "1d", limit: "180" });
    for (const g of groupBy) q.append("group_by", g);
    if (page) q.set("page", page);
    const body = (await client.get(`/costs?${q}`)) as CostPage;
    if (!Array.isArray(body?.data)) throw unexpectedShape(SOURCE, COSTS);
    stats.pages++;
    return { items: body.data, next: nextPageCursor(body) };
  });
}
