import { importPKCS8, SignJWT } from "jose";
import { envName, list, object, optional, string } from "../../config/schema.ts";
import { ConnectorError } from "../../errors.ts";
import { listField } from "../../http.ts";
import { daySpans } from "../../time.ts";
import { bearer, fieldCursor, vendorClient, type VendorClient } from "../client.ts";
import { fact, FactMerger, pathKey } from "../facts.ts";
import { AmountCounter, parseAmount } from "../money.ts";
import { bucketRecords, bucketRows, viaRaw } from "../raw.ts";
import { readSpans } from "../read-loop.ts";
import { emptyOutput, type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";

/**
 * Google Cloud cost from the Cloud Billing detailed usage cost export in BigQuery
 * (cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/detailed-usage), read by a service account that
 * has BigQuery Data Viewer on the export dataset (or on views over it) and BigQuery Job User on the query project:
 *   POST https://oauth2.googleapis.com/token            service-account JWT -> access token (scope bigquery.readonly)
 *   POST /bigquery/v2/projects/{project}/queries         one aggregate query per table and span, rows by
 *        day x project x service x SKU x cost type; GET .../queries/{jobId}?pageToken for the next pages.
 * Days are Pacific days (DATE(usage_start_time, "America/Los_Angeles")): Cloud Billing's reports and invoice months use
 * Pacific time, so a month here adds up to that month's invoice. Net = cost + credits (credits are negative).
 */
const SOURCE = "gcp-billing";
const DEFAULT_SERVICE = "google-cloud";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const BIGQUERY = "https://bigquery.googleapis.com/bigquery/v2";
const SCOPE = "https://www.googleapis.com/auth/bigquery.readonly";
const BILLING_TZ = "America/Los_Angeles";
/** Days per query: the export is partitioned by day, so a span is one scan of that many partitions. */
const SPAN_DAYS = 92;
const PAGE_ROWS = 20_000;
/** A fully qualified BigQuery table or view: project.dataset.table. */
const TABLE = /^[a-z][a-z0-9-]{4,61}[a-z0-9]\.[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/;

export interface GcpOptions {
  service: string;
  /** The export tables (or views over them), one per billing account: project.dataset.table. */
  tables: string[];
  /** The project the queries run (and are billed) in. Default: the service account's own project. */
  project: string | null;
  /** The dataset location. */
  location: string;
  auth: { service_account_json_env: string };
}

/** One row of the aggregate query, as stored (numbers as BigQuery sends them: strings). */
export interface GcpRow {
  table: string;
  day: string;
  invoice_month: string | null;
  project_id: string | null;
  project_name: string | null;
  service_id: string | null;
  service_name: string | null;
  sku_id: string | null;
  sku_name: string | null;
  cost_type: string | null;
  currency: string | null;
  cost: string | number | null;
  credits: string | number | null;
  quantity: string | number | null;
  unit: string | null;
}

const COLUMNS = ["day", "invoice_month", "project_id", "project_name", "service_id", "service_name", "sku_id", "sku_name", "cost_type", "currency", "cost", "credits", "quantity", "unit"] as const;

/** The aggregate query for one table: `from` and `to` are Pacific days, inclusive. */
export function costQuery(table: string): string {
  const day = `DATE(usage_start_time, "${BILLING_TZ}")`;
  return [
    `SELECT CAST(${day} AS STRING) AS day, invoice.month AS invoice_month, project.id AS project_id, ANY_VALUE(project.name) AS project_name,`,
    "  service.id AS service_id, ANY_VALUE(service.description) AS service_name, sku.id AS sku_id, ANY_VALUE(sku.description) AS sku_name,",
    "  cost_type, currency, SUM(cost) AS cost, SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)) AS credits,",
    "  SUM(usage.amount_in_pricing_units) AS quantity, ANY_VALUE(usage.pricing_unit) AS unit",
    `FROM \`${table}\``,
    `WHERE ${day} BETWEEN @from AND @to`,
    "GROUP BY day, invoice_month, project_id, service_id, sku_id, cost_type, currency",
  ].join("\n");
}

interface QueryPage {
  jobComplete?: boolean;
  jobReference?: { jobId?: string; location?: string };
  schema?: { fields?: { name?: string }[] };
  rows?: { f?: { v?: unknown }[] }[];
  pageToken?: string;
}

/** BigQuery's `{f: [{v}]}` rows -> objects by the schema's field names. */
export function rowsOf(page: QueryPage, table: string): GcpRow[] {
  const names = (page.schema?.fields ?? []).map((f) => f.name ?? "");
  return (page.rows ?? []).map((r) => {
    const o: Record<string, unknown> = { table };
    (r.f ?? []).forEach((c, i) => (o[names[i]] = c.v ?? null));
    return o as unknown as GcpRow;
  });
}

interface ServiceAccount {
  client_email?: string;
  private_key?: string;
  project_id?: string;
}

function serviceAccount(json: string): Required<ServiceAccount> {
  let sa: ServiceAccount;
  try {
    sa = JSON.parse(json) as ServiceAccount;
  } catch {
    throw new ConnectorError("gcp-billing: the service account key is not JSON");
  }
  if (!sa.client_email || !sa.private_key || !sa.project_id) throw new ConnectorError("gcp-billing: the service account key has no client_email, private_key or project_id");
  return { client_email: sa.client_email, private_key: sa.private_key, project_id: sa.project_id };
}

/** Service-account JWT -> access token (oauth2 jwt-bearer grant). */
async function accessToken(ctx: CollectContext<GcpOptions>, sa: Required<ServiceAccount>): Promise<string> {
  const now = Math.floor(ctx.now.getTime() / 1000);
  const key = await importPKCS8(sa.private_key, "RS256");
  const assertion = await new SignJWT({ scope: SCOPE }).setProtectedHeader({ alg: "RS256", typ: "JWT" }).setIssuer(sa.client_email).setAudience(TOKEN_URL).setIssuedAt(now).setExpirationTime(now + 3600).sign(key);
  const auth = vendorClient({ source: SOURCE, base: TOKEN_URL, fetchImpl: ctx.fetchImpl, log: ctx.log });
  const body = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString();
  const tok = (await auth.post(TOKEN_URL, body, { headers: { "Content-Type": "application/x-www-form-urlencoded" }, path: "/token" })) as { access_token?: string };
  if (!tok.access_token) throw new ConnectorError("gcp-billing: no access token returned");
  return tok.access_token;
}

/** Every row of one table for one span: the query, then its result pages (a job that is still running is polled). */
async function readTable(client: VendorClient, o: GcpOptions, project: string, table: string, span: { from: string; to: string }): Promise<GcpRow[]> {
  const path = `/projects/${encodeURIComponent(project)}/queries`;
  const param = (name: string, value: string) => ({ name, parameterType: { type: "DATE" }, parameterValue: { value } });
  let job: { id: string; location: string } | null = null;
  return client.pages<GcpRow, { token: string | null }>(`query ${table}`, async (cursor) => {
    let page: QueryPage;
    if (!cursor) {
      const q = { query: costQuery(table), useLegacySql: false, parameterMode: "NAMED", queryParameters: [param("from", span.from), param("to", span.to)], location: o.location, maxResults: PAGE_ROWS, timeoutMs: 60_000 };
      page = (await client.post(path, JSON.stringify(q), { headers: { "Content-Type": "application/json" }, path })) as QueryPage;
      job = { id: page.jobReference?.jobId ?? "", location: page.jobReference?.location ?? o.location };
      if (!job.id) throw new ConnectorError(`gcp-billing: the query on ${table} returned no job`);
    } else {
      const q = new URLSearchParams({ location: job!.location, maxResults: String(PAGE_ROWS), timeoutMs: "60000", ...(cursor.token ? { pageToken: cursor.token } : {}) });
      page = (await client.get(`${path}/${encodeURIComponent(job!.id)}?${q}`, { path: `${path}/{job}` })) as QueryPage;
    }
    // A finished job with no rows has no `rows` key; any other shape is a changed API.
    const rows = page.jobComplete ? (page.rows === undefined ? [] : listField(page, "rows", SOURCE, path)) : [];
    const items = page.jobComplete ? rowsOf({ ...page, rows: rows as QueryPage["rows"] }, table) : [];
    const next = page.jobComplete ? fieldCursor(page, "pageToken") : null;
    return { items, next: !page.jobComplete ? { token: null } : next ? { token: next } : null };
  });
}

/** Raw record kind (raw store): aggregate cost rows by day, table, project, service, SKU and cost type. */
export const GCP_KINDS = { cost: "gcp.cost" } as const;

const rowKey = (r: GcpRow) => [r.day, r.table, r.project_id, r.service_id, r.sku_id, r.cost_type, r.currency].join("|");

/** The vendor read: each table, span by span. */
export async function fetchGcp(ctx: CollectContext<GcpOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const sa = serviceAccount(ctx.secrets.service_account_json_env);
  const project = ctx.options.project ?? sa.project_id;
  const client = vendorClient({ source: SOURCE, base: BIGQUERY, headers: bearer(await accessToken(ctx, sa)), fetchImpl: ctx.fetchImpl, log: ctx.log });
  ctx.log({ event: "gcp_billing_token_read", project, tables: ctx.options.tables.length, ms: Date.now() - started });
  return readSpans<GcpRow>(ctx, {
    source: "gcp_billing",
    kind: GCP_KINDS.cost,
    spans: daySpans(ctx.window.from, ctx.window.to, SPAN_DAYS),
    read: async (span) => {
      const rows: GcpRow[] = [];
      const per: Record<string, number> = {};
      for (const table of ctx.options.tables) {
        const r = await readTable(client, ctx.options, project, table, span);
        per[table.split(".").at(-1)!] = r.length;
        rows.push(...r);
      }
      return { rows, log: { tables: per } };
    },
    dayOf: (r) => r.day,
    records: (rows) => bucketRecords(GCP_KINDS.cost, rows, (r) => r.day, rowKey),
    started,
  });
}

/** One row's path: project > Google Cloud service > SKU. */
export function gcpPath(r: GcpRow): ContributorRef[] {
  const project = r.project_id || "(no project)";
  const svc = r.service_id || "(no service)";
  const sku = r.sku_id || "(no SKU)";
  return [
    { kind: "project", id: project, name: r.project_name || project },
    { kind: "sku", id: svc, name: r.service_name || svc },
    { kind: "other", id: sku, name: r.sku_name || sku },
  ];
}

/** Stored rows -> facts: net = cost + credits; tax rows are tax facts on the project. No vendor call. */
export function deriveGcp(records: RawRecord[], ctx: DeriveContext<GcpOptions>): CollectOutput {
  const out = emptyOutput();
  const money = new AmountCounter();
  const merger = new FactMerger();
  const { from, to } = ctx.window;
  let credits = 0;
  for (const r of bucketRows<GcpRow>(records, GCP_KINDS.cost)) {
    if (r.day < from || r.day > to) continue;
    const cost = money.read(r.cost);
    const credit = money.read(r.credits ?? 0);
    if (cost == null || credit == null) continue;
    const net = cost + credit;
    if (Math.abs(cost) < 1e-9 && Math.abs(credit) < 1e-9) continue;
    credits += credit;
    const tax = r.cost_type === "tax";
    const path = tax ? gcpPath(r).slice(0, 1) : gcpPath(r);
    const qty = tax || r.quantity == null ? null : parseAmount(r.quantity);
    const f: FactInput = fact({ service: ctx.options.service, date: r.day, path, net, list: cost, discount: -credit, kind: tax ? "tax" : "usage", currency: r.currency || "USD", quantity: qty, unit: qty == null ? null : r.unit });
    merger.add(`${pathKey(r.day, path)}|${f.kind}|${f.currency}`, f);
  }
  out.facts = merger.facts();
  out.unreadable = money.invalid;
  ctx.log({ event: "gcp_billing_derived", from, to, facts: out.facts.length, projects: new Set(out.facts.map((f) => f.path[0].id)).size, credits_usd: Math.round(credits * 100) / 100, invalid_amounts: money.invalid, unreadable: out.unreadable });
  return out;
}

const optionsSchema = object({
  service: string({ default: DEFAULT_SERVICE }),
  tables: list(string({ pattern: TABLE, hint: "a BigQuery table or view such as my-project.billing.gcp_billing_export_resource_v1_XXXXXX_XXXXXX_XXXXXX" })),
  project: optional(string({ pattern: /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/, hint: "a Google Cloud project id" })),
  location: string({ default: "US" }),
  auth: object({ service_account_json_env: envName("GCP_BILLING_SA_JSON") }),
});

/** Google Cloud: detailed usage cost per project, service and SKU, net of credits, from the BigQuery billing export. */
export const gcpBilling: Connector<GcpOptions> = {
  describe: {
    type: "gcp-billing",
    vendor: "google-cloud",
    name: "Google Cloud billing export",
    defaultCategory: "cloud",
    costType: "metered",
    kinds: ["project", "sku", "other"],
    credentials: [
      { option: "service_account_json_env", what: "Service account key (JSON)", scope: "BigQuery Data Viewer on the export dataset, BigQuery Job User on the query project", readOnly: true, required: true },
    ],
    // The export lands several times a day; a day's cost keeps changing for a few days, and the month until it closes.
    everyHours: 6,
    settleDays: 3,
    rereadDays: 7,
    lookback: { days: 3, monthClose: 5 },
    onePerType: true,
    // No `payments`: Google charges the card when spend crosses a threshold as well as monthly, so card charges do not
    // line up with months for the "paying an account we cannot see" check.
  },
  options: optionsSchema as Connector<GcpOptions>["options"],
  serviceRefs: (o) => (o.service !== DEFAULT_SERVICE ? [{ path: "service", id: o.service }] : []),
  fetch: fetchGcp,
  derive: deriveGcp,
  collect: viaRaw(fetchGcp, deriveGcp),
};
