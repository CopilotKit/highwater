import { errorFields } from "../../errors.ts";
import { ApiError, unexpectedShape } from "../../http.ts";
import { addDays, daySpans, isoDay } from "../../time.ts";
import type { VendorClient } from "../client.ts";
import { fact, isDay } from "../facts.ts";
import { keyLabel } from "../key-label.ts";
import { AmountCounter, parseAmount } from "../money.ts";
import { bucketRecords, bucketRows, entityRecords, payloads, viaRaw } from "../raw.ts";
import { readSpans } from "../read-loop.ts";
import { emptyOutput, type AccountPaymentInput, type CollectContext, type CollectOutput, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";
import { listKeys, openrouterClient, readCredits, SOURCE, type OpenRouterKey } from "./api.ts";

/**
 * OpenRouter credit spend from the management API (openrouter.ai/docs, api-reference/analytics):
 *   POST /api/v1/analytics/query   daily `credits_usage` grouped by api_key_id and model;
 *   GET  /api/v1/keys              key names, hashes and redacted labels;
 *   GET  /api/v1/credits           credits bought to date, stored once per day: how the account is paid (spend/unseen.ts).
 * Keys are the line items (a flat list); the model is a breakdown inside a key. `credits_usage` is what the
 * prepaid credits paid. BYOK spend is billed by the provider, not OpenRouter, so it is logged, not stored.
 * Buying credits (the Brex top-ups) is payment, never spend: this connector is the service's spend source.
 */
const QUERY_PATH = "/api/v1/analytics/query";
/** Day-granular queries over at most 31 days stay on the activity rollups (UTC-midnight bounds). */
const MAX_SPAN_DAYS = 31;
const ROW_LIMIT = 10000;
/** Credit spend that no API key made (for example the chatroom): one line of its own. */
export const NO_KEY = { id: "(no api key)", name: "No API key" };

/** One row of the analytics query. Counts can come back as strings, so every number is parsed. */
export interface AnalyticsRow {
  date__day?: string;
  /** The key's name (live API) or its hash; null when no key made the request. */
  api_key_id?: string | null;
  model?: string | null;
  credits_usage?: number | string | null;
  byok_usage?: number | string | null;
  request_count?: number | string | null;
}

interface AnalyticsBody {
  data?: { data?: AnalyticsRow[]; metadata?: { truncated?: boolean; row_count?: number; query_time_ms?: number } };
}

/** Keys by hash and by name. A name two keys share is left out: it cannot say which key it is. */
export interface KeyIndex {
  byHash: Map<string, OpenRouterKey>;
  byName: Map<string, OpenRouterKey>;
}

export function indexKeys(keys: OpenRouterKey[]): KeyIndex {
  const byName = new Map<string, OpenRouterKey>();
  const dup = new Set<string>();
  for (const k of keys) {
    if (!k.name) continue;
    if (byName.has(k.name)) dup.add(k.name);
    byName.set(k.name, k);
  }
  for (const n of dup) byName.delete(n);
  return { byHash: new Map(keys.map((k) => [k.hash, k])), byName };
}

/** The path of one row: key > model. A key the list does not hold (deleted) keeps the name the row gives. */
export function rowPath(r: AnalyticsRow, keys: KeyIndex): ContributorRef[] {
  const ref = r.api_key_id?.trim();
  const k = ref ? keys.byHash.get(ref) ?? keys.byName.get(ref) : undefined;
  const key: ContributorRef = !ref ? { kind: "key", ...NO_KEY } : k ? { kind: "key", id: k.hash, name: keyLabel(k.name, k.label, k.hash.slice(0, 8)) } : { kind: "key", id: ref, name: ref };
  const model = r.model?.trim() || "(no model)";
  return [key, { kind: "sku", id: model, name: model }];
}

/**
 * Analytics rows -> facts at key > model. A row whose credit amount is missing or not a number is counted, never
 * stored as $0; a zero credit amount (BYOK only, or free models) is skipped.
 */
export function toOpenRouterFacts(rows: AnalyticsRow[], service: string, keys: KeyIndex): { facts: FactInput[]; unreadable: number; byokUsd: number } {
  const money = new AmountCounter();
  const facts: FactInput[] = [];
  let unreadable = 0;
  let byokUsd = 0;
  for (const r of rows) {
    byokUsd += parseAmount(r.byok_usage) ?? 0;
    const date = r.date__day?.slice(0, 10);
    const usd = money.read(r.credits_usage);
    if (!isDay(date) || usd == null) {
      unreadable++;
      continue;
    }
    if (usd === 0) continue;
    const requests = parseAmount(r.request_count);
    facts.push(fact({ service, date, path: rowPath(r, keys), net: usd, quantity: requests, unit: requests != null ? "Requests" : null }));
  }
  return { facts, unreadable, byokUsd };
}

/** Every row for one span (one request: the row limit is far above a month of keys x models x days). */
async function readSpan(ctx: CollectContext<unknown>, client: VendorClient, span: { from: string; to: string }): Promise<{ rows: AnalyticsRow[]; queryMs: number | null }> {
  const body = {
    metrics: ["credits_usage", "byok_usage", "request_count"],
    dimensions: ["api_key_id", "model"],
    granularity: "day",
    time_range: { start: `${span.from}T00:00:00Z`, end: `${addDays(span.to, 1)}T00:00:00Z` },
    limit: ROW_LIMIT,
  };
  const res = (await client.post("/analytics/query", JSON.stringify(body), { headers: { "Content-Type": "application/json" } })) as AnalyticsBody;
  const rows = res?.data?.data;
  if (!Array.isArray(rows)) throw unexpectedShape(SOURCE, QUERY_PATH);
  if (res.data?.metadata?.truncated) {
    ctx.log({ event: "openrouter_query_truncated", from: span.from, to: span.to, rows: rows.length, limit: ROW_LIMIT });
    throw new ApiError(SOURCE, QUERY_PATH, 200, `result truncated at ${ROW_LIMIT} rows; stopped so a partial read is not stored`);
  }
  return { rows, queryMs: res.data?.metadata?.query_time_ms ?? null };
}

/**
 * Raw record kinds (raw store): API keys by hash, analytics rows by day, key and model, and the credits bought to date
 * by the day they were read (never part of a read's complete kinds: one read holds only today's, and every day is kept).
 */
export const OPENROUTER_KINDS = { key: "openrouter.key", usage: "openrouter.usage", credits: "openrouter.credits" } as const;

/** The stored `/credits` read of one day. */
interface CreditsRecord {
  total_credits: number;
}

const rowDay = (r: AnalyticsRow) => r.date__day?.slice(0, 10) ?? "";

/**
 * Today's credits bought to date, as a record, or null when it could not be read: a side read (how the account is paid,
 * spend/unseen.ts), so a failure is logged (`openrouter_credits_unreadable`) and the spend read goes on without it.
 */
async function readCreditsRecord(ctx: CollectContext<unknown>, client: VendorClient): Promise<RawRecord | null> {
  const t0 = Date.now();
  const today = isoDay(ctx.now);
  try {
    const c = await readCredits(client);
    ctx.log({ event: "openrouter_credits_read", day: today, total_credits: c.totalCredits, total_usage: c.totalUsage, ms: Date.now() - t0 });
    const payload: CreditsRecord = { total_credits: c.totalCredits };
    return { kind: OPENROUTER_KINDS.credits, key: today, day: today, payload };
  } catch (e) {
    ctx.log({ event: "openrouter_credits_unreadable", day: today, ...errorFields(e), ms: Date.now() - t0 });
    return null;
  }
}

/** The vendor read: key names first, then credit spend per span. */
export async function fetchOpenRouterSpend(ctx: CollectContext<unknown>): Promise<FetchOutput> {
  const started = Date.now();
  const client = openrouterClient({ fetchImpl: ctx.fetchImpl, apiKey: ctx.secrets.management_key_env, log: ctx.log });
  const keyList = await listKeys(client);
  ctx.log({ event: "openrouter_keys_read", keys: keyList.length, ms: Date.now() - started });
  // Today's credits bought to date: a side read, before the spans (a failure is logged and the read goes on).
  const credits = await readCreditsRecord(ctx, client);
  return readSpans<AnalyticsRow>(ctx, {
    source: SOURCE,
    event: "openrouter_spend_read",
    kind: OPENROUTER_KINDS.usage,
    spans: daySpans(ctx.window.from, ctx.window.to, MAX_SPAN_DAYS),
    read: async (span) => {
      const r = await readSpan(ctx, client, span);
      return { rows: r.rows, log: { query_ms: r.queryMs } };
    },
    dayOf: rowDay,
    records: (rows) => bucketRecords(OPENROUTER_KINDS.usage, rows, rowDay, (r) => `${rowDay(r)}|${r.api_key_id ?? ""}|${r.model ?? ""}`),
    meta: [...entityRecords(OPENROUTER_KINDS.key, keyList, (k) => k.hash), ...(credits ? [credits] : [])],
    started,
  });
}

/** The stored daily `/credits` reads -> the account's credits bought to date, per day (cumulative account payments). */
export function creditPayments(records: RawRecord[], service: string): AccountPaymentInput[] {
  return records
    .filter((r) => r.kind === OPENROUTER_KINDS.credits && r.day && typeof (r.payload as CreditsRecord | null)?.total_credits === "number")
    .map((r) => ({ externalId: `credits:${r.day}`, service, date: r.day!, amount: (r.payload as CreditsRecord).total_credits, cumulative: true }));
}

/** Stored rows and keys -> facts at key > model, and the credits bought to date. No vendor call. */
export function deriveOpenRouterSpend(records: RawRecord[], ctx: DeriveContext<{ service: string }>): CollectOutput {
  const out = emptyOutput();
  const keyList = payloads<OpenRouterKey>(records, OPENROUTER_KINDS.key);
  const keys = indexKeys(keyList);
  const r = toOpenRouterFacts(bucketRows<AnalyticsRow>(records, OPENROUTER_KINDS.usage), ctx.options.service, keys);
  out.facts = r.facts;
  out.unreadable = r.unreadable;
  out.accountPayments = creditPayments(records, ctx.options.service);
  const lines = new Set(r.facts.map((f) => f.path[0].id));
  const named = [...lines].filter((id) => keys.byHash.has(id)).length;
  ctx.log({ event: "openrouter_derived", from: ctx.window.from, to: ctx.window.to, facts: r.facts.length, keys_with_spend: lines.size, keys_not_in_list: lines.size - named, ambiguous_names: keyList.filter((k) => k.name).length - keys.byName.size, byok_usd: r.byokUsd, credit_reads: out.accountPayments.length, unreadable: r.unreadable });
  return out;
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectOpenRouterSpend = viaRaw(fetchOpenRouterSpend, deriveOpenRouterSpend);
