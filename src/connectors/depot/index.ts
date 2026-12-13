import { envName, number, object, optional, string } from "../../config/schema.ts";
import { listField } from "../../http.ts";
import { addDays, daysInMonth } from "../../time.ts";
import { bearer, fieldCursor, vendorClient, type VendorClient } from "../client.ts";
import { fact, FactMerger } from "../facts.ts";
import { parseAmount } from "../money.ts";
import { append, bucketRecords, entityRecords, groupBy, payloads, viaRaw } from "../raw.ts";
import { emptyOutput, type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";

const API = "https://api.depot.dev/depot.core.v1.UsageAnalyticsService";
const SOURCE = "depot";
const DEFAULT_SERVICE = "depot";

/**
 * Depot's usage API returns usage, never dollars (depot.dev/docs/api/usage-analysis), so the bill is rebuilt from
 * the published prices (depot.dev/pricing): the plan fee, GitHub Actions runner minutes, container build minutes and
 * cache storage, less what the plan includes. November 2026 rebuilt this way is within 0.5% of the card charge.
 */
export interface DepotOptions {
  service: string;
  /**
   * GitHub Actions: one price per billable minute. Billable seconds are 2-vCPU-equivalent seconds (they include each
   * runner size's multiplier), and the per-job breakdown has no runner label, so per-runner prices cannot apply.
   */
  price_per_minute: { default: number };
  /** Container builds, per billable build minute (default 16-vCPU builder). */
  build_per_minute: number;
  /** Cache storage (layer cache and remote build cache), per GB-month, charged daily on the day's snapshot. */
  storage_per_gb_month: number;
  /** The plan: its monthly fee (on the 1st) and the usage it includes (a credit as it is used up, month by month). */
  plan: { name: string; monthly: number; included: { github_actions_minutes: number; build_minutes: number; storage_gb: number } } | null;
  auth: { token_env: string };
}

const optionsSchema = object({
  service: string({ default: DEFAULT_SERVICE }),
  price_per_minute: object({ default: number({ min: 0 }) }),
  build_per_minute: number({ min: 0, default: 0.04 }),
  storage_per_gb_month: number({ min: 0, default: 0.2 }),
  plan: optional(object({
    name: string(),
    monthly: number({ min: 0 }),
    included: object({ github_actions_minutes: number({ min: 0, default: 0 }), build_minutes: number({ min: 0, default: 0 }), storage_gb: number({ min: 0, default: 0 }) }),
  })),
  auth: object({ token_env: envName("DEPOT_TOKEN") }),
});

/** The service's line-item groups: what Depot bills for. */
export const GROUPS = {
  actions: { kind: "other", id: "github-actions", name: "GitHub Actions runners" },
  builds: { kind: "other", id: "container-builds", name: "Container builds" },
  storage: { kind: "other", id: "storage", name: "Cache storage" },
  plan: { kind: "other", id: "plan", name: "Plan" },
} as const satisfies Record<string, ContributorRef>;

/**
 * One row of ListGithubActionsUsageByJob, e.g. { repository: "org/repo", workflowName, workflowPath, jobName,
 * jobCount: "717", billableSeconds: 2277544, ... }. Connect JSON leaves out zero values: no `billableSeconds` is none.
 */
export interface JobRow {
  repository?: string;
  workflowName?: string;
  workflowPath?: string;
  jobName?: string;
  jobCount?: string | number;
  billableSeconds?: string | number;
}

/** One row of ListContainerBuildUsageByProject: { projectId, projectName, buildCount, billableSeconds, ... }. */
export interface ProjectRow {
  projectId?: string;
  projectName?: string;
  billableSeconds?: string | number;
}

/** One day of GetOrganizationUsageSeries (only what the bill needs). */
export interface SeriesDay {
  date?: string;
  githubActions?: { billableSeconds?: string | number };
  containerBuilds?: { billableSeconds?: string | number };
  storage?: { layerCacheGb?: string | number; remoteBuildCacheGb?: string | number };
}

/** Seconds from a Connect JSON field: absent is zero; present but not a number is null (unreadable). */
const seconds = (v: unknown): number | null => (v == null ? 0 : parseAmount(v));

const usage = (o: DepotOptions, date: string, path: ContributorRef[], cost: number, quantity: number | null, unit: string | null): FactInput => fact({ service: o.service, date, path, net: cost, quantity, unit });

/**
 * Job rows for one day -> facts at GitHub Actions > repo > workflow > job, priced per billable minute. A row whose
 * billable seconds are present but not a number is counted in `unreadable` (never stored as $0).
 */
export function toDepotFacts(date: string, rows: JobRow[], o: DepotOptions): { facts: FactInput[]; unreadable: number } {
  const merged = new FactMerger();
  let unreadable = 0;
  for (const r of rows) {
    const s = seconds(r.billableSeconds);
    if (s == null) {
      unreadable++;
      continue;
    }
    if (s <= 0) continue;
    const repo = r.repository || "(no repository)";
    const workflow = r.workflowPath || r.workflowName || "(no workflow)";
    const job = r.jobName || "(no job name)";
    const minutes = s / 60;
    const cost = minutes * o.price_per_minute.default;
    // The same job name can appear twice in one workflow (matrix legs reported apart): summed.
    merged.add(`${repo}|${workflow}|${job}`, usage(o, date, [
      GROUPS.actions,
      { kind: "repo", id: repo, name: repo },
      { kind: "other", id: workflow, name: r.workflowName && r.workflowPath ? `${r.workflowName} (${r.workflowPath})` : workflow },
      { kind: "other", id: job, name: job },
    ], cost, minutes, "Minutes"));
  }
  return { facts: merged.facts(), unreadable };
}

/** Container build rows for one day -> facts at Container builds > project. */
export function toBuildFacts(date: string, rows: ProjectRow[], o: DepotOptions): { facts: FactInput[]; unreadable: number } {
  const facts: FactInput[] = [];
  let unreadable = 0;
  for (const r of rows) {
    const s = seconds(r.billableSeconds);
    if (s == null) {
      unreadable++;
      continue;
    }
    if (s <= 0) continue;
    const id = r.projectId || r.projectName || "(no project)";
    facts.push(usage(o, date, [GROUPS.builds, { kind: "project", id, name: r.projectName || id }], (s / 60) * o.build_per_minute, s / 60, "Minutes"));
  }
  return { facts, unreadable };
}

/**
 * The month's series -> per day: cache storage (the day's snapshot at the GB-month price over the month's days), the
 * plan fee on the 1st, and the plan's included usage as credits, used up in date order. Only days in [from, to] are kept,
 * but the series must start on the 1st so earlier days use up the allowance first.
 */
export function toPlanFacts(days: SeriesDay[], o: DepotOptions, from: string, to: string): { facts: FactInput[]; unreadable: number } {
  const facts: FactInput[] = [];
  let unreadable = 0;
  const used = { actions: 0, builds: 0 };
  const credit = (date: string, group: ContributorRef, amount: number, quantity: number, unit: string) =>
    facts.push(fact({ service: o.service, date, kind: "credit", path: [group], net: -amount, quantity, unit }));
  for (const d of [...days].sort((a, b) => String(a.date).localeCompare(String(b.date)))) {
    const date = d.date?.slice(0, 10);
    const ga = seconds(d.githubActions?.billableSeconds);
    const cb = seconds(d.containerBuilds?.billableSeconds);
    const layer = seconds(d.storage?.layerCacheGb);
    const remote = seconds(d.storage?.remoteBuildCacheGb);
    if (!date || ga == null || cb == null || layer == null || remote == null) {
      unreadable++;
      continue;
    }
    const inWindow = date >= from && date <= to;
    const perDay = o.storage_per_gb_month / daysInMonth(date);
    const gb = layer + remote;
    const inc = o.plan?.included;
    // Allowances are used up in date order through the month, whether or not the day is in the window.
    const take = (kind: "actions" | "builds", minutes: number, limit: number) => {
      const before = Math.min(used[kind], limit);
      used[kind] += minutes;
      return Math.min(used[kind], limit) - before;
    };
    const freeActions = take("actions", ga / 60, inc?.github_actions_minutes ?? 0);
    const freeBuilds = take("builds", cb / 60, inc?.build_minutes ?? 0);
    if (!inWindow) continue;
    if (gb > 0) facts.push(usage(o, date, [GROUPS.storage], gb * perDay, gb, "GB (daily snapshot)"));
    if (o.plan && date.endsWith("-01") && o.plan.monthly > 0) facts.push(usage(o, date, [GROUPS.plan, { kind: "sku", id: o.plan.name, name: o.plan.name }], o.plan.monthly, 1, "Month"));
    if (freeActions > 0) credit(date, GROUPS.actions, freeActions * o.price_per_minute.default, freeActions, "Minutes included in plan");
    if (freeBuilds > 0) credit(date, GROUPS.builds, freeBuilds * o.build_per_minute, freeBuilds, "Minutes included in plan");
    const freeGb = Math.min(gb, inc?.storage_gb ?? 0);
    if (freeGb > 0) credit(date, GROUPS.storage, freeGb * perDay, freeGb, "GB included in plan");
  }
  return { facts, unreadable };
}

type Ctx = CollectContext<DepotOptions>;

/** The Connect RPC client: the org token on every call. */
const depotClient = (ctx: Ctx): VendorClient =>
  vendorClient({ source: SOURCE, base: API, headers: { ...bearer(ctx.secrets.token_env), "Content-Type": "application/json", "Connect-Protocol-Version": "1" }, fetchImpl: ctx.fetchImpl, log: ctx.log });

/** Every row of one paged list method for one UTC day. Connect JSON leaves out an empty list: `{}` is a day with none. */
function listDay<T>(client: VendorClient, method: string, field: string, day: string): Promise<T[]> {
  return client.pages<T, string>(`${method} ${day}`, async (pageToken) => {
    const body = JSON.stringify({ timeRange: { startAt: `${day}T00:00:00Z`, endAt: `${addDays(day, 1)}T00:00:00Z` }, pageSize: 500, ...(pageToken ? { pageToken } : {}) });
    const res = await client.post(`/${method}`, body);
    const items = listField<T>(res, field, SOURCE, method, ["nextPageToken"]);
    return { items, next: fieldCursor(res, "nextPageToken") };
  });
}

/** The daily series from the 1st of `day`'s month through `to` (or the month's end). */
async function monthSeries(client: VendorClient, day: string, to: string): Promise<SeriesDay[]> {
  const first = `${day.slice(0, 7)}-01`;
  const last = addDays(first, daysInMonth(first) - 1);
  const end = addDays(to < last ? to : last, 1);
  const body = JSON.stringify({ timeRange: { startAt: `${first}T00:00:00Z`, endAt: `${end}T00:00:00Z` } });
  const res = await client.post("/GetOrganizationUsageSeries", body);
  return listField<SeriesDay>(res, "days", SOURCE, "GetOrganizationUsageSeries", ["periodStart", "periodEnd", "totals", "coverage"]);
}

/** Raw record kinds (raw store): each day's job rows and build rows, and the usage series by day. */
export const DEPOT_KINDS = { jobs: "depot.jobs", builds: "depot.builds", series: "depot.series" } as const;

/**
 * The vendor read: one read per UTC day for jobs and builds (daily grain), and one series per month from its 1st (storage,
 * and the usage that uses up the plan's allowances).
 */
async function fetchDepot(ctx: Ctx): Promise<FetchOutput> {
  const started = Date.now();
  const client = depotClient(ctx);
  const records: RawRecord[] = [];
  let jobRows = 0;
  let buildRows = 0;
  let unreadable = 0;
  for (let day = ctx.window.from; day <= ctx.window.to; day = addDays(day, 1)) {
    const jobs = await listDay<JobRow>(client, "ListGithubActionsUsageByJob", "jobs", day);
    const builds = await listDay<ProjectRow>(client, "ListContainerBuildUsageByProject", "projects", day);
    records.push(...bucketRecords(DEPOT_KINDS.jobs, jobs, () => day, () => day), ...bucketRecords(DEPOT_KINDS.builds, builds, () => day, () => day));
    jobRows += jobs.length;
    buildRows += builds.length;
  }
  let seriesDays = 0;
  for (let m = `${ctx.window.from.slice(0, 7)}-01`; m <= ctx.window.to; m = addDays(m, daysInMonth(m))) {
    const days = await monthSeries(client, m, ctx.window.to);
    const dated = days.filter((d) => d.date?.slice(0, 10));
    unreadable += days.length - dated.length;
    records.push(...entityRecords(DEPOT_KINDS.series, dated, (d) => String(d.date).slice(0, 10), (d) => String(d.date).slice(0, 10)));
    seriesDays += days.length;
  }
  ctx.log({ event: "depot_read", from: ctx.window.from, to: ctx.window.to, job_rows: jobRows, build_rows: buildRows, series_days: seriesDays, records: records.length, unreadable, ms: Date.now() - started });
  return { records, complete: [DEPOT_KINDS.jobs, DEPOT_KINDS.builds, DEPOT_KINDS.series], unreadable };
}

/** Stored rows -> facts priced with the current prices and plan. Each month's series is used up from its 1st. No vendor call. */
function deriveDepot(records: RawRecord[], ctx: DeriveContext<DepotOptions>): CollectOutput {
  const out = emptyOutput();
  const o = ctx.options;
  const inWindow = (r: RawRecord) => r.day != null && r.day >= ctx.window.from && r.day <= ctx.window.to;
  for (const r of records.filter(inWindow)) {
    const rows = (r.payload as { rows?: unknown[] }).rows ?? [];
    const x = r.kind === DEPOT_KINDS.jobs ? toDepotFacts(r.day!, rows as JobRow[], o) : r.kind === DEPOT_KINDS.builds ? toBuildFacts(r.day!, rows as ProjectRow[], o) : null;
    if (!x) continue;
    append(out.facts, x.facts);
    out.unreadable += x.unreadable;
  }
  const months = groupBy(payloads<SeriesDay>(records, DEPOT_KINDS.series), (d) => String(d.date).slice(0, 7));
  for (const days of months.values()) {
    const p = toPlanFacts(days, o, ctx.window.from, ctx.window.to);
    out.unreadable += p.unreadable;
    append(out.facts, p.facts);
  }
  const byGroup: Record<string, number> = {};
  for (const f of out.facts) byGroup[f.path[0].id] = Math.round(((byGroup[f.path[0].id] ?? 0) + f.net) * 100) / 100;
  const repos = new Set(out.facts.filter((f) => f.path[0].id === GROUPS.actions.id && f.path[1]).map((f) => f.path[1].id)).size;
  ctx.log({ event: "depot_derived", from: ctx.window.from, to: ctx.window.to, facts: out.facts.length, repos, net_by_group: byGroup, unreadable: out.unreadable });
  return out;
}

export const depot: Connector<DepotOptions> = {
  describe: {
    type: "depot",
    vendor: "depot",
    name: "Depot",
    defaultCategory: "ci",
    costType: "metered",
    kinds: ["repo", "project", "sku", "other"],
    credentials: [{ option: "token_env", what: "Organization API token", scope: "org token (Depot has no read-only scope)", readOnly: false, required: true }],
    everyHours: 1,
    settleDays: 2,
    rereadDays: 7,
    // Job and build usage settles in ~2 days. The usage series (the plan's allowances) is read from the month's 1st every time,
    // so the month is restated until it closes without re-reading each day's jobs.
    lookback: { days: 2 },
  },
  options: optionsSchema,
  serviceRefs: (o) => (o.service !== DEFAULT_SERVICE ? [{ path: "service", id: o.service }] : []),
  fetch: fetchDepot,
  derive: deriveDepot,
  collect: viaRaw(fetchDepot, deriveDepot),
};
