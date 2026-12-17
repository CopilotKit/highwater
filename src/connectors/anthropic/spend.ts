import { listField } from "../../http.ts";
import { addDays, daySpans, daysBetween } from "../../time.ts";
import { lastIdCursor, nextPageCursor, vendorClient, type VendorClient } from "../client.ts";
import { derived, fact, FactRows } from "../facts.ts";
import { parseAmount } from "../money.ts";
import { bucketRecords, bucketRows, entityRecords, payloads, viaRaw } from "../raw.ts";
import { readSpans } from "../read-loop.ts";
import { type CollectContext, type CollectOutput, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";

/**
 * Anthropic API spend from the Admin API (platform.claude.com/docs, manage-claude/usage-cost-analytics-api):
 *   GET /v1/organizations/analytics/cost   daily cost by api_key_id and model (beta header below);
 *   GET /v1/organizations/api_keys          key names and last-4 hints.
 * Keys are the line items (a flat list): workspaces are not read.
 * The legacy /cost_report cannot group by API key, so it is not used.
 *
 * Not in this data: claude.ai seat plans (Pro, Max, Team, Enterprise) and their extra usage. They are billed to the
 * claude.ai organization, which a Console Admin key cannot read (the Admin API is not offered to Team plans; an
 * Enterprise plan needs a separate claude.ai `read:analytics` key). Seats stay card charges (the brex connector).
 */
const SOURCE = "anthropic";
const BASE = "https://api.anthropic.com/v1/organizations";
const VERSION = "2026-10-21";
const ANALYTICS_BETA = "analytics-usage-cost-2026-08-24";
/** The analytics API spans at most 31 days per request and starts no earlier than this day. */
const MAX_SPAN_DAYS = 31;
const EARLIEST_DAY = "2026-01-01";
/** A request made with no API key (the Console, Workload Identity Federation): `api_key_id` is null. */
export const NO_KEY = { id: "(no api key)", name: "No API key (Console, WIF)" };

export interface ListPage<T> {
  data: T[];
  has_more?: boolean;
  last_id?: string | null;
}

/** GET /v1/organizations/api_keys item (anthropic-version 2026-10-21: `scope`, not `workspace_id`). */
export interface AnthropicApiKey {
  id: string;
  name: string;
  /** "active", "inactive", "expired" or "archived". */
  status?: string;
  /** RFC 3339. */
  created_at?: string;
  /** RFC 3339; null for a key that never expires. */
  expires_at?: string | null;
  /** null when the creator is not recorded (legacy, federated or system-made keys). */
  created_by?: { type: "user" | "service_account"; id: string } | null;
  /** e.g. "sk-ant-api03-R2D...igAA": a prefix and the last 4 characters only. */
  partial_key_hint?: string | null;
  scope?: { type: "workspace"; workspace_id: string } | { type: "organization" } | null;
}

/** One row of GET /v1/organizations/analytics/cost. Amounts are decimal strings in cents. */
export interface CostRow {
  starting_at?: string;
  ending_at?: string;
  group?: { api_key_id?: string | null; model?: string | null };
  cost?: { amount?: string | number | null; list_amount?: string | number | null; currency?: string; requests?: number | null };
}

export interface CostPage {
  data?: CostRow[];
  has_more?: boolean;
  next_page?: string | null;
  data_refreshed_at?: string | null;
}

export interface Names {
  keys: Map<string, AnthropicApiKey>;
}

/** [from, to] (inclusive vendor days) cut into spans the analytics API accepts. Days before its floor are dropped. */
export function costSpans(from: string, to: string): { from: string; to: string }[] {
  return daySpans(from < EARLIEST_DAY ? EARLIEST_DAY : from, to, MAX_SPAN_DAYS);
}

/** The last 4 characters of a key's partial hint ("sk-ant-api03-R2D...igAA" -> "igAA"); never more of the secret. */
export function keyHint(k: AnthropicApiKey | undefined): string | null {
  const h = k?.partial_key_hint?.trim();
  return h && h.length >= 4 ? h.slice(-4) : null;
}

/** A key's line-item name: its name and last-4 hint. A key the list did not return keeps its id. */
export function keyName(id: string, k: AnthropicApiKey | undefined): string {
  if (!k) return id;
  const hint = keyHint(k);
  return hint ? `${k.name} (…${hint})` : k.name;
}

/**
 * The path of one cost row: key > model. Keys are the line items (a flat list); the model is a breakdown inside a key.
 */
export function rowPath(g: NonNullable<CostRow["group"]>, n: Names): ContributorRef[] {
  const key: ContributorRef = g.api_key_id ? { kind: "key", id: g.api_key_id, name: keyName(g.api_key_id, n.keys.get(g.api_key_id)) } : { kind: "key", ...NO_KEY };
  // Rows with no model (code execution, Managed Agents session time) are their own line under the key.
  const model = g.model ?? "(no model)";
  return [key, { kind: "sku", id: model, name: model }];
}

/**
 * Daily cost rows -> facts at key > model. `amount` (after discounts, before credits) is net,
 * `list_amount` is list. Rows with no day or an unreadable amount are counted, never stored as $0.
 */
export function toAnthropicFacts(rows: CostRow[], service: string, n: Names): { facts: FactInput[]; unreadable: number } {
  const b = new FactRows(null);
  b.each(rows, (r) => r.starting_at?.slice(0, 10), (r, date) => {
    const net = b.money.read(r.cost?.amount);
    if (net == null) return;
    const list = parseAmount(r.cost?.list_amount ?? r.cost?.amount) ?? net;
    const requests = typeof r.cost?.requests === "number" ? r.cost.requests : null;
    b.push(fact({ service, date, path: rowPath(r.group ?? {}, n), list: list / 100, discount: (list - net) / 100, net: net / 100, currency: r.cost?.currency ?? "USD", quantity: requests, unit: requests != null ? "Requests" : null }));
  });
  return b.result();
}

/** The Admin API client: the key and the API version on every request. Spend (here) and the runway monitor share it. */
export function adminClient(o: { apiKey: string; fetchImpl: CollectContext<unknown>["fetchImpl"]; log?: CollectContext<unknown>["log"]; sleep?: (ms: number) => Promise<void> }): VendorClient {
  return vendorClient({ source: SOURCE, base: BASE, headers: { "x-api-key": o.apiKey, "anthropic-version": VERSION }, fetchImpl: o.fetchImpl, log: o.log, ...(o.sleep ? { sleep: o.sleep } : {}) });
}

function anthropicClient(ctx: CollectContext<unknown>): VendorClient {
  return adminClient({ apiKey: ctx.secrets.admin_key_env, fetchImpl: ctx.fetchImpl, log: ctx.log });
}

/** A cursor-paged Admin API list (`after_id` = the previous page's `last_id`). */
export function listAll<T>(client: VendorClient, path: string, params: Record<string, string>): Promise<T[]> {
  return client.pages<T, string>(path, async (after) => {
    const q = new URLSearchParams({ limit: "100", ...params, ...(after ? { after_id: after } : {}) });
    const res = (await client.get(`${path}?${q}`)) as ListPage<T>;
    const items = listField<T>(res, "data", SOURCE, path);
    return { items, next: lastIdCursor(res) };
  });
}

export async function readNames(ctx: CollectContext<unknown>, client: VendorClient = anthropicClient(ctx)): Promise<Names> {
  const keys = await listAll<AnthropicApiKey>(client, "/api_keys", {});
  return { keys: new Map(keys.map((k) => [k.id, k])) };
}

/** Every daily cost row for one span, grouped by key and model (the analytics beta header). */
function readCost(client: VendorClient, span: { from: string; to: string }): Promise<{ rows: CostRow[]; refreshedAt: string | null }> {
  return readCostRows(client, { startingAt: `${span.from}T00:00:00Z`, endingAt: `${addDays(span.to, 1)}T00:00:00Z`, width: "1d", groupBy: ["api_key_id", "model"] });
}

/**
 * Every cost row of GET /analytics/cost for [startingAt, endingAt) (at most 31 days) in `width` buckets, grouped by
 * `groupBy`, with the export's watermark (`data_refreshed_at`). The ONE reader of the cost report.
 */
export async function readCostRows(client: VendorClient, o: { startingAt: string; endingAt: string; width: "1d" | "1h"; groupBy: string[] }): Promise<{ rows: CostRow[]; refreshedAt: string | null }> {
  let refreshedAt: string | null = null;
  const rows = await client.pages<CostRow, string>(`/analytics/cost ${o.startingAt}..${o.endingAt}`, async (page) => {
    const q = new URLSearchParams({ starting_at: o.startingAt, ending_at: o.endingAt, time_bucket_width: o.width, limit: "1000" });
    for (const g of o.groupBy) q.append("group_by[]", g);
    if (page) q.set("page", page);
    const res = (await client.get(`/analytics/cost?${q}`, { headers: { "anthropic-beta": ANALYTICS_BETA } })) as CostPage;
    const items = listField<CostRow>(res, "data", SOURCE, "/analytics/cost");
    refreshedAt = res.data_refreshed_at ?? refreshedAt;
    return { items, next: nextPageCursor(res) };
  });
  return { rows, refreshedAt };
}

/** Raw record kinds (raw store): API keys by id, and cost rows by day, key and model. */
export const ANTHROPIC_KINDS = { key: "anthropic.key", cost: "anthropic.cost" } as const;

/** A key as stored: its partial hint cut to the last 4 characters (all keyName uses), never more of the secret. */
const storedKey = (k: AnthropicApiKey): AnthropicApiKey => ({ ...k, partial_key_hint: keyHint(k) });

const rowDay = (r: CostRow) => r.starting_at?.slice(0, 10) ?? "";

/** The vendor read: key names first, then cost per span. */
export async function fetchAnthropicSpend(ctx: CollectContext<unknown>): Promise<FetchOutput> {
  const started = Date.now();
  const client = anthropicClient(ctx);
  const names = await readNames(ctx, client);
  ctx.log({ event: "anthropic_names_read", keys: names.keys.size, ms: Date.now() - started });
  if (ctx.window.from < EARLIEST_DAY) ctx.log({ event: "anthropic_window_clipped", from: ctx.window.from, earliest: EARLIEST_DAY, reason: "the analytics API has no data before this day" });
  return readSpans<CostRow>(ctx, {
    source: SOURCE,
    kind: ANTHROPIC_KINDS.cost,
    spans: costSpans(ctx.window.from, ctx.window.to),
    read: async (span) => {
      const r = await readCost(client, span);
      return { rows: r.rows, log: { days: daysBetween(span.from, span.to) + 1, data_refreshed_at: r.refreshedAt } };
    },
    dayOf: rowDay,
    records: (rows) => bucketRecords(ANTHROPIC_KINDS.cost, rows, rowDay, (r) => `${rowDay(r)}|${r.group?.api_key_id ?? ""}|${r.group?.model ?? ""}`),
    meta: entityRecords(ANTHROPIC_KINDS.key, [...names.keys.values()].map(storedKey), (k) => k.id),
    started,
  });
}

/** Stored cost rows and keys -> facts at key > model. No vendor call. */
export function deriveAnthropicSpend(records: RawRecord[], ctx: DeriveContext<{ service: string }>): CollectOutput {
  const names: Names = { keys: new Map(payloads<AnthropicApiKey>(records, ANTHROPIC_KINDS.key).map((k) => [k.id, k])) };
  const r = toAnthropicFacts(bucketRows<CostRow>(records, ANTHROPIC_KINDS.cost), ctx.options.service, names);
  return derived(ctx, "anthropic_derived", r, { keys: names.keys.size });
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectAnthropicSpend = viaRaw(fetchAnthropicSpend, deriveAnthropicSpend);
