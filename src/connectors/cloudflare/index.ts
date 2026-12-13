import { envName, number, object, string } from "../../config/schema.ts";
import { listField } from "../../http.ts";
import { daySpans } from "../../time.ts";
import { bearer, vendorClient, type VendorClient } from "../client.ts";
import { fact, FactMerger, isDay, pathKey } from "../facts.ts";
import { AmountCounter } from "../money.ts";
import { readSpans } from "../read-loop.ts";
import { bucketRecords, bucketRows, entityRecords, payloads, viaRaw } from "../raw.ts";
import { emptyOutput, type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";

/**
 * Cloudflare dollars per zone and service for one account, from the account billing API (token: Billing Read and the
 * analytics reads, nothing else):
 *   GET /client/v4/accounts/{id}/billing/history?per_page=50&page=N   every invoice the account was charged (dollars)
 *   GET /client/v4/accounts/{id}/subscriptions?per_page=50&page=N     zone plans and add-ons: zone, product, monthly price
 *   GET /client/v4/accounts/{id}/billable-usage?from&to              pay-as-you-go usage (FOCUS rows), at most 31 days per request
 * An invoice has no line items in the API, so it is attributed here: a subscription created within `match_seconds` after
 * the invoice is its first (prorated) charge; an invoice on a subscription's monthly renewal day is split over the
 * subscriptions renewing that day, by price; anything else (Registrar purchases and renewals, one-time charges) is the
 * account's "Registrar and other charges" line. Line items: zone > service (product). Invoices are on the invoice basis
 * (their UTC day); pay-as-you-go rows are usage on their charge period's day.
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
export interface CloudflareUsageRow {
  ChargePeriodStart?: string | null;
  ServiceName?: string | null;
  ChargeDescription?: string | null;
  ZoneName?: string | null;
  BilledCost?: number | string | null;
  ConsumedQuantity?: number | string | null;
  ConsumedUnit?: string | null;
  BillingCurrency?: string | null;
}

/** Raw record kinds: invoices (dated), subscriptions (metadata), pay-as-you-go rows by day, zone and service. */
export const CLOUDFLARE_KINDS = { invoice: "cloudflare.invoice", subscription: "cloudflare.subscription", usage: "cloudflare.usage" } as const;

const invoiceDay = (i: CloudflareInvoice) => i.occurred_at?.slice(0, 10) ?? "";
const usageDay = (r: CloudflareUsageRow) => r.ChargePeriodStart?.slice(0, 10) ?? "";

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
  const invoices = (await readAll<CloudflareInvoice>(client, `${acct}/billing/history`)).filter((i) => !isDay(invoiceDay(i)) || (invoiceDay(i) >= ctx.window.from && invoiceDay(i) <= ctx.window.to));
  ctx.log({ event: "cloudflare_billing_read", subscriptions: subs.length, invoices: invoices.length, ms: Date.now() - started });
  const out = await readSpans<CloudflareUsageRow>(ctx, {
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
    started,
  });
  // Invoices are dated records of their own kind; one without a readable day is counted, never stored.
  const dated = invoices.filter((i) => isDay(invoiceDay(i)));
  out.records.push(...entityRecords(CLOUDFLARE_KINDS.invoice, dated, (i) => i.id, invoiceDay));
  out.unreadable += invoices.length - dated.length;
  out.complete.push(CLOUDFLARE_KINDS.invoice);
  return out;
}

const secondsOf = (iso: string | null | undefined) => (iso ? Date.parse(iso) / 1000 : NaN);
const zoneRef = (s: CloudflareSubscription): ContributorRef => (s.zone?.id ? { kind: "other", id: s.zone.id, name: s.zone.name || s.zone.id } : { kind: "other", id: ACCOUNT.id, name: ACCOUNT.name });
const productRef = (s: CloudflareSubscription): ContributorRef => ({ kind: "sku", id: s.rate_plan?.id || "plan", name: s.rate_plan?.public_name || s.rate_plan?.id || "Plan" });

/** Which subscriptions an invoice pays, with each one's share of it: a first charge, a monthly renewal, or none. */
export function attribute(inv: CloudflareInvoice, subs: CloudflareSubscription[], matchSeconds: number): { sub: CloudflareSubscription; share: number }[] {
  const at = secondsOf(inv.occurred_at);
  if (!Number.isFinite(at)) return [];
  const paid = subs.filter((s) => (s.price ?? 0) > 0);
  // The subscription created soonest after the invoice (a few seconds: the purchase), when no other is as close.
  const near = paid
    .map((s) => ({ s, d: secondsOf(s.created_date) - at }))
    .filter((x) => Number.isFinite(x.d) && x.d >= -5 && x.d <= matchSeconds)
    .sort((a, b) => a.d - b.d);
  if (near.length && (near.length === 1 || near[1].d - near[0].d > 5)) return [{ sub: near[0].s, share: 1 }];
  const day = invoiceDay(inv);
  const renewing = paid.filter((s) => s.frequency === "monthly" && s.current_period_start && s.current_period_start.slice(8, 10) === day.slice(8, 10) && (s.created_date ?? "") < (inv.occurred_at ?? ""));
  const sum = renewing.reduce((t, s) => t + (s.price ?? 0), 0);
  return sum > 0 ? renewing.map((s) => ({ sub: s, share: (s.price ?? 0) / sum })) : [];
}

/** Invoices and pay-as-you-go rows -> facts at zone > service, for days in [from, to]. */
export function cloudflareFacts(invoices: CloudflareInvoice[], subs: CloudflareSubscription[], usage: CloudflareUsageRow[], o: Pick<CloudflareOptions, "service" | "match_seconds">, from: string, to: string): { facts: FactInput[]; unreadable: number; attributed: number; other: number } {
  const money = new AmountCounter();
  const merged = new FactMerger();
  let unreadable = 0;
  let attributed = 0;
  let other = 0;
  for (const inv of invoices) {
    const day = invoiceDay(inv);
    if (!isDay(day)) {
      unreadable++;
      continue;
    }
    if (day < from || day > to) continue;
    const amount = money.read(inv.amount);
    if (amount == null) continue;
    const kind: FactInput["kind"] = amount < 0 ? "refund" : "usage";
    const parts = attribute(inv, subs, o.match_seconds);
    if (parts.length) attributed++;
    else other++;
    const legs = parts.length ? parts.map((p) => ({ path: [zoneRef(p.sub), productRef(p.sub)], net: amount * p.share })) : [{ path: [{ kind: "other" as const, id: ACCOUNT.id, name: ACCOUNT.name }, { kind: "sku" as const, id: OTHER.id, name: OTHER.name }], net: amount }];
    for (const leg of legs) merged.add(`${kind}|${pathKey(day, leg.path)}`, fact({ service: o.service, date: day, kind, basis: "invoice", path: leg.path, net: leg.net, currency: (inv.currency || "usd").toUpperCase() }));
  }
  for (const r of usage) {
    const day = usageDay(r);
    if (!isDay(day)) {
      unreadable++;
      continue;
    }
    if (day < from || day > to) continue;
    const net = money.read(r.BilledCost);
    if (net == null) continue;
    const q = r.ConsumedQuantity == null ? null : Number(r.ConsumedQuantity);
    const path: ContributorRef[] = [
      r.ZoneName ? { kind: "other", id: r.ZoneName, name: r.ZoneName } : { kind: "other", id: ACCOUNT.id, name: ACCOUNT.name },
      { kind: "sku", id: r.ServiceName || "(no service)", name: r.ServiceName || "(no service)" },
      { kind: "other", id: r.ChargeDescription || r.ServiceName || "(usage)", name: r.ChargeDescription || r.ServiceName || "(usage)" },
    ];
    merged.add(`usage|${pathKey(day, path)}`, fact({ service: o.service, date: day, path, net, currency: r.BillingCurrency || "USD", quantity: q != null && Number.isFinite(q) ? q : null, unit: r.ConsumedUnit ?? null }));
  }
  return { facts: merged.facts().filter((f) => Math.abs(f.net) > 1e-9), unreadable: unreadable + money.invalid, attributed, other };
}

/** Stored invoices, subscriptions and usage rows -> facts. No vendor call. */
export function deriveCloudflare(records: RawRecord[], ctx: DeriveContext<CloudflareOptions>): CollectOutput {
  const out = emptyOutput();
  const r = cloudflareFacts(payloads<CloudflareInvoice>(records, CLOUDFLARE_KINDS.invoice), payloads<CloudflareSubscription>(records, CLOUDFLARE_KINDS.subscription), bucketRows<CloudflareUsageRow>(records, CLOUDFLARE_KINDS.usage), ctx.options, ctx.window.from, ctx.window.to);
  out.facts = r.facts;
  out.unreadable = r.unreadable;
  const total = r.facts.reduce((t, f) => t + f.net, 0);
  ctx.log({ event: "cloudflare_derived", from: ctx.window.from, to: ctx.window.to, facts: r.facts.length, zones: new Set(r.facts.map((f) => f.path[0].id)).size, invoices_attributed: r.attributed, invoices_other: r.other, net: Math.round(total * 100) / 100, unreadable: r.unreadable });
  return out;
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
    lookback: { days: 3 },
    onePerType: true,
  },
  options: optionsSchema as Connector<CloudflareOptions>["options"],
  serviceRefs: (o) => (o.service !== DEFAULT_SERVICE ? [{ path: "service", id: o.service }] : []),
  fetch: fetchCloudflare,
  derive: deriveCloudflare,
  collect: collectCloudflare,
};
