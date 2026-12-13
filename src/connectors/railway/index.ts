import { envName, number, object, record, string } from "../../config/schema.ts";
import { unexpectedShape } from "../../http.ts";
import { addDays, isoDay } from "../../time.ts";
import { bearer, vendorClient, type VendorClient } from "../client.ts";
import { fact, FactMerger, isDay, pathKey } from "../facts.ts";
import { graphql } from "../graphql.ts";
import { AmountCounter } from "../money.ts";
import { readSpans } from "../read-loop.ts";
import { bucketRecords, bucketRows, entityRecords, payloads, viaRaw } from "../raw.ts";
import { emptyOutput, type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";

/**
 * Railway resource usage per project, service and environment, from the public GraphQL API (read queries only):
 *   POST https://backboard.railway.com/graphql/v2   (docs.railway.com/reference/public-api)
 *     usage(workspaceId, groupBy: [PROJECT_ID])                       which projects used anything in a span
 *     usage(projectId, groupBy: [SERVICE_ID, ENVIRONMENT_ID])          one project's usage, per service and environment
 *       (the API refuses a workspace-wide query grouped finer than the project: "too broad")
 *     projects(workspaceId) { services, environments }                 names
 *     workspace(workspaceId) { customer { invoices { items } } }       invoices: the plan and committed-spend lines
 * Usage is quantities (vCPU-minutes, GB-minutes, GB), priced here at Railway's published per-minute rates. A UTC day is
 * one span for the last `daily_days` days; older days (the first backfill) are read a calendar month per span and booked
 * on the span's first day. Line items: project > service > environment > resource. Invoice lines that are not usage
 * (the Pro plan, the committed-spend top-up) are booked on the invoice period's last day under the workspace.
 */
const SOURCE = "railway";
const DEFAULT_SERVICE = "railway";
const PATH = "/graphql/v2";
const WORKSPACE = { id: "workspace", name: "Workspace (plan and commitment)" };

/** The measurements read, what they are called, their unit, and the published price per unit (railway.com/pricing, Dec 2026). */
export const MEASUREMENTS: Record<string, { name: string; unit: string; price: number }> = {
  CPU_USAGE: { name: "vCPU", unit: "vCPU-minute", price: 20 / 43_200 },
  MEMORY_USAGE_GB: { name: "Memory", unit: "GB-minute", price: 10 / 43_200 },
  NETWORK_TX_GB: { name: "Network egress", unit: "GB", price: 0.05 },
  DISK_USAGE_GB: { name: "Volume storage", unit: "GB-minute", price: 0.15 / 43_200 },
  BACKUP_USAGE_GB: { name: "Volume backups", unit: "GB-minute", price: 0.15 / 43_200 },
};

export interface RailwayOptions {
  service: string;
  /** The workspace whose usage is read (the token's workspace). */
  workspace_id: string;
  /** Per measurement: price per unit. Merged over MEASUREMENTS' published prices. */
  prices: Record<string, number>;
  /** Invoice product ids -> names for the non-usage lines (plan, committed-spend top-up). Unknown ids show as the id. */
  invoice_items: Record<string, string>;
  /** Days read one UTC day per span (older days: a calendar month per span). */
  daily_days: number;
  auth: { token_env: string };
}

/** One usage value: a span (a day, or part of a month booked on its first day), a project, service, environment, measurement. */
export interface RailwayUsage {
  /** The span's first day (UTC); the value is booked on it. */
  day: string;
  /** The span's last day (UTC). */
  to: string;
  project_id: string;
  service_id: string | null;
  environment_id: string | null;
  measurement: string;
  value: number | null;
}

export interface RailwayProject {
  id: string;
  name: string;
  services: { id: string; name: string }[];
  environments: { id: string; name: string }[];
}

export interface RailwayInvoice {
  invoiceId: string;
  periodStart: string;
  periodEnd: string;
  total: number | null;
  status: string | null;
  spendCommitmentPrepayment: boolean | null;
  items: { productId: string; priceDollars: number | null; quantity: number | null }[];
}

/** Raw record kinds (raw store): usage by span and project; projects (names); invoices. */
export const RAILWAY_KINDS = { usage: "railway.usage", project: "railway.project", invoice: "railway.invoice" } as const;

interface UsageRow {
  measurement?: string;
  value?: number | null;
  tags?: { projectId?: string | null; serviceId?: string | null; environmentId?: string | null } | null;
}

const USAGE_Q = `query($w: String, $p: String, $s: DateTime!, $e: DateTime!, $m: [MetricMeasurement!]!, $g: [MetricTag!]) {
  usage(workspaceId: $w, projectId: $p, startDate: $s, endDate: $e, measurements: $m, groupBy: $g, includeDeleted: true) { measurement value tags { projectId serviceId environmentId } }
}`;
const PROJECTS_Q = `query($w: String!, $a: String) {
  projects(workspaceId: $w, first: 100, after: $a) { pageInfo { hasNextPage endCursor } edges { node { id name services { edges { node { id name } } } environments { edges { node { id name } } } } } }
}`;
const INVOICES_Q = `query($w: String!) {
  workspace(workspaceId: $w) { customer { invoices { invoiceId periodStart periodEnd total status spendCommitmentPrepayment items { productId priceDollars quantity } } } }
}`;

const monthEnd = (day: string) => {
  const [y, m] = day.split("-").map(Number);
  return isoDay(new Date(Date.UTC(y, m, 0)));
};

/** The spans of a window: whole UTC days for the last `dailyDays` days, a calendar month (clipped to the window) before. */
export function railwaySpans(from: string, to: string, today: string, dailyDays: number): { from: string; to: string }[] {
  const dailyFrom = addDays(today, -dailyDays) > from ? addDays(today, -dailyDays) : from;
  const spans: { from: string; to: string }[] = [];
  for (let d = from; d < dailyFrom && d <= to; ) {
    const end = [monthEnd(d), addDays(dailyFrom, -1), to].sort()[0];
    spans.push({ from: d, to: end });
    d = addDays(end, 1);
  }
  for (let d = dailyFrom; d <= to; d = addDays(d, 1)) spans.push({ from: d, to: d });
  return spans;
}

function railwayClient(ctx: CollectContext<RailwayOptions>): VendorClient {
  return vendorClient({ source: SOURCE, base: "https://backboard.railway.com", headers: bearer(ctx.secrets.token_env), fetchImpl: ctx.fetchImpl, log: ctx.log });
}

async function usageRows(client: VendorClient, vars: Record<string, unknown>): Promise<UsageRow[]> {
  const data = await graphql<{ usage?: UsageRow[] }>(client, PATH, "usage", USAGE_Q, vars);
  if (!Array.isArray(data.usage)) throw unexpectedShape(SOURCE, `${PATH} usage`);
  return data.usage;
}

async function readProjects(client: VendorClient, workspace: string): Promise<RailwayProject[]> {
  type Edge = { node: { id: string; name: string; services?: { edges: { node: { id: string; name: string } }[] }; environments?: { edges: { node: { id: string; name: string } }[] } } };
  const nodes = await client.pages<Edge, string>("projects", async (after) => {
    const data = await graphql<{ projects?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string }; edges?: Edge[] } }>(client, PATH, "projects", PROJECTS_Q, { w: workspace, a: after });
    if (!Array.isArray(data.projects?.edges)) throw unexpectedShape(SOURCE, `${PATH} projects`);
    return { items: data.projects.edges, next: data.projects.pageInfo?.hasNextPage ? (data.projects.pageInfo.endCursor ?? null) : null };
  });
  return nodes.map(({ node: n }) => ({
    id: n.id,
    name: n.name,
    services: (n.services?.edges ?? []).map((e) => ({ id: e.node.id, name: e.node.name })),
    environments: (n.environments?.edges ?? []).map((e) => ({ id: e.node.id, name: e.node.name })),
  }));
}

async function readInvoices(client: VendorClient, workspace: string): Promise<RailwayInvoice[]> {
  const data = await graphql<{ workspace?: { customer?: { invoices?: RailwayInvoice[] } } }>(client, PATH, "invoices", INVOICES_Q, { w: workspace });
  const list = data.workspace?.customer?.invoices;
  if (!Array.isArray(list)) throw unexpectedShape(SOURCE, `${PATH} invoices`);
  return list.filter((i) => typeof i.invoiceId === "string");
}

/**
 * The vendor read: project names and invoices, then per span the projects that used anything and each one's usage per
 * service and environment. Only read queries are sent (the token can also write: Railway has no read-only token).
 */
export async function fetchRailway(ctx: CollectContext<RailwayOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const client = railwayClient(ctx);
  const w = ctx.options.workspace_id;
  const projects = await readProjects(client, w);
  const invoices = await readInvoices(client, w);
  ctx.log({ event: "railway_meta_read", projects: projects.length, invoices: invoices.length, ms: Date.now() - started });
  const measurements = Object.keys(MEASUREMENTS);
  const known = new Set(projects.map((p) => p.id));
  return readSpans<RailwayUsage>(ctx, {
    source: SOURCE,
    kind: RAILWAY_KINDS.usage,
    spans: railwaySpans(ctx.window.from, ctx.window.to, isoDay(ctx.now), ctx.options.daily_days),
    read: async (span) => {
      const s = `${span.from}T00:00:00.000Z`;
      const e = `${addDays(span.to, 1)}T00:00:00.000Z`;
      const byProject = await usageRows(client, { w, s, e, m: measurements, g: ["PROJECT_ID"] });
      const active = [...new Set(byProject.filter((r) => (r.value ?? 0) > 0 && r.tags?.projectId).map((r) => r.tags!.projectId!))].sort();
      const rows: RailwayUsage[] = [];
      const row = (p: string, r: UsageRow): RailwayUsage => ({ day: r.measurement ? span.from : "", to: span.to, project_id: p, service_id: r.tags?.serviceId ?? null, environment_id: r.tags?.environmentId ?? null, measurement: r.measurement ?? "", value: r.value ?? null });
      // A deleted project can no longer be queried by id ("Project not found"): its project-level rows are kept as they are.
      const deleted = active.filter((p) => !known.has(p));
      for (const r of byProject) if (r.tags?.projectId && deleted.includes(r.tags.projectId)) rows.push(row(r.tags.projectId, r));
      for (const p of active.filter((x) => known.has(x))) for (const r of await usageRows(client, { p, s, e, m: measurements, g: ["SERVICE_ID", "ENVIRONMENT_ID"] })) rows.push(row(p, r));
      return { rows, log: { days: span.from === span.to ? 1 : "month", projects: active.length, deleted_projects: deleted.length } };
    },
    dayOf: (u) => u.day,
    records: (rows) => bucketRecords(RAILWAY_KINDS.usage, rows, (u) => u.day, (u) => `${u.day}|${u.to}|${u.project_id}`),
    meta: [...entityRecords(RAILWAY_KINDS.project, projects, (p) => p.id), ...entityRecords(RAILWAY_KINDS.invoice, invoices, (i) => i.invoiceId)],
    started,
  });
}

const FLAT_MIN = 1;
/** An invoice line that is not metered usage: a whole-dollar flat price (the plan, the committed-spend top-up). */
const isFlat = (i: RailwayInvoice["items"][number]) => (i.priceDollars ?? 0) >= FLAT_MIN && (i.quantity ?? 0) >= 1;

/** Priced usage and the invoices' flat lines, for days in [from, to]. */
export function railwayFacts(usage: RailwayUsage[], projects: RailwayProject[], invoices: RailwayInvoice[], o: Pick<RailwayOptions, "service" | "prices" | "invoice_items">, from: string, to: string): { facts: FactInput[]; unreadable: number; unpriced: string[] } {
  const money = new AmountCounter();
  const merged = new FactMerger();
  const unpriced = new Set<string>();
  const projectName = new Map(projects.map((p) => [p.id, p.name]));
  const serviceName = new Map(projects.flatMap((p) => p.services.map((s) => [s.id, s.name] as const)));
  const envName = new Map(projects.flatMap((p) => p.environments.map((e) => [e.id, e.name] as const)));
  let unreadable = 0;
  for (const u of usage) {
    if (!isDay(u.day)) {
      unreadable++;
      continue;
    }
    if (u.day < from || u.day > to) continue;
    const def = MEASUREMENTS[u.measurement];
    if (!def) {
      unpriced.add(u.measurement);
      continue;
    }
    const q = money.read(u.value);
    if (q == null || q === 0) continue;
    const price = o.prices[u.measurement] ?? def.price;
    const path: ContributorRef[] = [
      { kind: "project", id: u.project_id, name: projectName.get(u.project_id) ?? `${u.project_id.slice(0, 8)} (deleted)` },
      { kind: "other", id: u.service_id ?? "no-service", name: u.service_id ? (serviceName.get(u.service_id) ?? `${u.service_id.slice(0, 8)} (deleted)`) : "(no service)" },
      { kind: "other", id: u.environment_id ?? "no-environment", name: u.environment_id ? (envName.get(u.environment_id) ?? `${u.environment_id.slice(0, 8)} (deleted)`) : "(no environment)" },
      { kind: "sku", id: u.measurement, name: def.name },
    ];
    merged.add(pathKey(u.day, path), fact({ service: o.service, date: u.day, path, net: q * price, quantity: q, unit: def.unit }));
  }
  for (const inv of invoices) {
    if (inv.spendCommitmentPrepayment) continue; // a prepayment pays a later invoice: a payment, not spend
    const day = inv.periodEnd?.slice(0, 10) ?? "";
    if (!isDay(day)) {
      unreadable++;
      continue;
    }
    if (day < from || day > to) continue;
    for (const item of inv.items.filter(isFlat)) {
      const net = (item.priceDollars ?? 0) * (item.quantity ?? 0);
      const name = o.invoice_items[item.productId] ?? item.productId;
      const path: ContributorRef[] = [
        { kind: "project", id: WORKSPACE.id, name: WORKSPACE.name },
        { kind: "sku", id: item.productId, name },
      ];
      merged.add(pathKey(day, path), fact({ service: o.service, date: day, path, net, basis: "invoice" }));
    }
  }
  return { facts: merged.facts().filter((f) => Math.abs(f.net) > 1e-9), unreadable: unreadable + money.invalid, unpriced: [...unpriced].sort() };
}

/**
 * Each closed invoice's metered lines against the priced usage of its period: the pricing check, logged. Only for a
 * period every day of which was read day by day (a month read whole is booked on its 1st, so it cannot be split).
 */
export function invoiceChecks(usage: RailwayUsage[], invoices: RailwayInvoice[], prices: Record<string, number>): { period: string; invoice_usage: number; priced: number }[] {
  const daily = usage.filter((u) => u.day === u.to);
  const days = new Set(daily.map((u) => u.day));
  return invoices
    .filter((i) => !i.spendCommitmentPrepayment && isDay(i.periodStart?.slice(0, 10)) && isDay(i.periodEnd?.slice(0, 10)) && i.periodStart !== i.periodEnd)
    .filter((i) => {
      for (let d = i.periodStart.slice(0, 10); d < i.periodEnd.slice(0, 10); d = addDays(d, 1)) if (!days.has(d)) return false;
      return true;
    })
    .map((i) => {
      const s = i.periodStart.slice(0, 10);
      const e = i.periodEnd.slice(0, 10);
      const invoiceUsage = i.items.filter((x) => !isFlat(x)).reduce((t, x) => t + (x.priceDollars ?? 0) * (x.quantity ?? 0), 0);
      const priced = daily.filter((u) => u.day >= s && u.day < e && MEASUREMENTS[u.measurement]).reduce((t, u) => t + (u.value ?? 0) * (prices[u.measurement] ?? MEASUREMENTS[u.measurement].price), 0);
      return { period: `${s}..${e}`, invoice_usage: Math.round(invoiceUsage * 100) / 100, priced: Math.round(priced * 100) / 100 };
    });
}

/** Stored usage, projects and invoices -> facts. No vendor call. */
export function deriveRailway(records: RawRecord[], ctx: DeriveContext<RailwayOptions>): CollectOutput {
  const out = emptyOutput();
  const usage = bucketRows<RailwayUsage>(records, RAILWAY_KINDS.usage);
  const projects = payloads<RailwayProject>(records, RAILWAY_KINDS.project);
  const invoices = payloads<RailwayInvoice>(records, RAILWAY_KINDS.invoice);
  const r = railwayFacts(usage, projects, invoices, ctx.options, ctx.window.from, ctx.window.to);
  out.facts = r.facts;
  out.unreadable = r.unreadable;
  if (r.unpriced.length) ctx.log({ event: "railway_unpriced", measurements: r.unpriced });
  for (const c of invoiceChecks(usage, invoices, ctx.options.prices)) ctx.log({ event: "railway_invoice_check", ...c });
  const total = r.facts.reduce((t, f) => t + f.net, 0);
  ctx.log({ event: "railway_derived", from: ctx.window.from, to: ctx.window.to, usage_rows: usage.length, facts: r.facts.length, projects: new Set(r.facts.map((f) => f.path[0].id)).size, net: Math.round(total * 100) / 100, unreadable: r.unreadable });
  return out;
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectRailway = viaRaw(fetchRailway, deriveRailway);

const optionsSchema = object({
  service: string({ default: DEFAULT_SERVICE }),
  workspace_id: string({ pattern: /^[0-9a-f-]{36}$/, hint: "the Railway workspace id (a UUID)" }),
  prices: record(number({ min: 0 })),
  invoice_items: record(string()),
  daily_days: number({ default: 7, min: 1, max: 60 }),
  auth: object({ token_env: envName("RAILWAY_USAGE_TOKEN") }),
});

/** Railway: resource usage per project, service and environment, priced at the published rates (public GraphQL API). */
export const railway: Connector<RailwayOptions> = {
  describe: {
    type: "railway",
    vendor: "railway",
    name: "Railway",
    defaultCategory: "hosting",
    costType: "metered",
    kinds: ["project", "other", "sku"],
    credentials: [
      {
        option: "token_env",
        what: "Workspace token",
        scope: "workspace token for the one workspace (Railway has no read-only token; the connector only sends the read queries usage, projects and workspace invoices)",
        readOnly: false,
        required: true,
      },
    ],
    everyHours: 6,
    settleDays: 1,
    rereadDays: 2,
    // Usage is metered by the minute; a UTC day is final the day after.
    lookback: { days: 2 },
    onePerType: true,
  },
  options: optionsSchema as Connector<RailwayOptions>["options"],
  serviceRefs: (o) => (o.service !== DEFAULT_SERVICE ? [{ path: "service", id: o.service }] : []),
  fetch: fetchRailway,
  derive: deriveRailway,
  collect: collectRailway,
};
