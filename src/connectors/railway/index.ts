import { envName, number, object, record, string } from "../../config/schema.ts";
import { safeError } from "../../errors.ts";
import { ApiError, unexpectedShape } from "../../http.ts";
import { addDays, addMonths, isoDay, monthStart, tieredSpans } from "../../time.ts";
import { overDays, split } from "../allocate.ts";
import { bearer, vendorClient, type VendorClient } from "../client.ts";
import { derived, distinct, fact, FactRows, isDay, nonZeroNet, pathKey } from "../facts.ts";
import { graphql } from "../graphql.ts";
import { readClock, readSpans, type Span } from "../read-loop.ts";
import { bucketRecords, bucketRows, entityRecords, payloads, viaRaw } from "../raw.ts";
import { type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord, type ReadGap } from "../types.ts";
import { historyCap } from "../history.ts";

/**
 * Railway resource usage per project, service and environment, from the public GraphQL API (read queries only):
 *   POST https://backboard.railway.com/graphql/v2   (docs.railway.com/reference/public-api)
 *     usage(workspaceId, groupBy: [PROJECT_ID])                       which projects used anything in a span
 *     usage(projectId, groupBy: [SERVICE_ID, ENVIRONMENT_ID])          one project's usage, per service and environment
 *       (the API refuses a workspace-wide query grouped finer than the project: "too broad")
 *     projects(workspaceId) { services, environments }                 names
 *     workspace(workspaceId) { customer { invoices { items }, currentUsage, billingPeriod } }
 *                                                                    invoices (every line, in dollars), and the open
 *                                                                    period's usage so far in dollars (Railway's own)
 * Usage is quantities (vCPU-minutes, GB-minutes, GB). The dollars are Railway's: a closed billing period's usage dollars
 * are its invoice's (the total less its flat lines), and the open period's are `currentUsage`. Usage only splits them
 * over projects, services, environments and resources, by each row's share of the period's usage weighted at the
 * published per-unit rates (MEASUREMENTS; a cross-measurement weight, never the dollars). Only usage outside both (no
 * invoice and no current figure for its day) is booked at those rates, as an estimate. A UTC day is one span for the last
 * `daily_days` days; older days (the first backfill) are read a calendar month per span and booked on the span's first
 * day. A day still open (it ended under RAILWAY_SETTLE_HOURS ago) is booked per project and service under "(all
 * environments)" until it settles and is read per environment. Line items: project > service > environment > resource.
 * Invoice lines that are not usage (the Pro plan, the
 * committed-spend top-up) are booked on the invoice period's last day under the workspace.
 */
const SOURCE = "railway";
/**
 * Project usage queries in flight at once, for one day. Railway refuses more than 16 usage queries at once per client
 * ("Too many usage queries are running at once"), and a query that failed seems to keep counting for a while: stay
 * well under.
 */
export const RAILWAY_USAGE_CONCURRENCY = 4;
/**
 * Project usage queries in flight at once, for a span of more than a day (a month, a billing period). Measured on
 * Railway: such queries (3 to 11 s each) were all answered one at a time, and refused as "16 concurrent" as soon as
 * two, three or four ran together; Railway seems to count one per part of the span.
 */
export const RAILWAY_LONG_SPAN_CONCURRENCY = 1;
const DEFAULT_SERVICE = "railway";
const PATH = "/graphql/v2";
const WORKSPACE = { id: "workspace", name: "Workspace (plan and commitment)" };

/**
 * The measurements read, what they are called, their unit, and the published price per unit (railway.com/pricing, Dec
 * 2026). The price weights one measurement against another when a period's dollars are split; it sets dollars only for
 * usage that no invoice or current-usage figure covers yet.
 */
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
  /** Per measurement: price per unit (the split weight). Merged over MEASUREMENTS' published prices. */
  prices: Record<string, number>;
  /** Invoice product ids -> names for the non-usage lines (plan, committed-spend top-up). Unknown ids show as the id. */
  invoice_items: Record<string, string>;
  /** Days read one UTC day per span (older days: a calendar month per span). */
  daily_days: number;
  /** Months read per run at most (a first backfill reads the rest on later runs). */
  backfill_months_per_run: number;
  auth: { token_env: string };
}

/** One usage value: a span (a day, or part of a month booked on its first day), a project, service, environment, measurement. */
export interface RailwayUsage {
  /** The span's first day (UTC). A span of more than a day is booked over its days by time (railwayFacts). */
  day: string;
  /** The span's last day (UTC). */
  to: string;
  project_id: string;
  service_id: string | null;
  environment_id: string | null;
  measurement: string;
  value: number | null;
  /**
   * "all": a day still open, read in one workspace query per project and service, every environment together (Railway
   * groups a workspace query by environment only per project). Replaced when the day settles and is read per project.
   */
  environments?: "all";
  /**
   * The instant the span's query started, when not the day's UTC midnight: a billing period's start (a period span, or
   * the part of a day after a period boundary). The row belongs to the period that holds this instant.
   */
  at?: string;
  /**
   * A part of a span read on its own (a span that failed was split: bisectProject): the span it belongs to. The row is
   * stored in that span's record, so a later whole read of the span replaces every part of it.
   */
  of?: { day: string; to: string; at?: string };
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

/** The open billing period and Railway's usage dollars in it so far (customer.currentUsage, billingPeriod). */
export interface RailwayCurrent {
  periodStart: string;
  periodEnd: string;
  currentUsage: number | null;
}

/** Raw record kinds (raw store): usage by span and project; projects (names); invoices; the open period's dollars. */
export const RAILWAY_KINDS = { usage: "railway.usage", project: "railway.project", invoice: "railway.invoice", current: "railway.current" } as const;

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
  workspace(workspaceId: $w) { customer { currentUsage billingPeriod { start end } invoices { invoiceId periodStart periodEnd total status spendCommitmentPrepayment items { productId priceDollars quantity } } } }
}`;

/** A span of a read: a calendar month or a recent UTC day; `open`: a day that has not settled yet. */
export interface RailwaySpan {
  from: string;
  to: string;
  month: boolean;
  open?: boolean;
  /** The query's start and end (exclusive) when not UTC midnight: a billing period's boundary. */
  s?: string;
  e?: string;
}

/**
 * Hours after a UTC day ends before it is read per environment and marked read: until then its usage may still grow.
 * A settled day is read once (the connector's lookback starts the day after the last one read: `fromNext`).
 */
export const RAILWAY_SETTLE_HOURS = 6;

/** The last UTC day that has settled at `now`. */
export const lastSettledDay = (now: Date): string => addDays(isoDay(new Date(now.getTime() - RAILWAY_SETTLE_HOURS * 3_600_000)), -1);

/** The spans of a window: whole UTC days for the last `dailyDays` days, a calendar month (clipped to the window) before. */
export function railwaySpans(from: string, to: string, today: string, dailyDays: number): { from: string; to: string }[] {
  const t = tieredSpans(from, to, addDays(today, -dailyDays));
  return [...t.months, ...t.days.map((d) => ({ from: d, to: d }))];
}

/**
 * The spans a read asks for. Before the last `dailyDays` days, one span per billing period (`bounds`: the periods' start
 * and end times Railway reports), so a span's usage is billed by one invoice: it starts and ends at the period's exact
 * times, and its record is dated on the period's first day. Before the first known period, calendar months. Each span
 * starts at its period's (or month's) start even when the window starts later (after a gap, or a lookback), so a span
 * read again replaces its record (keyed by the span) instead of adding one that overlaps it. `from`: the first day read.
 */
export function railwaySpanPlan(from: string, to: string, today: string, dailyDays: number, bounds: string[] = []): { from: string; spans: RailwaySpan[] } {
  const cutoff = addDays(today, -dailyDays);
  const at = new Map<string, string>();
  for (const t of [...bounds].filter((x) => isDay(x?.slice(0, 10))).sort()) if (!at.has(t.slice(0, 10))) at.set(t.slice(0, 10), t);
  const firstBound = [...at.keys()].sort()[0];
  // The cut days: every month's 1st before the first period, then each period boundary.
  const cuts = (lo: string, hi: string): string[] => {
    const out: string[] = [];
    for (let m = monthStart(lo); m < hi && (!firstBound || m < firstBound); m = addMonths(m, 1)) out.push(m);
    for (const d of [...at.keys()].sort()) if (d < hi) out.push(d);
    return [...new Set(out)].sort();
  };
  // A window that ends inside a period (a retried day, a chunk's last day) reads on to that period's end, so its span is
  // the whole period and its record has the key every read of the period has: never a part a whole-period record doubles.
  const end = to < cutoff ? (cuts(from, cutoff).find((c) => c > to) ?? cutoff) : cutoff;
  const all = from < cutoff ? cuts(from, end) : [];
  const start = from < cutoff ? (all.filter((c) => c <= from).at(-1) ?? from) : from;
  const marks = [start, ...all.filter((c) => c > start && c < end), end];
  const spans: RailwaySpan[] = [];
  if (from < cutoff) {
    for (let i = 0; i + 1 < marks.length; i++) {
      const a = marks[i];
      const b = marks[i + 1];
      spans.push({ from: a, to: addDays(b, -1), month: true, ...(at.has(a) ? { s: at.get(a) } : {}), ...(at.has(b) && b !== cutoff ? { e: at.get(b) } : {}) });
    }
  }
  // A day with a period boundary inside it is read in two parts, before and after the boundary, so each part's usage
  // goes to the period that bills it (RailwayUsage.at).
  const first = from < cutoff ? cutoff : from;
  for (let d = first; d <= to; d = addDays(d, 1)) {
    const t = at.get(d);
    if (t && instant(t) !== `${d}T00:00:00.000Z`) spans.push({ from: d, to: d, month: false, e: t }, { from: d, to: d, month: false, s: t });
    else spans.push({ from: d, to: d, month: false });
  }
  return { from: start, spans };
}

/** Usage queries asked per 60 s at most, by one read: under Railway's 480 per 60 s per workspace, with room to spare. */
export const RAILWAY_USAGE_PER_MINUTE = 400;
/** Retries of a usage query Railway refused for the rate limit, each after the delay it states. */
export const RAILWAY_RATE_LIMIT_RETRIES = 2;
/** The clock the budget and the retries use: tests swap it for one that does not really sleep. */
export const railwayTiming = { now: (): number => Date.now(), sleep: (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms)) };

/** At most `limit` usage queries in any 60 s: each `take` waits until one more fits. */
class UsageBudget {
  private readonly stamps: number[] = [];
  private readonly limit: number;
  used = 0;
  constructor(limit: number) {
    this.limit = limit;
  }

  async take(): Promise<void> {
    for (;;) {
      const t = railwayTiming.now();
      while (this.stamps.length && this.stamps[0] <= t - 60_000) this.stamps.shift();
      if (this.stamps.length < this.limit) {
        this.stamps.push(t);
        this.used++;
        return;
      }
      await railwayTiming.sleep(this.stamps[0] + 60_000 - t + 1);
    }
  }
}

/** What one read of the connector shares across its spans and chunks: the query budget, months read, and a stop. */
interface RailwayReadState {
  budget: UsageBudget;
  months: number;
  /** The rate-limit error that stopped the read, once it has. */
  stopped: string | null;
  /** Usage queries the read may still spend splitting failed spans (RAILWAY_BISECT_QUERIES). */
  bisectLeft: number;
}

/**
 * Usage queries one read spends at most splitting the spans that failed (bisectProject). One bad day in a month costs
 * about 15 (two per halving, then one per measurement); when Railway fails everything, the read stops splitting here.
 */
export const RAILWAY_BISECT_QUERIES = 60;
/**
 * Hours before the retry of a smallest part (a day, or a day's measurement) Railway could not process on 2 or more runs:
 * then doubling, at most 7 days. Its first failure is retried after the usual 6 hours.
 */
export const RAILWAY_PIECE_RETRY_HOURS = 24;

function readState(ctx: CollectContext<RailwayOptions>): RailwayReadState {
  const key = "railway.read";
  const had = ctx.readCache?.get(key) as RailwayReadState | undefined;
  if (had) return had;
  const st: RailwayReadState = { budget: new UsageBudget(RAILWAY_USAGE_PER_MINUTE), months: 0, stopped: null, bisectLeft: RAILWAY_BISECT_QUERIES };
  ctx.readCache?.set(key, st);
  return st;
}

/** Railway refused usage queries for its rate limit, after the retries. */
export class RailwayRateLimited extends Error {}

/** The seconds Railway asks to wait when it refuses a usage query for a limit (per 60 s, or in flight at once); null for any other error. */
function rateLimitWait(err: unknown): number | null {
  if (!(err instanceof ApiError) || !/too many usage queries (were requested|are running at once)/i.test(err.message)) return null;
  const m = /retry in (\d+) second/i.exec(err.message);
  return m ? Number(m[1]) : 60;
}

/** One usage query: within the budget, and retried after the stated delay when Railway refuses it for the rate limit. */
async function usageCall<T>(st: RailwayReadState, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await st.budget.take();
    try {
      return await fn();
    } catch (err) {
      const wait = rateLimitWait(err);
      if (wait == null) throw err;
      if (attempt >= RAILWAY_RATE_LIMIT_RETRIES) throw new RailwayRateLimited(safeError(err));
      await railwayTiming.sleep(wait * 1000);
    }
  }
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

async function readInvoices(client: VendorClient, workspace: string): Promise<{ invoices: RailwayInvoice[]; current: RailwayCurrent[] }> {
  type Customer = { invoices?: RailwayInvoice[]; currentUsage?: number | null; billingPeriod?: { start?: string; end?: string } | null };
  const data = await graphql<{ workspace?: { customer?: Customer } }>(client, PATH, "invoices", INVOICES_Q, { w: workspace });
  const c = data.workspace?.customer;
  const list = c?.invoices;
  if (!Array.isArray(list)) throw unexpectedShape(SOURCE, `${PATH} invoices`);
  const bp = c?.billingPeriod;
  const current = bp?.start && bp.end ? [{ periodStart: bp.start, periodEnd: bp.end, currentUsage: typeof c?.currentUsage === "number" ? c.currentUsage : null }] : [];
  return { invoices: list.filter((i) => typeof i.invoiceId === "string"), current };
}

/** Run `fn` on every item, at most `limit` at once. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** A query refused for auth: the token is wrong or lost access, so the read fails rather than leaving a gap. */
function refused(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.status === 403 || /not authori[sz]ed/i.test(err.message));
}

/** A usage record's key: its span's first and last day and the project, and the start instant of a day's later part. */
const usageKey = (day: string, to: string, project: string, at?: string) => `${day}|${to}|${project}${at && day === to ? `|${at}` : ""}`;

/** A part of one project's span, read on its own: whole UTC days [from, to], the query's start and end instants, measurements. */
interface Piece {
  from: string;
  to: string;
  s: string;
  e: string;
  m: string[];
}

/**
 * Why a part was not read: Railway could not process it (`processing`: the same query fails again), the query failed
 * for a passing reason (`transient`: a timeout, a 5xx, a reset), or it was never asked (`unqueried`: the read's split
 * budget or time was used).
 */
type Failure = "processing" | "transient" | "unqueried";

/** What splitting a failed span read: each part that answered, with its rows, and the smallest parts that still failed. */
interface Bisected {
  good: { piece: Piece; rows: UsageRow[] }[];
  bad: { piece: Piece; error: string; kind: Failure }[];
  queries: number;
}

/**
 * Railway answered but could not process the query: an HTTP 200 GraphQL error ("Problem processing request"). Any
 * other failure (no response, a timeout, a 5xx after the HTTP client's retry) is transient: read again next run.
 */
const processingError = (err: unknown): boolean => err instanceof ApiError && err.status === 200;

/** The error of a part that was not asked: the read's split budget or time was used. */
const NOT_QUERIED = "not read yet: the read's split budget or time is used; the next run reads it";

/**
 * A usage record's payload: its rows and, for a span read only in part, the cells read (`day|measurement`, a cell with
 * no usage too). No `read`: the whole span was read.
 */
export interface RailwayUsagePayload {
  rows: RailwayUsage[];
  read?: string[];
}

/** The cells (`day|measurement`) of whole UTC days [from, to] for some measurements. */
function cells(from: string, to: string, ms: string[]): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) for (const m of ms) out.push(`${d}|${m}`);
  return out;
}

const midnight = (day: string) => `${day}T00:00:00.000Z`;
const dayCount = (from: string, to: string) => Math.round((Date.parse(midnight(to)) - Date.parse(midnight(from))) / 86_400_000) + 1;

/**
 * One project's span whose usage query Railway could not process ("Problem processing request": processingError):
 * split it in two at a UTC midnight and read each half, and split again each half that fails so, down to single days,
 * then a single day per measurement. Returns the parts read and the smallest parts that still fail. When nothing of a
 * split reads, the part split is one failed part and is not split further, so a span that fails all over costs two
 * more queries and stays one failed part. A part that fails for a passing reason is not split (`transient`), and a part
 * not asked because `canQuery` is false (the read's split budget or time is used) is `unqueried`: both are read again
 * at the next run. A rate-limit or auth error is thrown, as for any usage query.
 */
async function bisectProject(top: Piece, error: unknown, query: (x: Piece) => Promise<UsageRow[]>, canQuery: () => boolean): Promise<Bisected> {
  const out: Bisected = { good: [], bad: [], queries: 0 };
  const split = (x: Piece): Piece[] | null => {
    if (x.from < x.to) {
      const mid = addDays(x.from, Math.ceil(dayCount(x.from, x.to) / 2) - 1);
      const cut = midnight(addDays(mid, 1));
      return [{ ...x, to: mid, e: cut }, { ...x, from: addDays(mid, 1), s: cut }];
    }
    return x.m.length > 1 ? x.m.map((m) => ({ ...x, m: [m] })) : null;
  };
  const go = async (x: Piece, err: unknown): Promise<void> => {
    const parts = split(x);
    if (!parts) {
      out.bad.push({ piece: x, error: safeError(err), kind: "processing" });
      return;
    }
    const good = out.good.length;
    const failed: { part: Piece; err: unknown; kind: Failure }[] = [];
    for (const part of parts) {
      if (!canQuery()) {
        failed.push({ part, err: null, kind: "unqueried" });
        continue;
      }
      out.queries++;
      try {
        out.good.push({ piece: part, rows: await query(part) });
      } catch (e) {
        if (e instanceof RailwayRateLimited || refused(e)) throw e;
        failed.push({ part, err: e, kind: processingError(e) ? "processing" : "transient" });
      }
    }
    // Nothing of the split read: the failure is not in one part, so `x` stays one failed part (no deeper splits). It
    // is read again at the next run if any part failed for a passing reason or was not asked.
    if (out.good.length === good) {
      const kind = failed.some((f) => f.kind === "transient") ? "transient" : failed.some((f) => f.kind === "unqueried") ? "unqueried" : "processing";
      const first = failed.find((f) => f.err != null);
      out.bad.push({ piece: x, error: first ? safeError(first.err) : NOT_QUERIED, kind });
      return;
    }
    for (const f of failed) {
      if (f.kind === "processing") await go(f.part, f.err);
      else out.bad.push({ piece: f.part, error: f.err != null ? safeError(f.err) : NOT_QUERIED, kind: f.kind });
    }
  };
  await go(top, error);
  return out;
}

/** Usage rows of the parts of one span as the span's rows: each service, environment and measurement summed. */
function mergeRows(rows: UsageRow[]): UsageRow[] {
  const by = new Map<string, UsageRow>();
  for (const r of rows) {
    const k = `${r.tags?.serviceId ?? ""}|${r.tags?.environmentId ?? ""}|${r.measurement ?? ""}`;
    const had = by.get(k);
    if (!had) by.set(k, { ...r });
    else if (typeof r.value === "number") had.value = (had.value ?? 0) + r.value;
  }
  return [...by.values()];
}

/**
 * The vendor read: project names, invoices and current usage, then per span the usage. A month or a settled day is the
 * projects that used anything, then each one's usage per service and environment (Railway refuses a workspace query
 * grouped by environment: "narrow it to a project"). A settled day is read once: the read marks read only the days up to
 * the last settled one (FetchOutput.covered), and the next read starts the day after (lookback `fromNext`). A day still
 * open is one workspace query per project and service, read again each run until it settles. Only read queries are
 * sent (the token can also write: Railway has no read-only token).
 *
 * Every usage query goes through one budget per read (RAILWAY_USAGE_PER_MINUTE a minute, under Railway's 480 per 60 s
 * per workspace), shared by every span, project and chunk of the read (CollectContext.readCache). When Railway still
 * answers "Too many usage queries were requested", the query waits the delay it states and is retried at most twice;
 * then the read stops asking: the spans and projects not read are gaps (`railway_rate_limited`), the rows read are
 * stored, and the next run reads on from the first gap. At most `backfill_months_per_run` months are read per run; the
 * months past that are a gap too, so a first backfill moves forward a few months a run instead of all at once.
 *
 * One project's usage query that fails (Railway answers some project-spans with "Problem processing request") is not a
 * failed read. The span is split in halves, down to single days, and a day per measurement (bisectProject, within
 * RAILWAY_BISECT_QUERIES a read and the read's time budget). Every part read goes in the span's one record (keyed as a
 * whole read of the span is), so a later good read of the span replaces it; if every part reads, the record is the one
 * a single query would have given. Only the parts that still fail are gaps (`railway_usage_gap`, FetchOutput.gaps),
 * retried a day later and then less often (RAILWAY_PIECE_RETRY_HOURS); a retried day is read with its whole period
 * (railwaySpanPlan). When every part fails, the span is one gap as before and nothing is returned for it, so the record
 * a good read stored for it stays, and so do its facts (the gap keeps the derive from removing them); the parts read are
 * not stored over a whole read stored before either. A project-total stand-in would replace that record with rows
 * under other path keys, and the spend would count twice.
 * The read fails when the project names, the invoices or a span's workspace query fail (other than the rate limit),
 * when every project query fails, or when a project query is refused for auth (HTTP 401/403, GraphQL "Not
 * Authorized"): the token is wrong.
 */
export async function fetchRailway(ctx: CollectContext<RailwayOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const client = railwayClient(ctx);
  const w = ctx.options.workspace_id;
  const st = readState(ctx);
  const projects = await readProjects(client, w);
  const { invoices, current } = await readInvoices(client, w);
  ctx.log({ event: "railway_meta_read", projects: projects.length, invoices: invoices.length, ms: Date.now() - started });
  const measurements = Object.keys(MEASUREMENTS);
  const known = new Set(projects.map((p) => p.id));
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const cap = ctx.options.backfill_months_per_run;
  const bounds = [...invoices.flatMap((i) => (i.spendCommitmentPrepayment ? [] : [i.periodStart, i.periodEnd])), ...current.flatMap((c) => [c.periodStart, c.periodEnd])].filter((x): x is string => typeof x === "string");
  const plan = railwaySpanPlan(ctx.window.from, ctx.window.to, isoDay(ctx.now), ctx.options.daily_days, bounds);
  const settled = lastSettledDay(ctx.now);
  for (const s of plan.spans) if (!s.month && s.from > settled) s.open = true;
  let queried = 0;
  let failed = 0;
  let firstError: unknown = null;
  /** The rate limit stopped the read: what is left of the span is a gap. */
  const stoppedGap = (span: Span, what: string): ReadGap => ({ from: span.from, to: span.to, what, error: st.stopped ?? "" });
  /**
   * A project part that was not read, as a retry gap. Read again at the next run when it failed for a passing reason or
   * was not asked; Railway could not process it: after the usual 6 hours, and a smallest piece (one day, or one
   * measurement of it) that fails so again on a later run waits RAILWAY_PIECE_RETRY_HOURS, then longer.
   */
  const gapOf = (x: Piece, kind: Failure, error: string, name: string): ReadGap => {
    const part = x.m.length < measurements.length ? ` (${x.m.map((m) => MEASUREMENTS[m]?.name ?? m).join(", ")})` : "";
    const timing = kind !== "processing" ? { retryAfterHours: 0 } : x.from === x.to ? { persistentRetryHours: RAILWAY_PIECE_RETRY_HOURS } : {};
    return { from: x.from, to: x.to, what: `project ${name}${part}`, error, retry: true, ...timing };
  };
  /**
   * Usage records read only in part (key -> the span's first day and the cells read): their payload carries the cells,
   * so a later read of the span merges with them (RailwayUsagePayload.read).
   */
  const partial = new Map<string, { day: string; read: string[] }>();
  const stop = (err: RailwayRateLimited, span: Span) => {
    if (!st.stopped) ctx.log({ event: "railway_rate_limited", from: span.from, to: span.to, queries: st.budget.used, error: err.message, reason: "Railway refused usage queries after two retries: the rest of this read is a gap, and the next run reads on from it" });
    st.stopped ??= err.message;
  };
  /** A day still open: one workspace query per project and service (no environment until it settles). */
  const openRead = async (span: RailwaySpan, s: string, e: string) => {
    try {
      const got = await usageCall(st, () => usageRows(client, { w, s, e, m: measurements, g: ["PROJECT_ID", "SERVICE_ID"] }));
      const rows = got.filter((r) => r.tags?.projectId).map((r): RailwayUsage => ({ day: r.measurement ? span.from : "", to: span.to, project_id: r.tags!.projectId!, service_id: r.tags?.serviceId ?? null, environment_id: null, environments: "all", measurement: r.measurement ?? "", value: r.value ?? null, ...(span.s ? { at: span.s } : {}) }));
      return { rows, log: { days: 1, open: true, projects: new Set(rows.map((r) => r.project_id)).size } };
    } catch (err) {
      if (!(err instanceof RailwayRateLimited)) throw err;
      stop(err, span);
      return { rows: [], gaps: [stoppedGap(span, "day (rate limited)")] };
    }
  };
  /** A month or a settled day: one query per active project (per service and environment). */
  const perProjectRead = async (span: RailwaySpan, s: string, e: string, days: number | "month") => {
    let byProject: UsageRow[];
    try {
      byProject = await usageCall(st, () => usageRows(client, { w, s, e, m: measurements, g: ["PROJECT_ID"] }));
    } catch (err) {
      if (!(err instanceof RailwayRateLimited)) throw err;
      stop(err, span);
      return { rows: [], gaps: [stoppedGap(span, span.month ? "month (rate limited)" : "day (rate limited)")] };
    }
    const active = [...new Set(byProject.filter((r) => (r.value ?? 0) > 0 && r.tags?.projectId).map((r) => r.tags!.projectId!))].sort();
    const rows: RailwayUsage[] = [];
    const row = (p: string, r: UsageRow): RailwayUsage => ({ day: r.measurement ? span.from : "", to: span.to, project_id: p, service_id: r.tags?.serviceId ?? null, environment_id: r.tags?.environmentId ?? null, measurement: r.measurement ?? "", value: r.value ?? null, ...(span.s ? { at: span.s } : {}) });
    // A deleted project can no longer be queried by id ("Project not found"): its project-level rows are kept as they are.
    const deleted = active.filter((p) => !known.has(p));
    for (const r of byProject) if (r.tags?.projectId && deleted.includes(r.tags.projectId)) rows.push(row(r.tags.projectId, r));
    const live = active.filter((x) => known.has(x));
    const perProject = new Map<string, RailwayUsage[]>();
    const gaps: ReadGap[] = [];
    await eachLimited(live, days === 1 ? RAILWAY_USAGE_CONCURRENCY : RAILWAY_LONG_SPAN_CONCURRENCY, async (p) => {
      if (st.stopped) {
        gaps.push(stoppedGap(span, `project ${names.get(p) ?? p} (rate limited)`));
        return;
      }
      const query = (x: Piece) => usageCall(st, () => usageRows(client, { p, s: x.s, e: x.e, m: x.m, g: ["SERVICE_ID", "ENVIRONMENT_ID"] }));
      const whole: Piece = { from: span.from, to: span.to, s, e, m: measurements };
      const name = names.get(p) ?? p;
      let b: Bisected;
      try {
        try {
          perProject.set(p, (await query(whole)).map((r) => row(p, r)));
          queried++;
          return;
        } catch (err) {
          if (err instanceof RailwayRateLimited || refused(err)) throw err;
          queried++;
          // A passing failure (a timeout, a 5xx, a reset) is not split: the span is read again at the next run.
          if (!processingError(err)) {
            failed++;
            firstError ??= err;
            const error = safeError(err);
            ctx.log({ event: "railway_usage_gap", project: p, from: span.from, to: span.to, error, reason: "this project's usage query failed for a passing reason: what was stored for it stays, and the next run reads this span again" });
            gaps.push(gapOf(whole, "transient", error, name));
            return;
          }
          b = await bisectProject(whole, err, (x) => {
            st.bisectLeft--;
            return query(x);
          }, () => st.bisectLeft > 0 && !st.stopped && !(ctx.deadline != null && readClock.now() >= ctx.deadline));
          if (!b.good.length) firstError ??= err;
        }
      } catch (err) {
        if (!(err instanceof RailwayRateLimited)) throw err;
        stop(err, span);
        gaps.push(stoppedGap(span, `project ${name} (rate limited)`));
        return;
      }
      ctx.log({ event: "railway_usage_bisect", project: p, from: span.from, to: span.to, queries: b.queries, read: b.good.length, bad: b.bad.length, reason: "this project's usage query failed: the span was split into parts, and only the parts that still fail are gaps" });
      // Nothing read: the span fails as a whole, as one gap (what was stored for it stays).
      if (!b.good.length) {
        failed++;
        const error = b.bad[0]?.error ?? "";
        ctx.log({ event: "railway_usage_gap", project: p, from: span.from, to: span.to, error, reason: "this project's usage query failed: what was stored for it stays, and the next run reads this span again" });
        gaps.push(gapOf(whole, b.bad[0]?.kind ?? "processing", error, name));
        return;
      }
      // Every part read: the span's rows, as one query of it would have returned them.
      if (!b.bad.length) {
        perProject.set(p, mergeRows(b.good.flatMap((g) => g.rows)).map((r) => row(p, r)));
        return;
      }
      // Some parts read: merged with what is stored for the span, by day and measurement (cells). A whole read stored
      // before stays whole. Else a stored row is kept unless this read covers one of its cells (then this read's rows
      // stand for them), and every part read now is kept: no read is dropped.
      const key = usageKey(span.from, span.to, p, span.s);
      const old = (ctx.storedRecord ? await ctx.storedRecord(RAILWAY_KINDS.usage, key) : null)?.payload as RailwayUsagePayload | undefined;
      const of = { day: span.from, to: span.to, ...(span.s ? { at: span.s } : {}) };
      const fresh = b.good.flatMap((g) => g.rows.map((r): RailwayUsage => {
        const { at: _at, ...base } = row(p, r);
        return { ...base, day: g.piece.from, to: g.piece.to, ...(g.piece.s === midnight(g.piece.from) ? {} : { at: g.piece.s }), of };
      }));
      const all = cells(span.from, span.to, measurements);
      let read: Set<string>;
      if (old?.rows && !old.read) {
        // A whole read of the span is stored: it stays as it is (sent again, so the read keeps it).
        read = new Set(all);
        perProject.set(p, old.rows);
        ctx.log({ event: "railway_usage_parts_kept_whole", project: p, from: span.from, to: span.to, reason: "a whole read of this span is stored: it stays, and the parts read now add nothing to it" });
      } else {
        const now = new Set(b.good.flatMap((g) => cells(g.piece.from, g.piece.to, g.piece.m)));
        read = new Set(old?.read ?? []);
        const kept: RailwayUsage[] = [];
        for (const u of old?.rows ?? []) {
          const c = cells(u.day, u.to, [u.measurement]);
          if (!c.some((x) => now.has(x))) kept.push(u);
          else for (const x of c) read.delete(x);
        }
        for (const x of now) read.add(x);
        perProject.set(p, [...kept, ...fresh]);
        if (all.some((x) => !read.has(x))) partial.set(key, { day: span.from, read: all.filter((x) => read.has(x)) });
      }
      // Every piece still missing is a gap: a failed part with a cell no read has stored.
      for (const x of b.bad.filter((x) => cells(x.piece.from, x.piece.to, x.piece.m).some((c) => !read.has(c)))) {
        ctx.log({ event: "railway_usage_gap", project: p, from: x.piece.from, to: x.piece.to, measurements: x.piece.m, kind: x.kind, error: x.error, reason: "this part of the project's usage still fails after the span was split: the rest is stored, and this part is read again later" });
        gaps.push(gapOf(x.piece, x.kind, x.error, name));
      }
    });
    for (const p of live) for (const r of perProject.get(p) ?? []) rows.push(r);
    return { rows, gaps, log: { days, projects: active.length, deleted_projects: deleted.length } };
  };
  const out = await readSpans<RailwayUsage, RailwaySpan>(ctx, {
    source: SOURCE,
    kind: RAILWAY_KINDS.usage,
    spans: plan.spans,
    // Marked read: from the plan's first day (a month starts on its 1st) to the last settled day only, so an open day
    // is read again next run. None settled: nothing is marked (the run ignores a range that ends before it starts).
    covered: { from: plan.from < ctx.window.from ? plan.from : ctx.window.from, to: settled < ctx.window.to ? settled : ctx.window.to },
    read: async (span) => {
      const s = span.s ?? `${span.from}T00:00:00.000Z`;
      const e = span.e ?? `${addDays(span.to, 1)}T00:00:00.000Z`;
      if (st.stopped) return { rows: [], gaps: [stoppedGap(span, span.month ? "month (rate limited)" : "day (rate limited)")] };
      if (span.open) return openRead(span, s, e);
      if (!span.month) return perProjectRead(span, s, e, 1);
      if (st.months >= cap) return { rows: [], gaps: [{ from: span.from, to: span.to, what: "backfill month (read on a later run)", error: `at most ${cap} months are read per run (backfill_months_per_run)` }] };
      st.months++;
      return perProjectRead(span, s, e, "month");
    },
    dayOf: (u) => u.day,
    // A day split at a period boundary is two records: the part after the boundary is keyed by its start instant.
    // A part of a span read on its own (RailwayUsage.of) goes in its span's record; a span read only in part says which
    // cells were read (RailwayUsagePayload.read), even when they had no usage.
    records: (rows) => {
      const recs = bucketRecords(RAILWAY_KINDS.usage, rows, (u) => u.of?.day ?? u.day, (u) => (u.of ? usageKey(u.of.day, u.of.to, u.project_id, u.of.at) : usageKey(u.day, u.to, u.project_id, u.at)));
      for (const [key, x] of partial) {
        const r = recs.find((y) => y.key === key);
        if (r) (r.payload as RailwayUsagePayload).read = x.read;
        else recs.push({ kind: RAILWAY_KINDS.usage, key, day: x.day, payload: { rows: [], read: x.read } satisfies RailwayUsagePayload });
      }
      return recs;
    },
    meta: [...entityRecords(RAILWAY_KINDS.project, projects, (p) => p.id), ...entityRecords(RAILWAY_KINDS.invoice, invoices, (i) => i.invoiceId), ...entityRecords(RAILWAY_KINDS.current, current, (c) => c.periodStart)],
    started,
  });
  ctx.log({ event: "railway_usage_queries", from: ctx.window.from, to: ctx.window.to, queries: st.budget.used, months: st.months, stopped: st.stopped != null });
  // Every project query failed: nothing per project was read, so this is the vendor failing, not one project.
  if (queried > 0 && failed === queried) throw firstError;
  // Both parts of a day split at a period boundary fail as one gap.
  if (out.gaps?.length) out.gaps = [...new Map(out.gaps.map((g) => [`${g.from}|${g.to}|${g.what}`, g])).values()];
  return out;
}

const FLAT_MIN = 1;
/** An invoice line that is not metered usage: a whole-dollar flat price (the plan, the committed-spend top-up). */
const isFlat = (i: RailwayInvoice["items"][number]) => (i.priceDollars ?? 0) >= FLAT_MIN && (i.quantity ?? 0) >= 1;
const lineUsd = (i: RailwayInvoice["items"][number]) => (i.priceDollars ?? 0) * (i.quantity ?? 0);
/** Invoices that bill a closed period: not a prepayment (a payment, not spend), not a draft or void. */
const BILLED = (i: RailwayInvoice) => !i.spendCommitmentPrepayment && !/^(draft|void)$/i.test(i.status ?? "") && isDay(i.periodStart?.slice(0, 10)) && isDay(i.periodEnd?.slice(0, 10));

/**
 * The usage dollars of a closed invoice: its total less its flat lines, so the facts of the period add up to the
 * invoice (Railway takes the plan's included usage off the usage, not off the plan line). With no total: the sum of its
 * metered lines (Railway's per-unit price times quantity).
 */
export function invoiceUsageDollars(inv: RailwayInvoice): number {
  const flat = inv.items.filter(isFlat).reduce((t, x) => t + lineUsd(x), 0);
  if (typeof inv.total === "number") return Math.max(0, inv.total / 100 - flat);
  return inv.items.filter((x) => !isFlat(x)).reduce((t, x) => t + lineUsd(x), 0);
}

/** One dollar figure Railway reports for a run of days: a closed invoice, or the open period's current usage. */
interface Billed {
  /** The period's start instant (ISO, UTC). */
  from: string;
  /** Its end instant, exclusive. */
  until: string;
  usd: number;
  source: "invoice" | "current";
}


/**
 * The days Railway put a dollar figure on: each closed invoice's period [start, end), then each period's last
 * current-usage figure for the days no invoice covers (the open period, and a period that has ended before its invoice
 * posted: it keeps its last figure until the invoice replaces it).
 */
function billedPeriods(invoices: RailwayInvoice[], current: RailwayCurrent[], today: string): Billed[] {
  const out: Billed[] = invoices
    .filter(BILLED)
    .filter((i) => i.periodEnd.slice(0, 10) <= today)
    .map((i) => ({ from: instant(i.periodStart), until: instant(i.periodEnd), usd: invoiceUsageDollars(i), source: "invoice" as const }));
  const invoiced = out.reduce((m, b) => (b.until > m ? b.until : m), "");
  const figures = [...current].filter((c) => typeof c.currentUsage === "number" && isDay(c.periodStart?.slice(0, 10)) && isDay(c.periodEnd?.slice(0, 10))).sort((a, b) => a.periodStart.localeCompare(b.periodStart));
  for (const c of figures) {
    const start = instant(c.periodStart);
    const from = invoiced > start ? invoiced : start;
    if (from >= instant(c.periodEnd)) continue;
    out.push({ from, until: instant(c.periodEnd), usd: c.currentUsage!, source: "current" });
  }
  return out;
}

/** A Railway time as a comparable ISO instant (UTC, milliseconds). */
const instant = (t: string): string => new Date(t).toISOString();
/** The instant a usage row starts: its query's start (`at`), or its day's UTC midnight. */
const rowAt = (u: RailwayUsage): string => u.at ?? `${u.day}T00:00:00.000Z`;

/**
 * Usage and the invoices' flat lines -> facts for days in [from, to]. Each usage row's dollars are its share of what
 * Railway billed for its period (billedPeriods), weighted at the per-unit rates; usage no Railway figure covers yet is
 * booked at the rates. `usage` must hold every row of each period that overlaps [from, to] (rederiveDays: the derive
 * loads them), or the shares are of part of a period.
 */
export function railwayFacts(usage: RailwayUsage[], projects: RailwayProject[], invoices: RailwayInvoice[], current: RailwayCurrent[], o: Pick<RailwayOptions, "service" | "prices" | "invoice_items">, from: string, to: string, today: string): { facts: FactInput[]; unreadable: number; unpriced: string[]; estimated: number; unsplit: { period: string; usd: number }[] } {
  const b = new FactRows({ from, to });
  const unpriced = new Set<string>();
  const projectName = new Map(projects.map((p) => [p.id, p.name]));
  const serviceName = new Map(projects.flatMap((p) => p.services.map((s) => [s.id, s.name] as const)));
  const envName = new Map(projects.flatMap((p) => p.environments.map((e) => [e.id, e.name] as const)));
  const weight = (u: RailwayUsage) => {
    const def = MEASUREMENTS[u.measurement];
    const q = typeof u.value === "number" && Number.isFinite(u.value) ? u.value : 0;
    return def ? q * (o.prices[u.measurement] ?? def.price) : 0;
  };
  const periods = billedPeriods(invoices, current, today);
  // A row belongs to the period holding the instant its query started: a day split at a period boundary goes to both.
  const periodOf = (at: string) => periods.find((p) => at >= p.from && at < p.until) ?? null;
  const weights = new Map<Billed, number>(periods.map((p) => [p, 0]));
  for (const u of usage) {
    const p = isDay(u.day) ? periodOf(rowAt(u)) : null;
    if (p) weights.set(p, weights.get(p)! + weight(u));
  }
  let estimated = 0;
  // Each period's dollars over its rows by usage share (allocate.split: whole cents that add up to the period's figure).
  const dollars = new Map<RailwayUsage, number>();
  for (const p of periods) {
    if (!(weights.get(p)! > 0)) continue;
    const rows = usage.filter((u) => isDay(u.day) && periodOf(rowAt(u)) === p);
    for (const x of split(p.usd, rows.map((u) => ({ key: u, weight: weight(u) })))) dollars.set(x.key, x.amount);
  }
  // A row of more than a day (a month or a period read whole) is spread over its days, ending at its period's end. A
  // span read up to a period's end that is not midnight (Nov 13 23:09 to Dec 13 23:09) has its last whole day the day
  // before (Dec 12): its query ran on to the period's end, so the spread does too. A part of a span read on its own
  // (RailwayUsage.of) is spread the same way, a single day too: the span's last day ran on to the period's end.
  const rowParts = (u: RailwayUsage) => {
    const amount = dollars.get(u) ?? weight(u);
    if (!isDay(u.day) || !isDay(u.to) || (u.to === u.day && !u.of)) return [{ u, day: u.day, share: 1, amount }];
    const p = periodOf(rowAt(u));
    const next = addDays(u.to, 1);
    const end = `${next}T00:00:00.000Z`;
    return overDays(amount, rowAt(u), p && (p.until < end || p.until.slice(0, 10) === next) ? p.until : end).map((d) => ({ u, ...d }));
  };
  b.each(usage.flatMap(rowParts), (x) => x.day, ({ u, share, amount }, day) => {
    const def = MEASUREMENTS[u.measurement];
    if (!def) {
      unpriced.add(u.measurement);
      return;
    }
    const whole = b.money.read(u.value);
    if (whole == null || whole === 0) return;
    const q = whole * share;
    const net = amount;
    if (!dollars.has(u)) estimated += net;
    const path: ContributorRef[] = [
      { kind: "project", id: u.project_id, name: projectName.get(u.project_id) ?? `${u.project_id.slice(0, 8)} (deleted)` },
      { kind: "other", id: u.service_id ?? "no-service", name: u.service_id ? (serviceName.get(u.service_id) ?? `${u.service_id.slice(0, 8)} (deleted)`) : "(no service)" },
      u.environments === "all"
        ? { kind: "other", id: "all-environments", name: "(all environments)" }
        : { kind: "other", id: u.environment_id ?? "no-environment", name: u.environment_id ? (envName.get(u.environment_id) ?? `${u.environment_id.slice(0, 8)} (deleted)`) : "(no environment)" },
      { kind: "sku", id: u.measurement, name: def.name },
    ];
    b.add(pathKey(day, path), fact({ service: o.service, date: day, path, net, quantity: q, unit: def.unit }));
  });
  // A period with dollars but no usage read to split them by: its dollars as one workspace line, spread over its days
  // by time (a closed period over all of them; the open one over its days so far, through today).
  const unsplit: { period: string; usd: number }[] = [];
  const endOfToday = `${addDays(today, 1)}T00:00:00.000Z`;
  for (const p of periods) {
    if (p.usd === 0 || weights.get(p)! > 0) continue;
    const closed = p.source === "invoice";
    const until = closed || p.until < endOfToday ? p.until : endOfToday;
    if (until <= p.from) continue;
    unsplit.push({ period: `${p.from.slice(0, 10)}..${p.until.slice(0, 10)}`, usd: Math.round(p.usd * 100) / 100 });
    const path: ContributorRef[] = [
      { kind: "project", id: WORKSPACE.id, name: WORKSPACE.name },
      closed ? { kind: "sku", id: "usage-unsplit", name: "Usage (no usage read to split it)" } : { kind: "sku", id: "usage-current", name: "Usage so far (no usage read to split it)" },
    ];
    b.each(overDays(p.usd, p.from, until), (x) => x.day, (x, day) => b.add(pathKey(day, path), fact({ service: o.service, date: day, path, net: x.amount, ...(closed ? { basis: "invoice" as const } : {}) })));
  }
  // A prepayment pays a later invoice: a payment, not spend. Each flat line (the plan, a top-up) is spread over its
  // invoice's period by time (allocate.overDays): it pays for the period, so no day of it holds it whole.
  const flatParts = invoices
    .filter((i) => !i.spendCommitmentPrepayment && !/^(draft|void)$/i.test(i.status ?? "") && isDay(i.periodEnd?.slice(0, 10)))
    .flatMap((inv) => inv.items.filter(isFlat).flatMap((item) => {
      const start = isDay(inv.periodStart?.slice(0, 10)) ? inv.periodStart : inv.periodEnd;
      return overDays(lineUsd(item), start, inv.periodEnd).map((d) => ({ item, ...d }));
    }));
  b.each(flatParts, (x) => x.day, ({ item, amount }, day) => {
    const name = o.invoice_items[item.productId] ?? item.productId;
    const path: ContributorRef[] = [
      { kind: "project", id: WORKSPACE.id, name: WORKSPACE.name },
      { kind: "sku", id: item.productId, name },
    ];
    b.add(pathKey(day, path), fact({ service: o.service, date: day, path, net: amount, basis: "invoice" }));
  });
  return { ...b.result(nonZeroNet), unpriced: [...unpriced].sort(), estimated: Math.round(estimated * 100) / 100, unsplit };
}

/**
 * Each closed invoice's metered lines against the priced usage of its period: the pricing check, logged. Only for a
 * period every day of which was read day by day (a month read whole is one value: its days cannot be told apart).
 */
export function invoiceChecks(usage: RailwayUsage[], invoices: RailwayInvoice[], prices: Record<string, number>): { period: string; invoice_usage: number; priced: number }[] {
  const daily = usage.filter((u) => u.day === u.to && !u.of);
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
  const usage = bucketRows<RailwayUsage>(records, RAILWAY_KINDS.usage);
  const projects = payloads<RailwayProject>(records, RAILWAY_KINDS.project);
  const invoices = payloads<RailwayInvoice>(records, RAILWAY_KINDS.invoice);
  const current = payloads<RailwayCurrent>(records, RAILWAY_KINDS.current);
  const r = railwayFacts(usage, projects, invoices, current, ctx.options, ctx.window.from, ctx.window.to, isoDay(ctx.now));
  if (r.unpriced.length) ctx.log({ event: "railway_unpriced", measurements: r.unpriced });
  for (const u of r.unsplit) ctx.log({ event: "railway_invoice_unsplit", ...u, reason: "no usage was read for this period: its usage dollars are booked as one workspace line" });
  if (r.estimated) ctx.log({ event: "railway_estimated", usd: r.estimated, reason: "usage on days no invoice or current-usage figure covers yet, booked at the published rates" });
  for (const c of invoiceChecks(usage, invoices, ctx.options.prices)) ctx.log({ event: "railway_invoice_check", ...c });
  return derived(ctx, "railway_derived", r, { usage_rows: usage.length, projects: distinct(r.facts, 0), estimated: r.estimated });
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectRailway = viaRaw(fetchRailway, deriveRailway);

const optionsSchema = object({
  service: string({ default: DEFAULT_SERVICE }),
  workspace_id: string({ pattern: /^[0-9a-f-]{36}$/, hint: "the Railway workspace id (a UUID)" }),
  prices: record(number({ min: 0 })),
  invoice_items: record(string()),
  daily_days: number({ default: 7, min: 1, max: 60 }),
  backfill_months_per_run: number({ default: 6, min: 1, max: 36 }),
  auth: object({ token_env: envName("RAILWAY_USAGE_TOKEN") }),
});

/** Railway: resource usage per project, service and environment, in the dollars Railway bills (public GraphQL API). */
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
    // https://docs.railway.com/reference/public-api : usage by date range, no documented history limit.
    history: historyCap("Railway documents no history limit for usage"),
    // Usage is metered by the minute; a UTC day is final the day after.
    // A day is marked read only once it has settled (fetch: covered), and never changes after: read from the day after.
    lookback: { days: 0, fromNext: true },
    // An invoice posts when its period (a month) ends: the derive re-books the last 40 days from the raw store, so the
    // closed period's days take the invoice's dollars, and loads 40 days before them, so each period it books is whole.
    rederiveDays: 40,
    // Dollars from invoices and current usage (2); a period read whole, or with no usage read, spread over its own days
    // (3); an invoice's flat lines spread over its period (4): rebuild the stored history once, from the raw store.
    deriveVersion: 4,
    onePerType: true,
  },
  options: optionsSchema as Connector<RailwayOptions>["options"],
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchRailway,
  derive: deriveRailway,
  collect: collectRailway,
};
