import { addDays, daySpans } from "../../time.ts";
import { fact, FactMerger, pathKey } from "../facts.ts";
import { keyLabel } from "../key-label.ts";
import { AmountCounter } from "../money.ts";
import { entityRecords, payloads, viaRaw } from "../raw.ts";
import { readSpans } from "../read-loop.ts";
import { emptyOutput, type CollectContext, type CollectOutput, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";
import { listAll, openaiClient, readCosts, type CostBucket, type CostResult, type OpenAIKey, type OpenAIProject } from "./api.ts";

export type { CostBucket, CostResult } from "./api.ts";

/**
 * OpenAI API spend from the Admin API (developers.openai.com, organization costs):
 *   GET /v1/organization/costs?group_by=api_key_id&group_by=line_item   daily cost per key and line item;
 *   GET /v1/organization/projects (+ /{id}/api_keys)                    key names and redacted hints.
 * Keys are the line items, a flat list (keys are the only unique bits that matter; projects are not
 * grouped). Inside a key: the model, then the line item ("gpt-5-mini, input"). ChatGPT seats and credits are
 * not in this data: they are billed to the ChatGPT workspace and stay card charges (service chatgpt, brex).
 */
/** Days per cost request: the API returns at most 180 daily buckets (limit 1-180). */
const MAX_SPAN_DAYS = 180;
/** Spend that no API key made (for example usage in the Playground): one line of its own. */
export const NO_KEY = { id: "(no api key)", name: "No API key (Playground, other)" };

/** The path of one cost result: key > model > line item. */
export function costPath(r: CostResult, keys: Map<string, OpenAIKey>): ContributorRef[] {
  const k = r.api_key_id ? keys.get(r.api_key_id) : undefined;
  const key: ContributorRef = r.api_key_id ? { kind: "key", id: r.api_key_id, name: keyLabel(k?.name, k?.redacted_value, r.api_key_id) } : { kind: "key", ...NO_KEY };
  const model = r.model || r.line_item?.split(",")[0]?.trim() || "(no model)";
  const item = r.line_item || model;
  return [key, { kind: "sku", id: model, name: model }, { kind: "other", id: item, name: item }];
}

/**
 * Daily cost buckets -> facts at key > model > line item. OpenAI reports one amount (what is billed), so list = net.
 * A result whose amount is missing or not a number is counted, never stored as $0; a zero result is skipped.
 */
export function toOpenAIFacts(buckets: CostBucket[], service: string, keys: Map<string, OpenAIKey>, from: string, to: string): { facts: FactInput[]; unreadable: number } {
  const money = new AmountCounter();
  const merged = new FactMerger();
  for (const b of buckets) {
    const date = bucketDay(b);
    if (date < from || date > to) continue;
    for (const r of b.results ?? []) {
      const usd = money.read(r.amount?.value);
      if (usd == null || usd === 0) continue;
      const path = costPath(r, keys);
      const qty = typeof r.quantity === "number" ? r.quantity : null;
      merged.add(pathKey(date, path), fact({ service, date, path, net: usd, currency: (r.amount?.currency ?? "usd").toUpperCase(), quantity: qty, unit: qty != null ? r.quantity_unit ?? null : null }));
    }
  }
  return { facts: merged.facts(), unreadable: money.invalid };
}

/** Every API key of every project (archived too, so old keys keep their names), by id. */
export async function readKeys(ctx: CollectContext<unknown>): Promise<Map<string, OpenAIKey>> {
  const client = openaiClient({ fetchImpl: ctx.fetchImpl, apiKey: ctx.secrets.admin_key_env, log: ctx.log });
  const projects = await listAll<OpenAIProject>(client, "/projects?include_archived=true");
  const keys = new Map<string, OpenAIKey>();
  for (const p of projects) for (const k of await listAll<OpenAIKey>(client, `/projects/${encodeURIComponent(p.id)}/api_keys`)) keys.set(k.id, k);
  ctx.log({ event: "openai_keys_read", projects: projects.length, keys: keys.size });
  return keys;
}

/** Raw record kinds (raw store): API keys by id, and each day's cost bucket by day. */
export const OPENAI_KINDS = { key: "openai.key", cost: "openai.cost" } as const;

const bucketDay = (b: CostBucket) => new Date(b.start_time * 1000).toISOString().slice(0, 10);
const unix = (day: string) => Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000);

/** The vendor read: key names first, then the window's daily cost buckets by key and line item, span by span. */
export async function fetchOpenAISpend(ctx: CollectContext<unknown>): Promise<FetchOutput> {
  const started = Date.now();
  const keys = await readKeys(ctx);
  const client = openaiClient({ fetchImpl: ctx.fetchImpl, apiKey: ctx.secrets.admin_key_env, log: ctx.log });
  return readSpans<CostBucket>(ctx, {
    source: "openai",
    kind: OPENAI_KINDS.cost,
    // One request spans at most MAX_SPAN_DAYS (the 180-bucket limit): a 13-month range in one request is HTTP 400.
    spans: daySpans(ctx.window.from, ctx.window.to, MAX_SPAN_DAYS),
    read: async (span) => ({ rows: await readCosts(client, unix(span.from), unix(addDays(span.to, 1)), ["api_key_id", "line_item"]) }),
    dayOf: bucketDay,
    records: (buckets) => entityRecords(OPENAI_KINDS.cost, buckets, bucketDay, bucketDay),
    meta: entityRecords(OPENAI_KINDS.key, [...keys.values()], (k) => k.id),
    started,
  });
}

/** Stored buckets and keys -> facts at key > model > line item. No vendor call. */
export function deriveOpenAISpend(records: RawRecord[], ctx: DeriveContext<{ service: string }>): CollectOutput {
  const out = emptyOutput();
  const keys = new Map(payloads<OpenAIKey>(records, OPENAI_KINDS.key).map((k) => [k.id, k]));
  const r = toOpenAIFacts(payloads<CostBucket>(records, OPENAI_KINDS.cost), ctx.options.service, keys, ctx.window.from, ctx.window.to);
  out.facts = r.facts;
  out.unreadable = r.unreadable;
  const named = new Set(r.facts.map((f) => f.path[0].id).filter((id) => keys.has(id))).size;
  const lines = new Set(r.facts.map((f) => f.path[0].id)).size;
  ctx.log({ event: "openai_derived", from: ctx.window.from, to: ctx.window.to, facts: r.facts.length, keys_with_spend: lines, keys_unnamed: lines - named, unreadable: r.unreadable });
  return out;
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectOpenAISpend = viaRaw(fetchOpenAISpend, deriveOpenAISpend);
