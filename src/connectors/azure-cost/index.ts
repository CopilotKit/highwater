import { envName, object, record, string } from "../../config/schema.ts";
import { ConnectorError } from "../../errors.ts";
import { listField, unexpectedShape } from "../../http.ts";
import { daySpans } from "../../time.ts";
import { bearer, fieldCursor, vendorClient, type VendorClient } from "../client.ts";
import { fact, FactMerger, pathKey } from "../facts.ts";
import { AmountCounter, parseAmount } from "../money.ts";
import { bucketRecords, bucketRows, viaRaw } from "../raw.ts";
import { readSpans } from "../read-loop.ts";
import { emptyOutput, type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FetchOutput, type RawRecord } from "../types.ts";

/**
 * Azure cost from the Cost Management Query API (learn.microsoft.com/rest/api/cost-management/query/usage), read by a
 * service principal with only the Cost Management Reader role on each subscription:
 *   POST https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token      client credentials -> access token
 *   POST /subscriptions/{id}/providers/Microsoft.CostManagement/query      ActualCost, daily, grouped by resource
 *        group, service, meter and charge type; `properties.nextLink` holds the next page (POST the same body to it).
 * Days are UTC days (UsageDate). Cost Management throttles hard (a few queries a minute per client); the shared
 * retry loop waits as long as its x-ms-ratelimit-*-retry-after headers say.
 */
const SOURCE = "azure-cost";
const DEFAULT_SERVICE = "azure";
const ARM = "https://management.azure.com";
const API_VERSION = "2023-11-01";
/** Days per query: a custom range may span up to a year, and every query counts against a tight throttle. */
const SPAN_DAYS = 365;
/**
 * Tries per request. Cost Management throttles per client type to a few queries a minute and says how long to wait
 * (up to a minute), so the shared default (3) gives up while the backfill is still within its budget.
 */
const TRIES = 6;
const GROUPS = ["ResourceGroupName", "ServiceName", "Meter", "ChargeType"] as const;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface AzureOptions {
  service: string;
  /** Subscriptions to read: subscription id -> display name. */
  subscriptions: Record<string, string>;
  auth: { tenant_id_env: string; client_id_env: string; client_secret_env: string };
}

/** One query row, as stored. */
export interface AzureRow {
  subscription: string;
  day: string;
  resource_group: string | null;
  service: string | null;
  meter: string | null;
  charge_type: string | null;
  currency: string | null;
  cost: unknown;
  quantity: unknown;
}

interface QueryBody {
  properties?: { nextLink?: string | null; columns?: { name?: string }[]; rows?: unknown[][] };
}

/** UsageDate 20261117 -> "2026-11-17"; anything else -> null (the row is counted unreadable). */
export function usageDay(v: unknown): string | null {
  const s = String(v ?? "");
  return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null;
}

/** A query page's rows -> objects by column name. */
export function rowsOf(body: QueryBody, subscription: string, path: string): AzureRow[] {
  const p = body.properties;
  if (!p) throw unexpectedShape(SOURCE, path);
  const rows = listField<unknown[]>(p, "rows", SOURCE, path, ["nextLink", "columns"]);
  const idx = new Map((p.columns ?? []).map((c, i) => [c.name ?? "", i]));
  for (const c of ["Cost", "UsageDate", ...GROUPS]) if (rows.length && !idx.has(c)) throw unexpectedShape(SOURCE, path);
  const col = (r: unknown[], c: string) => (idx.has(c) ? r[idx.get(c)!] : null);
  const str = (v: unknown) => (v == null || v === "" ? null : String(v));
  return rows.map((r) => ({
    subscription,
    day: usageDay(col(r, "UsageDate")) ?? "",
    resource_group: str(col(r, "ResourceGroupName")),
    service: str(col(r, "ServiceName")),
    meter: str(col(r, "Meter")),
    charge_type: str(col(r, "ChargeType")),
    currency: str(col(r, "Currency")),
    cost: col(r, "Cost"),
    quantity: col(r, "UsageQuantity"),
  }));
}

/** Client credentials -> an ARM access token. */
async function accessToken(ctx: CollectContext<AzureOptions>): Promise<string> {
  const s = ctx.secrets;
  if (!GUID.test(s.tenant_id_env)) throw new ConnectorError("azure-cost: the tenant id is not a GUID");
  const url = `https://login.microsoftonline.com/${s.tenant_id_env}/oauth2/v2.0/token`;
  const auth = vendorClient({ source: SOURCE, base: url, fetchImpl: ctx.fetchImpl, log: ctx.log });
  const body = new URLSearchParams({ grant_type: "client_credentials", client_id: s.client_id_env, client_secret: s.client_secret_env, scope: `${ARM}/.default` }).toString();
  const tok = (await auth.post(url, body, { headers: { "Content-Type": "application/x-www-form-urlencoded" }, path: "/oauth2/v2.0/token" })) as { access_token?: string };
  if (!tok.access_token) throw new ConnectorError("azure-cost: no access token returned");
  return tok.access_token;
}

/** Every row of one subscription for one span (pages by nextLink). */
async function readSubscription(client: VendorClient, subscription: string, span: { from: string; to: string }): Promise<AzureRow[]> {
  const path = `/subscriptions/${subscription}/providers/Microsoft.CostManagement/query`;
  const q = JSON.stringify({
    type: "ActualCost",
    timeframe: "Custom",
    timePeriod: { from: `${span.from}T00:00:00Z`, to: `${span.to}T23:59:59Z` },
    dataset: {
      granularity: "Daily",
      aggregation: { totalCost: { name: "Cost", function: "Sum" }, totalQuantity: { name: "UsageQuantity", function: "Sum" } },
      grouping: GROUPS.map((name) => ({ type: "Dimension", name })),
    },
  });
  return client.pages<AzureRow, string>(`query ${subscription}`, async (next) => {
    const body = (await client.post(next ?? `${path}?api-version=${API_VERSION}`, q, { headers: { "Content-Type": "application/json" }, path })) as QueryBody;
    return { items: rowsOf(body, subscription, path), next: fieldCursor(body.properties, "nextLink") };
  });
}

/** Raw record kind (raw store): daily cost rows by subscription, resource group, service, meter and charge type. */
export const AZURE_KINDS = { cost: "azure.cost" } as const;

const rowKey = (r: AzureRow) => [r.day, r.subscription, r.resource_group, r.service, r.meter, r.charge_type, r.currency].join("|");

/** The vendor read: each subscription, span by span. */
export async function fetchAzure(ctx: CollectContext<AzureOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const subs = Object.keys(ctx.options.subscriptions);
  const client = vendorClient({ source: SOURCE, base: ARM, headers: bearer(await accessToken(ctx)), fetchImpl: ctx.fetchImpl, log: ctx.log, tries: TRIES });
  ctx.log({ event: "azure_cost_token_read", subscriptions: subs.length, ms: Date.now() - started });
  return readSpans<AzureRow>(ctx, {
    source: "azure",
    kind: AZURE_KINDS.cost,
    spans: daySpans(ctx.window.from, ctx.window.to, SPAN_DAYS),
    read: async (span) => {
      const rows: AzureRow[] = [];
      const per: Record<string, number> = {};
      for (const sub of subs) {
        const r = await readSubscription(client, sub, span);
        per[ctx.options.subscriptions[sub] || sub] = r.length;
        rows.push(...r);
      }
      return { rows, log: { subscriptions: per } };
    },
    dayOf: (r) => r.day,
    records: (rows) => bucketRecords(AZURE_KINDS.cost, rows, (r) => r.day, rowKey),
    started,
  });
}

/** One row's path: subscription > resource group > Azure service > meter. */
export function azurePath(r: AzureRow, o: AzureOptions): ContributorRef[] {
  const rg = r.resource_group || "(no resource group)";
  const svc = r.service || "(no service)";
  const meter = r.meter || "(no meter)";
  return [
    { kind: "account", id: r.subscription, name: o.subscriptions[r.subscription] || r.subscription },
    { kind: "project", id: rg.toLowerCase(), name: rg },
    { kind: "sku", id: svc, name: svc },
    { kind: "other", id: meter, name: meter },
  ];
}

/** Stored rows -> facts (a Refund charge is a refund fact). No vendor call. */
export function deriveAzure(records: RawRecord[], ctx: DeriveContext<AzureOptions>): CollectOutput {
  const out = emptyOutput();
  const money = new AmountCounter();
  const merger = new FactMerger();
  const { from, to } = ctx.window;
  for (const r of bucketRows<AzureRow>(records, AZURE_KINDS.cost)) {
    if (r.day < from || r.day > to) continue;
    const cost = money.read(r.cost);
    if (cost == null || Math.abs(cost) < 1e-9) continue;
    const kind = /refund/i.test(r.charge_type ?? "") ? "refund" : "usage";
    const path = azurePath(r, ctx.options);
    const qty = r.quantity == null ? null : parseAmount(r.quantity);
    merger.add(`${pathKey(r.day, path)}|${kind}|${r.currency ?? ""}`, fact({ service: ctx.options.service, date: r.day, path, net: cost, kind, currency: r.currency || "USD", quantity: qty }));
  }
  out.facts = merger.facts();
  out.unreadable = money.invalid;
  ctx.log({ event: "azure_cost_derived", from, to, facts: out.facts.length, subscriptions: new Set(out.facts.map((f) => f.path[0].id)).size, invalid_amounts: money.invalid, unreadable: out.unreadable });
  return out;
}

const optionsSchema = object({
  service: string({ default: DEFAULT_SERVICE }),
  subscriptions: record(string(), { keyPattern: GUID }),
  auth: object({ tenant_id_env: envName("AZURE_TENANT_ID"), client_id_env: envName("AZURE_CLIENT_ID"), client_secret_env: envName("AZURE_CLIENT_SECRET") }),
});

/** Azure: daily actual cost per subscription, resource group, service and meter, from Cost Management. */
export const azureCost: Connector<AzureOptions> = {
  describe: {
    type: "azure-cost",
    vendor: "azure",
    name: "Azure Cost Management",
    defaultCategory: "cloud",
    costType: "metered",
    kinds: ["account", "project", "sku", "other"],
    credentials: [
      { option: "tenant_id_env", what: "Directory (tenant) id", scope: "not a secret", readOnly: true, required: true },
      { option: "client_id_env", what: "Service principal (app) id", scope: "Cost Management Reader on each subscription", readOnly: true, required: true },
      { option: "client_secret_env", what: "Its client secret", scope: "same service principal", readOnly: true, required: true },
    ],
    // Usage lands 8-24 hours late and is revised for a few days; a month is final a few days after it closes.
    everyHours: 6,
    settleDays: 3,
    rereadDays: 7,
    lookback: { days: 3, monthClose: 5 },
    onePerType: true,
  },
  options: optionsSchema as Connector<AzureOptions>["options"],
  serviceRefs: (o) => (o.service !== DEFAULT_SERVICE ? [{ path: "service", id: o.service }] : []),
  fetch: fetchAzure,
  derive: deriveAzure,
  collect: viaRaw(fetchAzure, deriveAzure),
};
