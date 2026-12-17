import { addDays, daySpans } from "../../time.ts";
import { derived, fact, FactRows, pathKey } from "../facts.ts";
import { keyLabel } from "../key-label.ts";
import { bucketRecords, bucketRows, entityRecords, payloads, viaRaw } from "../raw.ts";
import { readSpans } from "../read-loop.ts";
import type { CollectContext, CollectOutput, ContributorRef, DeriveContext, FactInput, FetchOutput, RawRecord } from "../types.ts";
import { listKeys, pointTime, readUsage, SOURCE, teamId, xaiClient, type UsageSeries, type XaiKey } from "./api.ts";

/**
 * xAI API spend from the Management API (docs.x.ai, management billing):
 *   POST /v1/billing/teams/{team_id}/usage   daily `usd` grouped by api_key_id and description;
 *   GET  /auth/teams/{teamId}/api-keys       key names and redacted hints.
 * Keys are the line items (a flat list); the usage line (`description`, which names the model and token type) is the
 * breakdown inside a key. The team comes from the management key (teamId).
 */
/** Days per usage request: a month of days keeps each answer far from xAI's `limitReached` cut. */
const MAX_SPAN_DAYS = 31;
/** Spend that no API key made (the console): one line of its own. */
export const NO_KEY = { id: "(no api key)", name: "No API key" };

/** One stored usage row: one day of one key and usage line. */
export interface XaiUsageRow {
  day: string;
  api_key_id: string;
  description: string;
  usd: unknown;
}

/** Raw record kinds (raw store): API keys by id, and usage rows by day, key and line. */
export const XAI_KINDS = { key: "xai.key", usage: "xai.usage" } as const;

/** Series -> one row per series and day. A point whose time does not parse keeps an empty day (counted unreadable). */
export function usageRows(series: UsageSeries[]): XaiUsageRow[] {
  const out: XaiUsageRow[] = [];
  for (const s of series) {
    const api_key_id = typeof s.group?.[0] === "string" ? s.group[0].trim() : "";
    const description = typeof s.group?.[1] === "string" ? s.group[1].trim() : "";
    for (const p of s.dataPoints ?? []) {
      const at = pointTime(p.timestamp);
      out.push({ day: Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : "", api_key_id, description, usd: p.values?.[0] });
    }
  }
  return out;
}

/** The path of one row: key > usage line. A key the list does not hold (deleted) keeps its id as its name. */
export function rowPath(r: XaiUsageRow, keys: Map<string, XaiKey>): ContributorRef[] {
  const k = r.api_key_id ? keys.get(r.api_key_id) : undefined;
  const key: ContributorRef = !r.api_key_id ? { kind: "key", ...NO_KEY } : { kind: "key", id: r.api_key_id, name: keyLabel(k?.name, k?.redactedApiKey, r.api_key_id) };
  const line = r.description || "(no description)";
  return [key, { kind: "sku", id: line, name: line }];
}

/** Rows -> facts at key > line. A missing or non-numeric amount is counted, never stored as $0; a zero is skipped. */
export function toXaiFacts(rows: XaiUsageRow[], service: string, keys: Map<string, XaiKey>, from: string, to: string): { facts: FactInput[]; unreadable: number } {
  const b = new FactRows({ from, to });
  b.each(rows, (r) => r.day, (r, date) => {
    const usd = b.money.read(r.usd);
    if (usd == null || usd === 0) return;
    const path = rowPath(r, keys);
    b.add(pathKey(date, path), fact({ service, date, path, net: usd }));
  });
  return b.result();
}

const unix = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** The vendor read: the team, key names, then daily usage per span. */
export async function fetchXaiSpend(ctx: CollectContext<unknown>): Promise<FetchOutput> {
  const started = Date.now();
  const client = xaiClient({ fetchImpl: ctx.fetchImpl, apiKey: ctx.secrets.management_key_env, log: ctx.log });
  const team = await teamId(client);
  const keys = await listKeys(client, team);
  ctx.log({ event: "xai_keys_read", keys: keys.length, ms: Date.now() - started });
  return readSpans<XaiUsageRow>(ctx, {
    source: SOURCE,
    event: "xai_spend_read",
    kind: XAI_KINDS.usage,
    spans: daySpans(ctx.window.from, ctx.window.to, MAX_SPAN_DAYS),
    read: async (span) => ({ rows: usageRows(await readUsage(client, team, { start: unix(span.from), end: unix(addDays(span.to, 1)), timeUnit: "TIME_UNIT_DAY", groupBy: ["api_key_id", "description"] })) }),
    dayOf: (r) => r.day,
    clip: true,
    records: (rows) => bucketRecords(XAI_KINDS.usage, rows, (r) => r.day, (r) => `${r.day}|${r.api_key_id}|${r.description}`),
    meta: entityRecords(XAI_KINDS.key, keys, (k) => k.apiKeyId),
    started,
  });
}

/** Stored rows and keys -> facts at key > line. No vendor call. */
export function deriveXaiSpend(records: RawRecord[], ctx: DeriveContext<{ service: string }>): CollectOutput {
  const keys = new Map(payloads<XaiKey>(records, XAI_KINDS.key).map((k) => [k.apiKeyId, k]));
  const r = toXaiFacts(bucketRows<XaiUsageRow>(records, XAI_KINDS.usage), ctx.options.service, keys, ctx.window.from, ctx.window.to);
  const lines = new Set(r.facts.map((f) => f.path[0].id));
  const named = [...lines].filter((id) => keys.has(id)).length;
  return derived(ctx, "xai_derived", r, { keys_with_spend: lines.size, keys_not_in_list: lines.size - named - (lines.has(NO_KEY.id) ? 1 : 0) });
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectXaiSpend = viaRaw(fetchXaiSpend, deriveXaiSpend);
