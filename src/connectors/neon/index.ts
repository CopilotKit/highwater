import { envName, number, object, record, string } from "../../config/schema.ts";
import { listField } from "../../http.ts";
import { addDays, addMonths, isoDay, monthEnd, monthStart, tieredSpans } from "../../time.ts";
import { overDays } from "../allocate.ts";
import { bearer, fieldCursor, vendorClient, type VendorClient } from "../client.ts";
import { derived, distinct, fact, FactRows, isDay, nonZeroNet, pathKey } from "../facts.ts";
import { readSpans } from "../read-loop.ts";
import { entityRecords, payloads, viaRaw } from "../raw.ts";
import { type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";
import { vendorHistory } from "../history.ts";

/**
 * Neon consumption per project, from the consumption API (neon.com/docs/guides/consumption-metrics), read only:
 *   GET https://console.neon.tech/api/v2/consumption_history/v2/projects?org_id&granularity&from&to&metrics&limit&cursor
 *       daily granularity serves the last 60 days, monthly the last 12 months (from the 1st of the month 11 months
 *       back); days are UTC. History starts when the org moved to a usage-based plan (here Feb 2, 2026).
 * The API reports quantities, not dollars: each metric is priced here at the plan's list price (the period's plan:
 * launch or scale), with each project's included public transfer (500 GB a month) taken off first. Line items:
 * project > metric (compute, root and child branch storage, instant restore, snapshots, network transfer, extra branches).
 * A month older than the daily range is its monthly total spread over its days by time; the month the daily range
 * starts in gets its days, and the rest of its monthly total spread over the days before the range.
 */
const SOURCE = "neon";
const DEFAULT_SERVICE = "neon";
const PATH = "/api/v2/consumption_history/v2/projects";
const PAGE = 100;
const PROJECTS_PATH = "/api/v2/projects";
const PROJECTS_PAGE = 400;
const maxDay = (a: string, b: string) => (a > b ? a : b);
/** Daily granularity reaches back 60 days (the 60th day back is refused). */
const DAILY_DAYS = 59;
/** Monthly granularity reaches back to the 1st of the month 11 months before this one. */
const MONTHLY_MONTHS = 11;

/** The metrics read, with what they measure and how a raw value becomes the priced unit. */
export const METRICS: Record<string, { name: string; unit: string; per: number }> = {
  compute_unit_seconds: { name: "Compute", unit: "CU-hour", per: 3600 },
  root_branch_bytes_month: { name: "Storage (root branches)", unit: "GB-month", per: 1e9 },
  child_branch_bytes_month: { name: "Storage (child branches)", unit: "GB-month", per: 1e9 },
  instant_restore_bytes_month: { name: "Instant restore", unit: "GB-month", per: 1e9 },
  snapshot_storage_bytes_month: { name: "Snapshots", unit: "GB-month", per: 1e9 },
  public_network_transfer_bytes: { name: "Public network transfer", unit: "GB", per: 1e9 },
  private_network_transfer_bytes: { name: "Private network transfer", unit: "GB", per: 1e9 },
  extra_branches_month: { name: "Extra branches", unit: "branch-hour", per: 1 },
};

/** List prices per priced unit (neon.com/docs/introduction/plans, Dec 2026). An extra branch is $1.50 a month, by the hour. */
export const DEFAULT_PRICES: Record<string, Record<string, number>> = {
  launch: {
    compute_unit_seconds: 0.106,
    root_branch_bytes_month: 0.35,
    child_branch_bytes_month: 0.35,
    instant_restore_bytes_month: 0.2,
    snapshot_storage_bytes_month: 0.09,
    public_network_transfer_bytes: 0.09,
    private_network_transfer_bytes: 0,
    extra_branches_month: 1.5 / 744,
  },
  scale: {
    compute_unit_seconds: 0.222,
    root_branch_bytes_month: 0.35,
    child_branch_bytes_month: 0.35,
    instant_restore_bytes_month: 0.2,
    snapshot_storage_bytes_month: 0.09,
    public_network_transfer_bytes: 0.09,
    private_network_transfer_bytes: 0.01,
    extra_branches_month: 1.5 / 744,
  },
};

/** Included per project per month, in the priced unit, before any charge. */
export const DEFAULT_INCLUDED: Record<string, number> = { public_network_transfer_bytes: 500 };

export interface NeonOptions {
  service: string;
  org_id: string;
  /** Per plan, per metric: price per priced unit. Merged over DEFAULT_PRICES. */
  prices: Record<string, Record<string, number>>;
  /** Per metric: priced units included per project per month. Merged over DEFAULT_INCLUDED. */
  included: Record<string, number>;
  auth: { api_key_env: string };
}

interface Metric {
  metric_name?: string;
  value?: number | string | null;
}
interface Consumption {
  timeframe_start?: string;
  timeframe_end?: string;
  metrics?: Metric[] | null;
}
interface Period {
  period_plan?: string | null;
  period_start?: string | null;
  period_end?: string | null;
  consumption?: Consumption[] | null;
}
interface ProjectBody {
  project_id?: string;
  periods?: Period[] | null;
}

/** One project's consumption in one timeframe (a day, or a month on its 1st), with the plan of the period it fell in. */
export interface NeonUsage {
  granularity: "daily" | "monthly";
  project_id: string;
  plan: string;
  /** The billing period it was reported in: a timeframe can show in two (a plan change, or a remainder in the next period). */
  period: string;
  /** The timeframe's first day (UTC); empty when the row had none (counted unreadable). */
  start: string;
  metrics: Metric[];
}

/** A project's name, from GET /api/v2/projects (names only; ids are the line items' keys). */
export interface NeonProject {
  id: string;
  name: string;
}

/** Raw record kinds (raw store): usage by granularity, day and project; project names by id. */
export const NEON_KINDS = { usage: "neon.usage", project: "neon.project" } as const;

const usageDay = (u: NeonUsage) => u.start;

/** Every project's usage rows of one response, flattened, with the period's plan on each. */
function flatten(granularity: NeonUsage["granularity"], projects: ProjectBody[]): NeonUsage[] {
  return projects.flatMap((p) =>
    (p.periods ?? []).flatMap((per) =>
      (per.consumption ?? []).map((c) => {
        const day = c.timeframe_start?.slice(0, 10) ?? "";
        return { granularity, project_id: p.project_id ?? "", plan: per.period_plan ?? "", period: per.period_start ?? "", start: p.project_id && isDay(day) ? day : "", metrics: c.metrics ?? [] };
      }),
    ),
  );
}

function neonClient(ctx: CollectContext<NeonOptions>): VendorClient {
  return vendorClient({ source: SOURCE, base: "https://console.neon.tech", headers: { ...bearer(ctx.secrets.api_key_env), Accept: "application/json" }, fetchImpl: ctx.fetchImpl, log: ctx.log });
}

/** One granularity's usage for [from, toExclusive), every page. */
async function readUsage(client: VendorClient, ctx: CollectContext<NeonOptions>, granularity: NeonUsage["granularity"], from: string, toExclusive: string): Promise<NeonUsage[]> {
  const projects = await client.pages<ProjectBody, string>(PATH, async (cursor) => {
    const q = new URLSearchParams({ org_id: ctx.options.org_id, granularity, from: `${from}T00:00:00Z`, to: `${toExclusive}T00:00:00Z`, metrics: Object.keys(METRICS).join(","), limit: String(PAGE) });
    if (cursor) q.set("cursor", cursor);
    const body = await client.get(`${PATH}?${q}`, { path: PATH });
    const items = listField<ProjectBody>(body, "projects", SOURCE, PATH, ["pagination"]);
    const next = fieldCursor((body as { pagination?: unknown }).pagination, "cursor");
    return { items, next: items.length === PAGE ? next : null };
  });
  return flatten(granularity, projects);
}

async function readProjects(client: VendorClient, ctx: CollectContext<NeonOptions>): Promise<NeonProject[]> {
  const list = await client.pages<{ id?: string; name?: string }, string>(PROJECTS_PATH, async (cursor) => {
    const q = new URLSearchParams({ org_id: ctx.options.org_id, limit: String(PROJECTS_PAGE) });
    if (cursor) q.set("cursor", cursor);
    const body = await client.get(`${PROJECTS_PATH}?${q}`, { path: PROJECTS_PATH });
    const items = listField<{ id?: string; name?: string }>(body, "projects", SOURCE, PROJECTS_PATH, ["pagination", "applications", "unavailable_project_ids"]);
    const next = fieldCursor((body as { pagination?: unknown }).pagination, "cursor");
    return { items, next: items.length === PROJECTS_PAGE ? next : null };
  });
  return list.filter((p): p is NeonProject => typeof p.id === "string" && typeof p.name === "string").map((p) => ({ id: p.id, name: p.name }));
}

/**
 * The vendor read: project names, then usage in at most two spans. Days in the daily range (the last 60) come day by day;
 * the months before it (back to the monthly floor) as monthly totals, through the month the daily range starts in when the
 * window reaches before its first day (derive books that month's days before the range on its 1st).
 */
export async function fetchNeon(ctx: CollectContext<NeonOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const { from, to } = ctx.window;
  const today = isoDay(ctx.now);
  const dailyFrom = maxDay(from, addDays(today, -DAILY_DAYS));
  const monthlyFloor = addMonths(today, -MONTHLY_MONTHS);
  const client = neonClient(ctx);
  const projects = await readProjects(client, ctx);
  ctx.log({ event: "neon_projects_read", projects: projects.length, ms: Date.now() - started });
  const tiers = tieredSpans(from, to, dailyFrom);
  const spans: { from: string; to: string; granularity: NeonUsage["granularity"] }[] = [];
  if (tiers.months.length) {
    // Monthly totals are whole months: through the end of the month the daily range starts in.
    const mFrom = maxDay(monthStart(from), monthlyFloor);
    const mTo = monthEnd(dailyFrom > to ? to : dailyFrom);
    if (monthStart(from) < monthlyFloor) ctx.log({ event: "neon_history_clipped", from, monthly_floor: monthlyFloor });
    if (mFrom <= mTo) spans.push({ from: mFrom, to: mTo, granularity: "monthly" });
  }
  if (tiers.days.length) spans.push({ from: tiers.days[0], to, granularity: "daily" });
  return readSpans<NeonUsage, (typeof spans)[number]>(ctx, {
    source: SOURCE,
    kind: NEON_KINDS.usage,
    spans,
    read: async (span) => {
      const rows = await readUsage(client, ctx, span.granularity, span.from, addDays(span.to, 1));
      return { rows, log: { granularity: span.granularity } };
    },
    dayOf: usageDay,
    clip: true,
    // A timeframe can show in two billing periods (a plan change, a remainder): the period is part of the key.
    records: (rows) => entityRecords(NEON_KINDS.usage, rows, (u) => `${u.start}|${u.granularity}|${u.project_id}|${u.period}`, usageDay),
    meta: entityRecords(NEON_KINDS.project, projects, (p) => p.id),
    started,
  });
}

/** Priced quantities: one fact per day per project and metric (a monthly total spread over its days). */
export function neonFacts(daily: NeonUsage[], monthly: NeonUsage[], names: Map<string, string>, o: Pick<NeonOptions, "service" | "prices" | "included">, from: string, to: string): { facts: FactInput[]; unreadable: number; unpriced: string[] } {
  const b = new FactRows(null);
  const unpriced = new Set<string>();
  const priceOf = (plan: string, metric: string): number | null => {
    const p = o.prices[plan]?.[metric] ?? DEFAULT_PRICES[plan]?.[metric];
    if (p == null) unpriced.add(`${plan || "(no plan)"}:${metric}`);
    return p ?? null;
  };
  const included = { ...DEFAULT_INCLUDED, ...o.included };
  // Quantities per project, month and metric, summed over the days (to take each month's included amount off once).
  const qty = (u: NeonUsage): Map<string, number> => {
    const m = new Map<string, number>();
    for (const x of u.metrics) {
      const def = x.metric_name ? METRICS[x.metric_name] : undefined;
      if (!def) continue;
      const v = b.money.read(x.value);
      if (v != null) m.set(x.metric_name!, (m.get(x.metric_name!) ?? 0) + v / def.per);
    }
    return m;
  };
  const dailyByMonth = new Map<string, Map<string, number>>();
  // The first day each month's daily rows start on (per project and plan): its monthly total's rest is the days before.
  const dailyFirst = new Map<string, string>();
  for (const u of daily) {
    const k = `${monthStart(usageDay(u))}|${u.project_id}|${u.plan}`;
    const acc = dailyByMonth.get(k) ?? new Map<string, number>();
    for (const [metric, q] of qty(u)) acc.set(metric, (acc.get(metric) ?? 0) + q);
    dailyByMonth.set(k, acc);
    if (!dailyFirst.has(k) || usageDay(u) < dailyFirst.get(k)!) dailyFirst.set(k, usageDay(u));
  }
  const used = new Map<string, number>();
  /** `q` used on `day`, or (with `until`) over the days [day, until): its dollars spread over them by time. */
  const push = (day: string, project: string, plan: string, metric: string, q: number, until?: string) => {
    if (Math.abs(q) < 1e-12) return;
    const key = `${monthStart(day)}|${project}|${metric}`;
    const free = included[metric] ?? 0;
    const before = used.get(key) ?? 0;
    used.set(key, before + q);
    const billable = Math.max(0, before + q - free) - Math.max(0, before - free);
    const price = priceOf(plan, metric);
    if (price == null) return;
    const usd = billable * price;
    const def = METRICS[metric];
    const path: ContributorRef[] = [
      { kind: "project", id: project, name: names.get(project) ?? project },
      { kind: "sku", id: metric, name: def.name },
    ];
    const parts = until && until > addDays(day, 1) ? overDays(usd, `${day}T00:00:00.000Z`, `${until}T00:00:00.000Z`) : [{ day, amount: usd, share: 1 }];
    for (const x of parts) {
      if (x.day < from || x.day > to) continue;
      b.add(pathKey(x.day, path), fact({ service: o.service, date: x.day, path, net: x.amount, quantity: q * x.share, unit: def.unit }));
    }
  };
  // A month's total per project and plan (summed over the periods that report it) first, less the days of that plan
  // the daily rows have, spread over the month's days before them (allocate.overDays: the API gives no day within the
  // month); then the days in order.
  const months = new Map<string, { day: string; project: string; plan: string; q: Map<string, number> }>();
  for (const u of monthly) {
    const k = `${usageDay(u)}|${u.project_id}|${u.plan}`;
    const m = months.get(k) ?? { day: usageDay(u), project: u.project_id, plan: u.plan, q: new Map<string, number>() };
    for (const [metric, q] of qty(u)) m.q.set(metric, (m.q.get(metric) ?? 0) + q);
    months.set(k, m);
  }
  for (const [k, m] of [...months].sort(([x], [y]) => x.localeCompare(y))) {
    const days = dailyByMonth.get(k);
    const until = dailyFirst.get(k) ?? addMonths(monthStart(m.day), 1);
    for (const [metric, q] of m.q) push(m.day, m.project, m.plan, metric, q - (days?.get(metric) ?? 0), until);
  }
  for (const u of [...daily].sort((a, b) => usageDay(a).localeCompare(usageDay(b)) || a.project_id.localeCompare(b.project_id))) {
    for (const [metric, q] of qty(u)) push(usageDay(u), u.project_id, u.plan, metric, q);
  }
  return { ...b.result(nonZeroNet), unpriced: [...unpriced].sort() };
}

/** Stored usage -> priced facts at project > metric. No vendor call. */
export function deriveNeon(records: RawRecord[], ctx: DeriveContext<NeonOptions>): CollectOutput {
  const names = new Map(payloads<NeonProject>(records, NEON_KINDS.project).map((p) => [p.id, p.name]));
  const usage = payloads<NeonUsage>(records, NEON_KINDS.usage);
  const daily = usage.filter((u) => u.granularity === "daily");
  const monthly = usage.filter((u) => u.granularity === "monthly");
  const r = neonFacts(daily, monthly, names, ctx.options, ctx.window.from, ctx.window.to);
  if (r.unpriced.length) ctx.log({ event: "neon_unpriced", metrics: r.unpriced });
  return derived(ctx, "neon_derived", r, { daily_rows: daily.length, monthly_rows: monthly.length, projects: distinct(r.facts, 0) });
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectNeon = viaRaw(fetchNeon, deriveNeon);

const optionsSchema = object({
  service: string({ default: DEFAULT_SERVICE }),
  org_id: string({ pattern: /^org-[a-z0-9-]+$/, hint: "the Neon organization id (org-...)" }),
  prices: record(record(number({ min: 0 }))),
  included: record(number({ min: 0 })),
  auth: object({ api_key_env: envName("NEON_API_KEY") }),
});

/** Neon: consumption per project and metric, priced at list (consumption API). */
export const neon: Connector<NeonOptions> = {
  describe: {
    type: "neon",
    vendor: "neon",
    name: "Neon",
    defaultCategory: "database",
    costType: "metered",
    // Consumption priced here at the plan's list prices: an estimate until Neon's invoice posts.
    dollars: "estimate",
    kinds: ["project", "sku"],
    credentials: [
      {
        option: "api_key_env",
        what: "Organization API key",
        scope: "org API key (Neon has no read-only key: org keys are admin-level; the connector only calls GET consumption and project reads)",
        readOnly: false,
        required: true,
      },
    ],
    everyHours: 6,
    settleDays: 1,
    rereadDays: 2,
    // Usage updates about every 15 minutes; a day is final the day after.
    lookback: { days: 2 },
    // A monthly total spread over its days (1): rebuild the stored history once, from the raw store.
    deriveVersion: 1,
    // https://api-docs.neon.tech/reference/getconsumptionhistoryperprojectv2 : monthly granularity reaches back to the
    // 1st of the month 11 months ago; the connector clips to it.
    history: vendorHistory(365),
    onePerType: true,
  },
  options: optionsSchema as Connector<NeonOptions>["options"],
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchNeon,
  derive: deriveNeon,
  collect: collectNeon,
};
