import { envName, number, object, string } from "../../config/schema.ts";
import { listField } from "../../http.ts";
import { daySpans } from "../../time.ts";
import { overDays, split } from "../allocate.ts";
import { bearer, vendorClient, type VendorClient } from "../client.ts";
import { parseAmount } from "../money.ts";
import { derived, distinct, fact, FactRows, isDay, nonZeroNet, pathKey } from "../facts.ts";
import { focusDay, focusFacts, type FocusRow } from "../focus.ts";
import { clipToSpan, readSpans, sideKind } from "../read-loop.ts";
import { bucketRecords, bucketRows, entityRecords, payloads, viaRaw } from "../raw.ts";
import { type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";
import { historyCap } from "../history.ts";

/**
 * Cloudflare dollars per zone and service for one account, from the account billing API (token: Billing Read and the
 * analytics reads, nothing else):
 *   GET /client/v4/accounts/{id}/billing/history?per_page=50&page=N   every invoice the account was charged (dollars)
 *   GET /client/v4/accounts/{id}/subscriptions?per_page=50&page=N     zone plans and add-ons: zone, product, monthly price
 *   GET /client/v4/accounts/{id}/billable-usage?from&to              pay-as-you-go usage (FOCUS rows), at most 31 days per request
 * An invoice has no line items in the API, so it is attributed here: a subscription created within `match_seconds` after
 * the invoice is its first (prorated) charge; an invoice on a subscription's monthly renewal day is split over the
 * subscriptions renewing that day, by price; anything else (Registrar purchases and renewals, one-time charges) is the
 * account's "Registrar and other charges" line. Line items: zone > service (product). Invoices are on the invoice basis:
 * one that pays a subscription's period is spread over the period's days (a first charge to the next renewal, a renewal
 * one period on), and one that pays no period we can see is on its UTC day. Pay-as-you-go rows are usage on their charge
 * period's day.
 */
const SOURCE = "cloudflare";
const DEFAULT_SERVICE = "cloudflare";
const BASE = "https://api.cloudflare.com/client/v4";
const PAGE = 50;
const USAGE_SPAN_DAYS = 31;
const ACCOUNT = { id: "account", name: "Account (no zone)" };
const OTHER = { id: "registrar-other", name: "Registrar and other charges" };

export interface CloudflareOptions {
  service: string;
  account_id: string;
  /** An invoice whose subscription was created at most this many seconds after it is that subscription's first charge. */
  match_seconds: number;
  auth: { token_env: string };
}

export interface CloudflareInvoice {
  id: string;
  type?: string | null;
  occurred_at?: string | null;
  amount?: number | string | null;
  currency?: string | null;
  status?: string | null;
}

export interface CloudflareSubscription {
  id: string;
  rate_plan?: { id?: string | null; public_name?: string | null } | null;
  zone?: { id?: string | null; name?: string | null } | null;
  frequency?: string | null;
  price?: number | null;
  created_date?: string | null;
  current_period_start?: string | null;
}

/** One pay-as-you-go row (FOCUS): the fields kept. */
export interface CloudflareUsageRow extends FocusRow {
  ServiceName?: string | null;
  ChargeDescription?: string | null;
  ZoneName?: string | null;
}

/** Raw record kinds: invoices (dated), subscriptions (metadata), pay-as-you-go rows by day, zone and service. */
export const CLOUDFLARE_KINDS = { invoice: "cloudflare.invoice", subscription: "cloudflare.subscription", usage: "cloudflare.usage" } as const;

const invoiceDay = (i: CloudflareInvoice) => i.occurred_at?.slice(0, 10) ?? "";
const usageDay: (r: CloudflareUsageRow) => string = focusDay;

function cloudflareClient(ctx: CollectContext<CloudflareOptions>): VendorClient {
  return vendorClient({ source: SOURCE, base: BASE, headers: bearer(ctx.secrets.token_env), fetchImpl: ctx.fetchImpl, log: ctx.log });
}

/** Every page of a v4 list (`result` + `result_info.next_page` / `total_pages`). */
async function readAll<T>(client: VendorClient, path: string): Promise<T[]> {
  return client.pages<T, number>(path, async (page) => {
    const p = page ?? 1;
    const body = await client.get(`${path}?per_page=${PAGE}&page=${p}`, { path });
    const items = listField<T>(body, "result", SOURCE, path, ["success", "errors", "messages", "result_info"]);
    const info = (body as { result_info?: { next_page?: boolean; total_pages?: number } }).result_info;
    const more = info?.next_page ?? (info?.total_pages != null ? p < info.total_pages : false);
    return { items, next: more && items.length > 0 ? p + 1 : null };
  });
}

/**
 * The vendor read: subscriptions and the whole invoice history (a few dozen rows; the API has no date filter), then
 * pay-as-you-go rows for the window, 31 days per request. Invoices outside the window are kept in the records but only
 * the window's are stored as dated (the read covers the window).
 */
export async function fetchCloudflare(ctx: CollectContext<CloudflareOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const client = cloudflareClient(ctx);
  const acct = `/accounts/${ctx.options.account_id}`;
  const subs = await readAll<CloudflareSubscription>(client, `${acct}/subscriptions`);
  const invoices = clipToSpan(await readAll<CloudflareInvoice>(client, `${acct}/billing/history`), ctx.window, invoiceDay);
  ctx.log({ event: "cloudflare_billing_read", subscriptions: subs.length, invoices: invoices.length, ms: Date.now() - started });
  return readSpans<CloudflareUsageRow>(ctx, {
    source: SOURCE,
    kind: CLOUDFLARE_KINDS.usage,
    spans: daySpans(ctx.window.from, ctx.window.to, USAGE_SPAN_DAYS),
    read: async (span) => {
      const path = `${acct}/billable-usage`;
      const body = await client.get(`${path}?from=${span.from}&to=${span.to}`, { path });
      const rows = listField<CloudflareUsageRow>(body, "result", SOURCE, path, ["success", "errors", "messages", "result_info"]);
      return { rows, log: { endpoint: "billable-usage" } };
    },
    dayOf: usageDay,
    records: (rows) => bucketRecords(CLOUDFLARE_KINDS.usage, rows, usageDay, (r) => `${usageDay(r)}|${r.ZoneName ?? ""}|${r.ServiceName ?? ""}|${r.ChargeDescription ?? ""}`),
    meta: entityRecords(CLOUDFLARE_KINDS.subscription, subs, (s) => s.id),
    // Invoices are dated records of their own kind; one without a readable day is counted, never stored.
    side: [sideKind(CLOUDFLARE_KINDS.invoice, invoices, invoiceDay, (dated) => entityRecords(CLOUDFLARE_KINDS.invoice, dated, (i) => i.id, invoiceDay))],
    started,
  });
}

const secondsOf = (iso: string | null | undefined) => (iso ? Date.parse(iso) / 1000 : NaN);
const zoneRef = (s: CloudflareSubscription): ContributorRef => (s.zone?.id ? { kind: "other", id: s.zone.id, name: s.zone.name || s.zone.id } : { kind: "other", id: ACCOUNT.id, name: ACCOUNT.name });
const productRef = (s: CloudflareSubscription): ContributorRef => ({ kind: "sku", id: s.rate_plan?.id || "plan", name: s.rate_plan?.public_name || s.rate_plan?.id || "Plan" });

/** Months a subscription's period runs (its `frequency`); null when it has none (free plans, one-time charges). */
const PERIOD_MONTHS: Record<string, number> = { monthly: 1, quarterly: 3, yearly: 12, annual: 12 };

/** `iso` moved `n` months on, its day of the month kept (clamped to the month's last day) and its time of day kept. */
function monthsOn(iso: string, n: number): string {
  const t = new Date(iso);
  const day = t.getUTCDate();
  const out = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + n, 1, t.getUTCHours(), t.getUTCMinutes(), t.getUTCSeconds(), t.getUTCMilliseconds()));
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, last));
  return out.toISOString();
}

/** The end (exclusive) of the period a renewal from `at` pays for; null when the subscription has no period. */
function renewalEnd(s: CloudflareSubscription, at: string): string | null {
  const n = PERIOD_MONTHS[s.frequency ?? ""];
  return n ? monthsOn(at, n) : null;
}

/**
 * The end of the period a first (prorated) charge at `at` pays for: the subscription's first renewal after the charge.
 * The renewals fall on one series, every period from any one of them: the current period's start is one, so the series
 * is found from it in either direction (it moves on at each renewal; the renewal after `at` does not). With no current
 * period, one period from the charge.
 */
function firstChargeEnd(s: CloudflareSubscription, at: string): string | null {
  const n = PERIOD_MONTHS[s.frequency ?? ""];
  if (!n) return null;
  const start = s.current_period_start && Number.isFinite(Date.parse(s.current_period_start)) ? new Date(s.current_period_start).toISOString() : null;
  if (!start) return monthsOn(at, n);
  // The first renewal of the series after `at`: step back from the current start while the one before is after `at`,
  // or on while it is not after `at`. Each step is from the current start itself, so its day of the month is kept.
  let i = 0;
  while (i > -1_000 && monthsOn(start, n * (i - 1)) > at) i--;
  while (i < 1_000 && monthsOn(start, n * i) <= at) i++;
  return monthsOn(start, n * i);
}

/**
 * Which subscriptions an invoice pays, with each one's share of it and the end of the period it pays for: a first
 * charge (to the subscription's next renewal), a renewal (one period on), or none.
 */
export function attribute(inv: CloudflareInvoice, subs: CloudflareSubscription[], matchSeconds: number): { sub: CloudflareSubscription; share: number; until: string | null }[] {
  const at = secondsOf(inv.occurred_at);
  if (!Number.isFinite(at)) return [];
  const when = new Date(at * 1000).toISOString();
  const paid = subs.filter((s) => (s.price ?? 0) > 0);
  // The subscription created soonest after the invoice (a few seconds: the purchase), when no other is as close.
  const near = paid
    .map((s) => ({ s, d: secondsOf(s.created_date) - at }))
    .filter((x) => Number.isFinite(x.d) && x.d >= -5 && x.d <= matchSeconds)
    .sort((a, b) => a.d - b.d);
  if (near.length && (near.length === 1 || near[1].d - near[0].d > 5)) return [{ sub: near[0].s, share: 1, until: firstChargeEnd(near[0].s, when) }];
  const day = invoiceDay(inv);
  const renewing = paid.filter((s) => s.frequency === "monthly" && s.current_period_start && s.current_period_start.slice(8, 10) === day.slice(8, 10) && (s.created_date ?? "") < (inv.occurred_at ?? ""));
  const sum = renewing.reduce((t, s) => t + (s.price ?? 0), 0);
  return sum > 0 ? renewing.map((s) => ({ sub: s, share: (s.price ?? 0) / sum, until: renewalEnd(s, when) })) : [];
}

/**
 * Invoices and pay-as-you-go rows -> facts at zone > service, for days in [from, to]. An invoice that pays a
 * subscription's period is spread over that period's days by time, its parts in whole cents that add up to it
 * (allocate); one that pays no period we can see (Registrar, one-time charges, refunds) is on its day.
 */
export function cloudflareFacts(invoices: CloudflareInvoice[], subs: CloudflareSubscription[], usage: CloudflareUsageRow[], o: Pick<CloudflareOptions, "service" | "match_seconds">, from: string, to: string): { facts: FactInput[]; unreadable: number; attributed: number; other: number } {
  const b = new FactRows({ from, to });
  let attributed = 0;
  let other = 0;
  type Part = { day: string; kind: FactInput["kind"]; path: ContributorRef[]; net: number; currency: string };
  const parts: Part[] = [];
  // Every invoice, wherever its day: one paid earlier can pay for days in the window.
  for (const inv of invoices) {
    const day = invoiceDay(inv);
    if (!isDay(day)) {
      if (!inv.occurred_at || (inv.occurred_at.slice(0, 10) >= from && inv.occurred_at.slice(0, 10) <= to)) b.unreadable();
      continue;
    }
    const inWindow = day >= from && day <= to;
    const amount = inWindow ? b.money.read(inv.amount) : parseAmount(inv.amount);
    if (amount == null) continue;
    const kind: FactInput["kind"] = amount < 0 ? "refund" : "usage";
    const currency = (inv.currency || "usd").toUpperCase();
    const legs = attribute(inv, subs, o.match_seconds);
    if (inWindow) {
      if (legs.length) attributed++;
      else other++;
    }
    if (!legs.length) {
      parts.push({ day, kind, path: [{ kind: "other", id: ACCOUNT.id, name: ACCOUNT.name }, { kind: "sku", id: OTHER.id, name: OTHER.name }], net: amount, currency });
      continue;
    }
    for (const { key: leg, amount: net } of split(amount, legs.map((l) => ({ key: l, weight: l.share })))) {
      const path = [zoneRef(leg.sub), productRef(leg.sub)];
      const days = leg.until && kind === "usage" ? overDays(net, inv.occurred_at!, leg.until) : [{ day, amount: net }];
      for (const d of days) parts.push({ day: d.day, kind, path, net: d.amount, currency });
    }
  }
  b.each(parts, (p) => p.day, (p, day) => b.add(`${p.kind}|${pathKey(day, p.path)}`, fact({ service: o.service, date: day, kind: p.kind, basis: "invoice", path: p.path, net: p.net, currency: p.currency })));
  focusFacts(b, usage, {
    service: o.service,
    path: (r) => [
      r.ZoneName ? { kind: "other", id: r.ZoneName, name: r.ZoneName } : { kind: "other", id: ACCOUNT.id, name: ACCOUNT.name },
      { kind: "sku", id: r.ServiceName || "(no service)", name: r.ServiceName || "(no service)" },
      { kind: "other", id: r.ChargeDescription || r.ServiceName || "(usage)", name: r.ChargeDescription || r.ServiceName || "(usage)" },
    ],
  });
  return { ...b.result(nonZeroNet), attributed, other };
}

/** Stored invoices, subscriptions and usage rows -> facts. No vendor call. */
export function deriveCloudflare(records: RawRecord[], ctx: DeriveContext<CloudflareOptions>): CollectOutput {
  const r = cloudflareFacts(payloads<CloudflareInvoice>(records, CLOUDFLARE_KINDS.invoice), payloads<CloudflareSubscription>(records, CLOUDFLARE_KINDS.subscription), bucketRows<CloudflareUsageRow>(records, CLOUDFLARE_KINDS.usage), ctx.options, ctx.window.from, ctx.window.to);
  return derived(ctx, "cloudflare_derived", r, { zones: distinct(r.facts, 0), invoices_attributed: r.attributed, invoices_other: r.other });
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectCloudflare = viaRaw(fetchCloudflare, deriveCloudflare);

const optionsSchema = object({
  service: string({ default: DEFAULT_SERVICE }),
  account_id: string({ pattern: /^[0-9a-f]{32}$/, hint: "the Cloudflare account id (32 hex characters)" }),
  match_seconds: number({ default: 120, min: 0, max: 3600 }),
  auth: object({ token_env: envName("CLOUDFLARE_API_TOKEN") }),
});

/** Cloudflare: the account's invoices per zone and product, and pay-as-you-go usage (account billing API). */
export const cloudflare: Connector<CloudflareOptions> = {
  describe: {
    type: "cloudflare",
    vendor: "cloudflare",
    name: "Cloudflare",
    defaultCategory: "network-domains",
    costType: "metered",
    kinds: ["other", "sku"],
    credentials: [
      {
        option: "token_env",
        what: "API token",
        scope: "account-owned token: Account > Billing Read, Account > Account Analytics Read, Zone (all zones) > Analytics Read",
        readOnly: true,
        required: true,
      },
    ],
    everyHours: 6,
    settleDays: 1,
    rereadDays: 3,
    // https://developers.cloudflare.com/api/resources/accounts/ : billing history has no date filter; billable usage
    // reads 31 days a request, with no documented history limit.
    history: historyCap("Cloudflare documents no history limit for billable usage"),
    lookback: { days: 3 },
    // An invoice is spread over the period it pays for (up to a year for a yearly plan's first charge): every derive
    // rebooks the last year from the raw store, and the stored history is rebuilt once (1).
    rederiveDays: 366,
    deriveVersion: 1,
    onePerType: true,
  },
  options: optionsSchema as Connector<CloudflareOptions>["options"],
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchCloudflare,
  derive: deriveCloudflare,
  collect: collectCloudflare,
};
