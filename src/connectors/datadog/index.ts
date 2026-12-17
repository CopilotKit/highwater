import { envName, number, object, string } from "../../config/schema.ts";
import { listField } from "../../http.ts";
import { addDays, addMonths, isoDay, monthStart } from "../../time.ts";
import { overDays } from "../allocate.ts";
import { vendorClient } from "../client.ts";
import { derived, fact as buildFact, FactRows } from "../facts.ts";
import { AmountCounter } from "../money.ts";
import { entityRecords, payloads, viaRaw } from "../raw.ts";
import { readSpans } from "../read-loop.ts";
import { type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";
import { vendorHistory } from "../history.ts";

/**
 * Datadog cost per product from the Usage Metering API (docs.datadoghq.com/api/latest/usage-metering), read only
 * (an application key scoped to usage_read + billing_read):
 *   GET /api/v2/usage/estimated_cost?start_date&end_date&cost_aggregation=cumulative
 *       the current and previous month, one row per day holding the month-to-date cost per product and charge type;
 *       a day's cost is that running total minus the day before's (the 1st of a month: the total itself).
 *   GET /api/v2/usage/historical_cost?start_month&end_month   (end_month is exclusive)
 *       final cost of older months, one row per month; stored on the month's 1st, booked as an invoice spread over its days.
 * Line items: product (infra hosts, logs indexed, APM, synthetics...) > charge type (on demand, committed). The
 * "total" charge type is the sum of the others and is never stored. Datadog's cost has no sales tax; `tax_rate`
 * adds it per day so the totals match the card charges that pay the invoices.
 */
const SOURCE = "datadog";
const DEFAULT_SERVICE = "datadog";
/** Estimated cost covers the current and previous month only (docs). */
const ESTIMATED_MONTHS = 2;

export interface DatadogOptions {
  /** The service its cost lands on. */
  service: string;
  /** The Datadog site, e.g. datadoghq.com (US1), us5.datadoghq.com, datadoghq.eu. */
  site: string;
  /** Sales tax the invoices add, as a fraction (0.105 = 10.5%). 0 = none. */
  tax_rate: number;
  auth: { api_key_env: string; app_key_env: string };
}

/** One charge of a cost row. `cost` is a number in USD. */
export interface Charge {
  product_name?: string | null;
  charge_type?: string | null;
  cost?: number | string | null;
}

/** One row of estimated_cost or historical_cost (type cost_by_org). */
export interface CostRow {
  type?: string;
  id?: string;
  attributes?: { date?: string | null; total_cost?: number | null; org_name?: string | null; charges?: Charge[] | null };
}

/** Display names of the products Datadog reports; others are shown as their id with spaces. */
const PRODUCTS: Record<string, string> = {
  infra_host: "Infrastructure hosts",
  infra_container_excl_agent: "Containers",
  apm_host: "APM hosts",
  apm_trace_search: "APM indexed spans",
  ingested_spans: "APM ingested spans",
  logs_indexed_15day: "Logs indexed (15 days)",
  logs_indexed_30day: "Logs indexed (30 days)",
  logs_ingested: "Logs ingested",
  synthetics_api_tests: "Synthetics API tests",
  synthetics_browser_checks: "Synthetics browser tests",
  timeseries: "Custom metrics",
  rum: "RUM sessions",
  ai_credits: "Bits AI credits",
};

const CHARGE_TYPES: Record<string, string> = { on_demand: "On demand", committed: "Committed" };
export const SALES_TAX = { id: "sales tax", name: "Sales tax" };

const rowDay = (r: CostRow) => r.attributes?.date?.slice(0, 10) ?? "";
const label = (id: string, names: Record<string, string>) => names[id] ?? id.replace(/_/g, " ");

export function chargePath(c: Charge): ContributorRef[] {
  const product = c.product_name?.trim() || "(no product)";
  const type = c.charge_type?.trim() || "(no charge type)";
  return [{ kind: "sku", id: product, name: label(product, PRODUCTS) }, { kind: "other", id: type, name: label(type, CHARGE_TYPES) }];
}

/** The charges of one row by product > charge type, "total" left out. Unreadable costs are counted. */
function charges(row: CostRow, money: AmountCounter): Map<string, { path: ContributorRef[]; cost: number }> {
  const out = new Map<string, { path: ContributorRef[]; cost: number }>();
  for (const c of row.attributes?.charges ?? []) {
    if (c.charge_type === "total") continue;
    const cost = money.read(c.cost);
    if (cost == null) continue;
    const path = chargePath(c);
    const k = path.map((p) => p.id).join(">");
    out.set(k, { path, cost: (out.get(k)?.cost ?? 0) + cost });
  }
  return out;
}

const fact = (service: string, date: string, basis: FactInput["basis"], path: ContributorRef[], usd: number, kind: FactInput["kind"] = "usage"): FactInput => buildFact({ service, date, kind, basis, path, net: usd });

/**
 * Month-to-date running totals per day -> one fact per day and charge: the running total minus the one before it in
 * the same month, in whole cents (a remainder under a cent is carried to the next row). When days between two rows
 * are missing (or the month's first row is after its 1st), the difference covers them all, so it is spread over them
 * by time (allocate.overDays), never booked on the later row's day. Only days in [from, to] are kept (earlier days of
 * the month are read to take the difference).
 */
export function dailyFacts(rows: CostRow[], service: string, from: string, to: string): { facts: FactInput[]; unreadable: number } {
  const b = new FactRows(null);
  const sorted = rows.map((r) => ({ r, day: rowDay(r) })).sort((x, y) => x.day.localeCompare(y.day));
  let month = "";
  let last = "";
  let prior = new Map<string, number>();
  b.each(sorted, (x) => x.day, ({ r }, day) => {
    if (monthStart(day) !== month) {
      month = monthStart(day);
      last = addDays(month, -1);
      prior = new Map();
    }
    // The days this row's difference covers: the day after the month's row before it, through its own.
    const since = addDays(last, 1);
    last = day;
    for (const [k, c] of charges(r, b.money)) {
      // Book the month to date in whole cents, less what is booked already: a remainder under a cent is carried to the
      // next row, so the days add up to the month-to-date total to the cent and a small cost is never dropped.
      const toDate = Math.round(c.cost * 100);
      const usd = (toDate - (prior.get(k) ?? 0)) / 100;
      prior.set(k, toDate);
      if (Math.abs(usd) <= 1e-9) continue;
      for (const d of overDays(usd, `${since}T00:00:00.000Z`, `${addDays(day, 1)}T00:00:00.000Z`)) if (d.day >= from && d.day <= to) b.push(fact(service, d.day, "usage", c.path, d.amount));
    }
  });
  return b.result();
}

/**
 * Final monthly rows -> invoice facts per charge, each charge spread over its month's days by time (allocate.overDays:
 * the API gives no day within the month), for the days in [from, to].
 */
export function monthlyFacts(rows: CostRow[], service: string, from: string, to: string): { facts: FactInput[]; unreadable: number } {
  const b = new FactRows(null);
  b.each(rows, rowDay, (r, day) => {
    const first = monthStart(day);
    const next = addMonths(first, 1);
    if (next <= from || first > to) return;
    for (const c of charges(r, b.money).values()) {
      if (Math.abs(c.cost) <= 1e-9) continue;
      for (const d of overDays(c.cost, `${first}T00:00:00.000Z`, `${next}T00:00:00.000Z`)) if (d.day >= from && d.day <= to) b.push(fact(service, d.day, "invoice", c.path, d.amount));
    }
  });
  return b.result();
}

/** Sales tax per day on the day's cost, one line of its own. */
export function taxFacts(facts: FactInput[], service: string, rate: number): FactInput[] {
  if (rate <= 0) return [];
  const byDay = new Map<string, { basis: FactInput["basis"]; usd: number }>();
  for (const f of facts) byDay.set(f.date, { basis: f.basis, usd: (byDay.get(f.date)?.usd ?? 0) + f.net });
  return [...byDay].filter(([, d]) => Math.abs(d.usd) > 1e-9).map(([date, d]) => fact(service, date, d.basis, [{ kind: "other", ...SALES_TAX }], d.usd * rate, "tax"));
}

type Endpoint = "estimated_cost" | "historical_cost";

/** One cost endpoint's rows for some params (one request). */
async function readCost(ctx: CollectContext<DatadogOptions>, endpoint: Endpoint, params: Record<string, string>): Promise<CostRow[]> {
  const path = `/api/v2/usage/${endpoint}`;
  const client = vendorClient({ source: SOURCE, base: `https://api.${ctx.options.site}`, headers: { "DD-API-KEY": ctx.secrets.api_key_env, "DD-APPLICATION-KEY": ctx.secrets.app_key_env, Accept: "application/json" }, fetchImpl: ctx.fetchImpl, log: ctx.log });
  const body = await client.get(`${path}?${new URLSearchParams(params)}`);
  return listField<CostRow>(body, "data", SOURCE, path);
}

/** Raw record kinds (raw store): estimated cost rows by day (month-to-date totals), historical cost rows by month. */
export const DATADOG_KINDS = { estimated: "datadog.estimated", historical: "datadog.historical" } as const;

/** A cost row with the endpoint it came from (it decides its kind and key). */
interface EndpointRow {
  endpoint: Endpoint;
  row: CostRow;
}

/**
 * The vendor read, at most two spans through the shared read loop. Months older than the estimated range come from
 * historical cost (final); the current and previous month from estimated cost, read from the 1st of the window's first
 * month so each day can be differenced.
 */
export async function fetchDatadog(ctx: CollectContext<DatadogOptions>): Promise<FetchOutput> {
  const { from, to } = ctx.window;
  // The estimated range: this month and the ones before it (ESTIMATED_MONTHS in all).
  const estimatedFrom = addMonths(isoDay(ctx.now), 1 - ESTIMATED_MONTHS);
  const spans: { from: string; to: string; endpoint: Endpoint; params: Record<string, string> }[] = [];
  if (from < estimatedFrom) {
    const end = to < estimatedFrom ? addMonths(to, 1) : estimatedFrom;
    spans.push({ from: monthStart(from), to: addDays(end, -1), endpoint: "historical_cost", params: { start_month: monthStart(from).slice(0, 7), end_month: end.slice(0, 7) } });
  }
  let coveredFrom = from;
  if (to >= estimatedFrom) {
    const start = monthStart(from > estimatedFrom ? from : estimatedFrom);
    if (start < coveredFrom) coveredFrom = start;
    spans.push({ from: start, to, endpoint: "estimated_cost", params: { start_date: start, end_date: addDays(to, 1), cost_aggregation: "cumulative" } });
  }
  const sent: Record<Endpoint, number> = { historical_cost: 0, estimated_cost: 0 };
  const of = (rows: EndpointRow[], endpoint: Endpoint) => rows.filter((r) => r.endpoint === endpoint).map((r) => r.row);
  return readSpans<EndpointRow, (typeof spans)[number]>(ctx, {
    source: SOURCE,
    kind: DATADOG_KINDS.estimated,
    kinds: [DATADOG_KINDS.historical],
    spans,
    read: async (span) => {
      const rows = await readCost(ctx, span.endpoint, span.params);
      sent[span.endpoint] += rows.length;
      return { rows: rows.map((row) => ({ endpoint: span.endpoint, row })), log: { endpoint: span.endpoint, ...span.params } };
    },
    dayOf: (r) => rowDay(r.row),
    records: (rows) => [
      ...entityRecords(DATADOG_KINDS.historical, of(rows, "historical_cost"), (r) => monthStart(rowDay(r)), (r) => monthStart(rowDay(r))),
      ...entityRecords(DATADOG_KINDS.estimated, of(rows, "estimated_cost"), rowDay, rowDay),
    ],
    // A historical read covers whole months; estimated rows are only complete from the 1st they were read from.
    covered: { from: monthStart(coveredFrom), to },
    log: () => ({ estimated_from: estimatedFrom, historical_rows: sent.historical_cost, estimated_rows: sent.estimated_cost }),
  });
}

/**
 * Stored rows -> facts. A month with estimated rows is built day by day from them; a month with only a historical row
 * is one invoice spread over its days. Then the sales tax at today's `tax_rate`. No vendor call.
 */
export function deriveDatadog(records: RawRecord[], ctx: DeriveContext<DatadogOptions>): CollectOutput {
  const { from, to } = ctx.window;
  const service = ctx.options.service;
  const estimated = payloads<CostRow>(records, DATADOG_KINDS.estimated);
  const daily = new Set(estimated.map((r) => monthStart(rowDay(r))));
  const historical = payloads<CostRow>(records, DATADOG_KINDS.historical).filter((r) => !daily.has(monthStart(rowDay(r))));
  const d = dailyFacts(estimated, service, from, to);
  const m = monthlyFacts(historical, service, from, to);
  const facts = [...m.facts, ...d.facts];
  const tax = taxFacts(facts, service, ctx.options.tax_rate);
  return derived(ctx, "datadog_derived", { facts: [...facts, ...tax], unreadable: d.unreadable + m.unreadable }, { daily_months: daily.size, historical_months: historical.length, products: new Set(facts.map((f) => f.path[0].id)).size, tax_facts: tax.length, tax_rate: ctx.options.tax_rate });
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectDatadog = viaRaw(fetchDatadog, deriveDatadog);

const optionsSchema = object({
  service: string({ default: DEFAULT_SERVICE }),
  site: string({ default: "datadoghq.com", pattern: /^[a-z0-9]+(\.[a-z0-9-]+)+$/, hint: "a Datadog site such as datadoghq.com or us5.datadoghq.com" }),
  tax_rate: number({ default: 0, min: 0, max: 1 }),
  auth: object({ api_key_env: envName("DD_API_KEY"), app_key_env: envName("DD_APP_KEY") }),
});

/** Datadog: estimated and historical cost per product and charge type, from the Usage Metering API. */
export const datadog: Connector<DatadogOptions> = {
  describe: {
    type: "datadog",
    vendor: "datadog",
    name: "Datadog",
    defaultCategory: "observability",
    costType: "metered",
    kinds: ["sku", "other"],
    credentials: [
      { option: "api_key_env", what: "API key", scope: "any API key (Datadog has no read-only API key; the application key limits reads)", readOnly: false, required: true },
      { option: "app_key_env", what: "Application key", scope: "usage_read + billing_read only", readOnly: true, required: true },
    ],
    // Usage lands up to 72 hours late; the month's running totals are re-estimated as the month goes on.
    everyHours: 6,
    settleDays: 3,
    // Re-read the whole estimated range (this and last month) so every day's difference uses the latest totals.
    rereadDays: 62,
    // https://docs.datadoghq.com/api/latest/usage-metering/ : usage data "is retained for 15 months"; a month's margin
    // keeps the oldest month read whole.
    history: vendorHistory(420),
    // Estimated cost is restated through the month; the previous month settles by mid-month (historical cost).
    lookback: { days: 3, monthClose: 15 },
    // A month's final cost spread over its days (1): rebuild the stored history once, from the raw store.
    deriveVersion: 1,
    onePerType: true,
    // A monthly bill in arrears (the month's cost plus tax), charged around the 10th of the next month. A month read
    // day by day stays as estimated, so its bill may differ from the estimate by a little.
    payments: { kind: "monthly", feeRate: 0, feeMin: 0, tolerance: 0.02, graceDays: 5, dueDays: 45 },
  },
  options: optionsSchema as Connector<DatadogOptions>["options"],
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchDatadog,
  derive: deriveDatadog,
  collect: collectDatadog,
};
