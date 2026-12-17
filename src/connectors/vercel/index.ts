import { envName, object, string } from "../../config/schema.ts";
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

/** Raw record kind (raw store): charge rows by day, project and product (one record holds the product's region rows). */
export const VERCEL_KINDS = { charge: "vercel.charge" } as const;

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
  return readSpans<VercelCharge>(ctx, {
    source: SOURCE,
    kind: VERCEL_KINDS.charge,
    spans: daySpans(ctx.window.from, ctx.window.to, SPAN_DAYS),
    read: async (span) => {
      const q = new URLSearchParams({ teamId: ctx.options.team_id, from: `${span.from}T00:00:00.000Z`, to: `${addDays(span.to, 1)}T12:00:00.000Z` });
      const res = await client.getLines(`${PATH}?${q}`, { path: PATH });
      const rows = res.rows.map((x) => trim(x as Record<string, unknown>));
      // A line that is not JSON stays as a row with no day, so the loop counts it unreadable.
      for (let i = 0; i < res.invalid; i++) rows.push({});
      return { rows, log: { returned: res.rows.length, not_json: res.invalid } };
    },
    dayOf: chargeDay,
    clip: true,
    records: (rows) => bucketRecords(VERCEL_KINDS.charge, rows, chargeDay, (r) => `${chargeDay(r)}|${projectOf(r)}|${r.SkuId || r.ServiceName || ""}`),
  });
}

/** Stored charge rows -> facts at project > product category > product. No vendor call. */
export function deriveVercel(records: RawRecord[], ctx: DeriveContext<VercelOptions>): CollectOutput {
  const r = vercelFacts(bucketRows<VercelCharge>(records, VERCEL_KINDS.charge), ctx.options.service, ctx.window.from, ctx.window.to);
  return derived(ctx, "vercel_derived", r, { projects: distinct(r.facts, 0), products: distinct(r.facts, 2) });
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
    onePerType: true,
  },
  options: optionsSchema as Connector<VercelOptions>["options"],
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchVercel,
  derive: deriveVercel,
  collect: collectVercel,
};
