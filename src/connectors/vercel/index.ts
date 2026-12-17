import { envName, object, string } from "../../config/schema.ts";
import { safeError } from "../../errors.ts";
import { addDays, daySpans } from "../../time.ts";
import { bearer, vendorClient } from "../client.ts";
import { derived, distinct, FactRows, isDay, nonZeroNetOrList } from "../facts.ts";
import { focusDay, focusFacts, type FocusRow } from "../focus.ts";
import { readSpans } from "../read-loop.ts";
import { bucketRecords, bucketRows, viaRaw } from "../raw.ts";
import { type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";
import { historyCap } from "../history.ts";

/**
 * Vercel usage and billing per project and product, from the billing charges API (FOCUS v1.3), read only:
 *   GET https://api.vercel.com/v1/billing/charges?teamId&from&to   (vercel.com/docs/rest-api/reference/endpoints/billing)
 *       JSONL, one row per day x product x project x region; a day is a charge period starting at midnight
 *       America/Los_Angeles (ChargePeriodStart 07:00 or 08:00 UTC, so its UTC date is the Pacific day). At most one
 *       year per request; history reaches back past 2025-08.
 * Line items: project ("Team" for rows with no project: seats, plan, add-ons) > product category (Vercel Functions,
 * Vercel Delivery Network, Build & Deploy, Subscription Licenses...) > product (Fluid Active CPU, Fast Data Transfer,
 * Build CPU Minutes, v0 Seats...). Net = BilledCost (what the invoice charges after commitment credits); list =
 * EffectiveCost (before them). Region is kept in the raw rows, not in the line items. A row whose charge period is longer
 * than a day (a recurring charge) is spread over the period's days (focusFacts).
 */
const SOURCE = "vercel";
const DEFAULT_SERVICE = "vercel";
const PATH = "/v1/billing/charges";
/** Days per request: a month of a busy team is ~40 MB of JSONL, so a week stays well inside the request timeout. */
const SPAN_DAYS = 7;
const TEAM = { id: "team", name: "Team (no project)" };

export interface VercelOptions {
  service: string;
  /** The team whose charges are read (team_...), the token's scope. */
  team_id: string;
  auth: { token_env: string };
}

/** One FOCUS charge row, the fields kept in the raw store (the rest are the same on every row of a team). */
export interface VercelCharge extends FocusRow {
  BillingPeriodStart?: string | null;
  ChargeCategory?: string | null;
  PricingCategory?: string | null;
  ServiceName?: string | null;
  ServiceCategory?: string | null;
  x_ServiceCategory?: string | null;
  SkuId?: string | null;
  RegionId?: string | null;
  Tags?: { ProjectId?: string; ProjectName?: string } | null;
}

const KEEP: readonly (keyof VercelCharge)[] = [
  "ChargePeriodStart",
  "ChargePeriodEnd",
  "BillingPeriodStart",
  "ChargeCategory",
  "PricingCategory",
  "ServiceName",
  "ServiceCategory",
  "x_ServiceCategory",
  "SkuId",
  "RegionId",
  "BilledCost",
  "EffectiveCost",
  "ConsumedQuantity",
  "ConsumedUnit",
  "BillingCurrency",
  "Tags",
];

/** The row with only the kept fields: the raw store holds 30k+ rows a month, so the constant ones are left out. */
function trim(row: Record<string, unknown>): VercelCharge {
  const out: Record<string, unknown> = {};
  for (const k of KEEP) if (row[k] !== undefined) out[k] = row[k];
  return out as VercelCharge;
}

/** The Pacific day a charge belongs to: its period starts at Pacific midnight, which is the same UTC date. */
export const chargeDay: (r: VercelCharge) => string = focusDay;
const projectOf = (r: VercelCharge) => r.Tags?.ProjectId || TEAM.id;

/**
 * Raw record kinds (raw store): charge rows by day, project and product (one record holds the product's region rows),
 * and a mark for each day whose rows were read with ChargePeriodEnd kept (`period_read`; never removed by a read).
 */
export const VERCEL_KINDS = { charge: "vercel.charge", periodRead: "vercel.period_read" } as const;

/**
 * Weeks of charge days stored before ChargePeriodEnd was kept that one read reads again, newest first: a multi-day
 * charge stored then is spread over its period once its rows are read again. A week is one request (a busy team's week
 * is ~10 MB), so a year of history takes about 7 reads.
 */
const PERIOD_BACKFILL_WEEKS = 8;

/** The first day of `day`'s week on a fixed grid (weeks from 1970-01-01): the unit a backfill reads and a derive keeps. */
function gridWeek(day: string): string {
  const n = Math.floor(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
  return addDays("1970-01-01", n - (((n % 7) + 7) % 7));
}

/** One mark per day read with ChargePeriodEnd kept. */
const periodMarks = (from: string, to: string): RawRecord[] => (from > to ? [] : daySpans(from, to, 1).map((s) => ({ kind: VERCEL_KINDS.periodRead, key: s.from, day: s.from, payload: {} })));

/** project > product category > product. */
export function chargePath(r: VercelCharge): ContributorRef[] {
  const pid = projectOf(r);
  const project = pid === TEAM.id ? TEAM.name : r.Tags?.ProjectName || pid;
  const category = r.x_ServiceCategory?.trim() || r.ServiceCategory?.trim() || "(no category)";
  const product = r.ServiceName?.trim() || "(no product)";
  return [
    { kind: "project", id: pid, name: project },
    { kind: "sku", id: category, name: category },
    { kind: "other", id: r.SkuId || product, name: product },
  ];
}

const factKind = (r: VercelCharge): FactInput["kind"] => (r.ChargeCategory === "Credit" ? "credit" : r.ChargeCategory === "Tax" ? "tax" : "usage");

/** Charge rows -> one fact per day and line item (regions summed), for days in [from, to]. */
export function vercelFacts(rows: VercelCharge[], service: string, from: string, to: string): { facts: FactInput[]; unreadable: number } {
  const b = new FactRows({ from, to });
  focusFacts(b, rows, { service, path: chargePath, kind: factKind, effectiveCost: true });
  return b.result(nonZeroNetOrList);
}

/**
 * The vendor read: charge rows for the window, a week per request. A Pacific day starts at 07:00 or 08:00 UTC, so each
 * request runs from the span's UTC midnight to noon UTC after its last day, and keeps the rows whose Pacific day is in
 * the span (the first rows belong to the day before, the last to the day after). A line that is not JSON is counted.
 */
export async function fetchVercel(ctx: CollectContext<VercelOptions>): Promise<FetchOutput> {
  const client = vendorClient({ source: SOURCE, base: "https://api.vercel.com", headers: { ...bearer(ctx.secrets.token_env), "Accept-Encoding": "gzip" }, fetchImpl: ctx.fetchImpl, log: ctx.log });
  const read = async (span: { from: string; to: string }) => {
    const q = new URLSearchParams({ teamId: ctx.options.team_id, from: `${span.from}T00:00:00.000Z`, to: `${addDays(span.to, 1)}T12:00:00.000Z` });
    const res = await client.getLines(`${PATH}?${q}`, { path: PATH });
    const rows = res.rows.map((x) => trim(x as Record<string, unknown>));
    // A line that is not JSON stays as a row with no day, so the loop counts it unreadable.
    for (let i = 0; i < res.invalid; i++) rows.push({});
    return { rows, log: { returned: res.rows.length, not_json: res.invalid } };
  };
  const records = (rows: VercelCharge[]) => bucketRecords(VERCEL_KINDS.charge, rows, chargeDay, (r) => `${chargeDay(r)}|${projectOf(r)}|${r.SkuId || r.ServiceName || ""}`);
  const out = await readSpans<VercelCharge>(ctx, { source: SOURCE, kind: VERCEL_KINDS.charge, spans: daySpans(ctx.window.from, ctx.window.to, SPAN_DAYS), read, dayOf: chargeDay, clip: true, records });
  return { ...out, records: [...out.records, ...periodMarks(ctx.window.from, ctx.window.to), ...(await periodBackfill(ctx, read, records))] };
}

/**
 * Charge days stored before ChargePeriodEnd was kept (no `period_read` mark), read again a week at a time, newest
 * first, at most PERIOD_BACKFILL_WEEKS a read (across the chunks of one read): their rows replace the stored ones, with
 * the period end, and their days are marked. Rows are upserted (charge buckets of those days are not removed). A week
 * whose read fails is logged and read again on a later read.
 */
async function periodBackfill(ctx: CollectContext<VercelOptions>, read: (span: { from: string; to: string }) => Promise<{ rows: VercelCharge[] }>, records: (rows: VercelCharge[]) => RawRecord[]): Promise<RawRecord[]> {
  if (!ctx.storedKeys) return [];
  const marked = new Set(await ctx.storedKeys(VERCEL_KINDS.periodRead));
  const done = (ctx.readCache?.get("vercel.period_weeks") as Set<string> | undefined) ?? new Set<string>();
  ctx.readCache?.set("vercel.period_weeks", done);
  const days = (await ctx.storedKeys(VERCEL_KINDS.charge)).map((k) => k.slice(0, 10)).filter((d) => isDay(d) && d < ctx.window.from && !marked.has(d));
  const weeks = [...new Set(days.map(gridWeek))].filter((w) => !done.has(w)).sort().reverse();
  const take = weeks.slice(0, Math.max(0, PERIOD_BACKFILL_WEEKS - done.size));
  if (!take.length) return [];
  ctx.log({ event: "vercel_period_backfill", weeks: take, later: weeks.length - take.length, reason: `charge days stored before ChargePeriodEnd was kept: read again, at most ${PERIOD_BACKFILL_WEEKS} weeks a read, newest first` });
  const out: RawRecord[] = [];
  for (const week of take) {
    done.add(week);
    const span = { from: week, to: [addDays(week, 6), addDays(ctx.window.from, -1)].sort()[0] };
    try {
      const rows = (await read(span)).rows.filter((r) => {
        const d = chargeDay(r);
        return isDay(d) && d >= span.from && d <= span.to;
      });
      out.push(...records(rows), ...periodMarks(span.from, span.to));
    } catch (err) {
      ctx.log({ event: "vercel_period_backfill_gap", week, error: safeError(err), reason: "this week's rows keep no period end yet: a later read reads it again" });
    }
  }
  return out;
}

/** Stored charge rows -> facts at project > product category > product. No vendor call. */
export function deriveVercel(records: RawRecord[], ctx: DeriveContext<VercelOptions>): CollectOutput {
  const r = vercelFacts(bucketRows<VercelCharge>(records, VERCEL_KINDS.charge), ctx.options.service, ctx.window.from, ctx.window.to);
  // Days whose rows were stored before ChargePeriodEnd was kept: their stored facts stay (keep) until a read stores
  // them again (periodBackfill), so the derive-version rebuild waits for them, a week of days at a time.
  const marked = new Set(records.filter((x) => x.kind === VERCEL_KINDS.periodRead).map((x) => x.key));
  const weeks = [...new Set(records.filter((x) => x.kind === VERCEL_KINDS.charge && x.day && x.day >= ctx.window.from && x.day <= ctx.window.to && !marked.has(x.day)).map((x) => gridWeek(x.day!)))].sort();
  const keep = weeks.map((w) => ({ from: w < ctx.window.from ? ctx.window.from : w, to: [addDays(w, 6), ctx.window.to].sort()[0] }));
  const out = derived(ctx, "vercel_derived", r, { projects: distinct(r.facts, 0), products: distinct(r.facts, 2), ...(keep.length ? { kept_weeks: keep.length } : {}) });
  return keep.length ? { ...out, keep } : out;
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectVercel = viaRaw(fetchVercel, deriveVercel);

const optionsSchema = object({
  service: string({ default: DEFAULT_SERVICE }),
  team_id: string({ pattern: /^team_[A-Za-z0-9]+$/, hint: "the Vercel team id (team_...)" }),
  auth: object({ token_env: envName("VERCEL_TOKEN") }),
});

/** Vercel: daily charges per project and product (FOCUS billing charges API). */
export const vercel: Connector<VercelOptions> = {
  describe: {
    type: "vercel",
    vendor: "vercel",
    name: "Vercel",
    defaultCategory: "hosting",
    costType: "metered",
    kinds: ["project", "sku", "other"],
    credentials: [
      {
        option: "token_env",
        what: "Access token",
        scope: "team token for the one team, All Projects (Vercel has no read-only token; the connector only calls GET /v1/billing/charges)",
        readOnly: false,
        required: true,
      },
    ],
    everyHours: 6,
    settleDays: 2,
    rereadDays: 3,
    // https://vercel.com/docs/rest-api/reference/endpoints/billing : at most a year per request, no documented
    // history limit.
    history: historyCap("Vercel documents no history limit for billing charges"),
    // Usage for a day can still land a day or two later.
    lookback: { days: 3 },
    // A charge whose period is longer than a day (a month of seats) is stored on its first day and spread over its days:
    // every derive rebooks the last month and a day from the raw store.
    rederiveDays: 32,
    // A charge longer than a day spread over its days (1): rebuild the stored history once from the raw store; days
    // stored before ChargePeriodEnd was kept wait (keep) until a read stores them again.
    deriveVersion: 1,
    onePerType: true,
  },
  options: optionsSchema as Connector<VercelOptions>["options"],
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchVercel,
  derive: deriveVercel,
  collect: collectVercel,
};
