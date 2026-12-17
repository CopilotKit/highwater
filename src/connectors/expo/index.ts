import { envName, list, number, object, record, string } from "../../config/schema.ts";
import { unexpectedShape } from "../../http.ts";
import { addDays, isoDay } from "../../time.ts";
import { overDays, split } from "../allocate.ts";
import { bearer, nextOffset, vendorClient, type VendorClient } from "../client.ts";
import { derived, fact, FactRows, isDay, nonZeroNetOrList, pathKey } from "../facts.ts";
import { graphql } from "../graphql.ts";
import { fromCents } from "../money.ts";
import { append, entityRecords, payloads, viaRaw } from "../raw.ts";
import { clipToSpan, readSpans, type Span } from "../read-loop.ts";
import { type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";
import { vendorHistory } from "../history.ts";

/**
 * Expo (EAS) spend per project and type for one Expo organization, from the GraphQL API (robot token, Viewer role):
 *   POST https://api.expo.dev/graphql
 *     account.byName { appsPaginated }                          the projects
 *     app.byId { builds(offset, limit) }                         every build, newest first (platform, priority, resource class)
 *     account.byName { billingPeriodUsage(date), usageMetrics.byBillingPeriod(date) }
 *                                                                each billing period: the plan fee, usage cost before and
 *                                                                after the plan's credit, and the overage per service metric
 * Build dollars are the build cost the API reports for the billing period (the BUILDS overage's `totalCost`, else the
 * usage cost after credit less the other services' overage), split over the period's charged builds by their published
 * fee less the plan's build credit (taken off in build order). The published fee (docs.expo.dev/billing/usage-based-pricing:
 * a build at higher priority, by platform and resource class) sets the dollars only for a period whose API reports no
 * build cost. A build's list is its fee; net is its share of the API's cost. Updates and other services are the period's
 * overage cost from the API so far, spread over the period's days through today. The plan fee is the period's recurring
 * cost, spread over all of the period's days (allocate: whole cents that add up to each figure).
 * Line items: project > type (Builds, Updates, ...) > what (iOS medium, unique updaters, ...); the plan is the account's.
 */
const SOURCE = "expo";
const DEFAULT_SERVICE = "expo";
const PATH = "/graphql";
const BUILD_PAGE = 50;
/** Billing periods walked back from the window's end at most (a year and a bit). */
const MAX_PERIODS = 14;
/**
 * Days back a read may start (describe.history, a vendor limit): the collector clips an older backfill_from to this, with a logged
 * warning, instead of the period walk failing at MAX_PERIODS. A year of monthly periods is at most 13 of them.
 */
const HISTORY_DAYS = 365;

export interface ExpoOptions {
  service: string;
  /** The Expo organization (account name), e.g. "acme". */
  account: string;
  /** Per "<PLATFORM>:<RESOURCE CLASS>": the fee of one build (the split weight; dollars only with no API cost). Merged over DEFAULT_BUILD_PRICES. */
  build_prices: Record<string, number>;
  /** Build priorities that are charged (a normal-priority build on the free tier is not). */
  charged_priorities: string[];
  auth: { token_env: string };
}

/** Published per-build fees (expo.dev/pricing, Dec 2026). */
export const DEFAULT_BUILD_PRICES: Record<string, number> = { "ANDROID:MEDIUM": 1, "ANDROID:LARGE": 2, "IOS:MEDIUM": 2, "IOS:LARGE": 4 };

export interface ExpoApp {
  id: string;
  fullName: string;
}

export interface ExpoBuild {
  id: string;
  app_id: string;
  platform?: string | null;
  status?: string | null;
  priority?: string | null;
  resourceClassDisplayName?: string | null;
  isWaived?: boolean | null;
  createdAt?: string | null;
}

interface Metric {
  service?: string | null;
  serviceMetric?: string | null;
  value?: number | null;
  limit?: number | null;
  totalCost?: number | null;
}

/** One billing period: its dates and what the API says it costs. */
export interface ExpoPeriod {
  start: string;
  end: string;
  planCode: string | null;
  totalCostCents: number | null;
  usageCostCents: number | null;
  usageCostAfterCreditCents: number | null;
  recurringCostCents: number | null;
  planMetrics: Metric[];
  overageMetrics: Metric[];
}

/** Raw record kinds: projects and billing periods (metadata), builds (dated by their UTC creation day). */
export const EXPO_KINDS = { app: "expo.app", build: "expo.build", period: "expo.period" } as const;

const buildDay = (b: ExpoBuild) => b.createdAt?.slice(0, 10) ?? "";

const APPS_Q = `query($n: String!, $a: String) { account { byName(accountName: $n) { id appsPaginated(first: 50, after: $a) { pageInfo { hasNextPage endCursor } edges { node { id fullName } } } } } }`;
const BUILDS_Q = `query($id: String!, $o: Int!, $l: Int!) { app { byId(appId: $id) { builds(offset: $o, limit: $l) { id platform status priority resourceClassDisplayName isWaived createdAt } } } }`;
const PERIOD_Q = `query($n: String!, $d: DateTime!) { account { byName(accountName: $n) {
  billingPeriod(date: $d) { start end }
  billingPeriodUsage(date: $d) { planCode totalCostCents usageCostCents usageCostAfterCreditCents recurringCostCents }
  usageMetrics { byBillingPeriod(date: $d) { planMetrics { service serviceMetric value limit } overageMetrics { service serviceMetric value totalCost } } }
} } }`;

function expoClient(ctx: CollectContext<ExpoOptions>): VendorClient {
  return vendorClient({ source: SOURCE, base: "https://api.expo.dev", headers: bearer(ctx.secrets.token_env), fetchImpl: ctx.fetchImpl, log: ctx.log });
}

async function readApps(client: VendorClient, account: string): Promise<ExpoApp[]> {
  type Conn = { pageInfo?: { hasNextPage?: boolean; endCursor?: string }; edges?: { node: ExpoApp }[] };
  const edges = await client.pages<{ node: ExpoApp }, string>("apps", async (after) => {
    const d = await graphql<{ account?: { byName?: { appsPaginated?: Conn } } }>(client, PATH, "apps", APPS_Q, { n: account, a: after });
    const c = d.account?.byName?.appsPaginated;
    if (!Array.isArray(c?.edges)) throw unexpectedShape(SOURCE, `${PATH} apps`);
    return { items: c.edges, next: c.pageInfo?.hasNextPage ? (c.pageInfo.endCursor ?? null) : null };
  });
  return edges.map((e) => ({ id: e.node.id, fullName: e.node.fullName }));
}

/** One project's builds created in `span` (newest first; stops at the first page that reaches before it). */
async function readBuilds(client: VendorClient, app: ExpoApp, span: Span): Promise<ExpoBuild[]> {
  const builds = await client.pages<ExpoBuild, number>(`builds ${app.fullName}`, async (offset) => {
    const d = await graphql<{ app?: { byId?: { builds?: Omit<ExpoBuild, "app_id">[] } } }>(client, PATH, "builds", BUILDS_Q, { id: app.id, o: offset ?? 0, l: BUILD_PAGE });
    const page = d.app?.byId?.builds;
    if (!Array.isArray(page)) throw unexpectedShape(SOURCE, `${PATH} builds`);
    const items = page.map((b) => ({ ...b, app_id: app.id }));
    const reachedFrom = items.some((b) => isDay(buildDay(b)) && buildDay(b) < span.from);
    return { items, next: reachedFrom ? null : nextOffset(offset, page.length, BUILD_PAGE) };
  });
  return clipToSpan(builds, span, buildDay);
}

/**
 * The billing periods that overlap the window, newest first, back to the first one with no paid plan: one page per
 * period through the shared pager, so a walk past MAX_PERIODS fails (page_cap_hit) instead of stopping short.
 */
async function readPeriods(client: VendorClient, account: string, from: string, to: string): Promise<ExpoPeriod[]> {
  type Usage = { planCode?: string | null; totalCostCents?: number | null; usageCostCents?: number | null; usageCostAfterCreditCents?: number | null; recurringCostCents?: number | null };
  type Body = { account?: { byName?: { billingPeriod?: { start: string; end: string }; billingPeriodUsage?: Usage | null; usageMetrics?: { byBillingPeriod?: { planMetrics?: Metric[]; overageMetrics?: Metric[] } | null } } } };
  return client.pages<ExpoPeriod, string>("billingPeriod", async (date) => {
    const d = await graphql<Body>(client, PATH, "billingPeriod", PERIOD_Q, { n: account, d: date ?? `${to}T12:00:00.000Z` });
    const a = d.account?.byName;
    if (!a?.billingPeriod?.start) throw unexpectedShape(SOURCE, `${PATH} billingPeriod`);
    const u = a.billingPeriodUsage;
    if (!u) return { items: [], next: null }; // no paid plan in this period (and none before it)
    const m = a.usageMetrics?.byBillingPeriod;
    const period: ExpoPeriod = { start: a.billingPeriod.start, end: a.billingPeriod.end, planCode: u.planCode ?? null, totalCostCents: u.totalCostCents ?? null, usageCostCents: u.usageCostCents ?? null, usageCostAfterCreditCents: u.usageCostAfterCreditCents ?? null, recurringCostCents: u.recurringCostCents ?? null, planMetrics: m?.planMetrics ?? [], overageMetrics: m?.overageMetrics ?? [] };
    const earlier = a.billingPeriod.start.slice(0, 10) <= from ? null : new Date(Date.parse(a.billingPeriod.start) - 1000).toISOString();
    return { items: [period], next: earlier };
  }, MAX_PERIODS);
}

/**
 * The vendor read: projects and the billing periods that overlap the window (metadata), then each project's builds in
 * the window through the shared read loop (one span: the window; builds with no readable day are counted).
 */
export async function fetchExpo(ctx: CollectContext<ExpoOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const client = expoClient(ctx);
  const apps = await readApps(client, ctx.options.account);
  const t1 = Date.now();
  const periods = await readPeriods(client, ctx.options.account, ctx.window.from, ctx.window.to);
  ctx.log({ event: "expo_periods_read", periods: periods.length, plans: [...new Set(periods.map((p) => p.planCode))], ms: Date.now() - t1 });
  return readSpans<ExpoBuild>(ctx, {
    source: SOURCE,
    kind: EXPO_KINDS.build,
    spans: [{ from: ctx.window.from, to: ctx.window.to }],
    read: async (span) => {
      const builds: ExpoBuild[] = [];
      for (const app of apps) {
        const t0 = Date.now();
        const got = await readBuilds(client, app, span);
        append(builds, got);
        ctx.log({ event: "expo_builds_read", project: app.fullName, from: span.from, to: span.to, builds: got.length, ms: Date.now() - t0 });
      }
      return { rows: builds, log: { projects: apps.length } };
    },
    dayOf: buildDay,
    records: (rows) => entityRecords(EXPO_KINDS.build, rows, (b) => b.id, buildDay),
    meta: [...entityRecords(EXPO_KINDS.app, apps, (a) => a.id), ...entityRecords(EXPO_KINDS.period, periods, (p) => p.start)],
    log: (rows) => ({ projects: apps.length, builds: rows.length, periods: periods.length }),
    started,
  });
}

const TITLE: Record<string, string> = { IOS: "iOS", ANDROID: "Android" };
const resourceClass = (b: ExpoBuild) => (/large/i.test(b.resourceClassDisplayName ?? "") ? "LARGE" : "MEDIUM");
/** A build the fee applies to: it ran (finished or errored), at a charged priority, and was not waived. */
const charged = (b: ExpoBuild, priorities: string[]) => (b.status === "FINISHED" || b.status === "ERRORED") && !b.isWaived && priorities.includes(b.priority ?? "");
const buildCredit = (p: ExpoPeriod) => (p.planMetrics.find((m) => m.service === "BUILDS" && m.serviceMetric === "BUILDS")?.limit ?? 0) / 100;
const metricName = (m: string) => m.toLowerCase().replace(/_/g, " ");

/**
 * The build dollars the API reports for a period, after the plan's credit: the BUILDS overage's total cost, else the
 * usage cost after credit less every other service's overage. Null: the API gives neither (the fee is the fallback).
 */
export function apiBuildCost(p: ExpoPeriod): number | null {
  const builds = p.overageMetrics.filter((m) => m.service === "BUILDS" && typeof m.totalCost === "number");
  if (builds.length) return builds.reduce((t, m) => t + (m.totalCost ?? 0), 0) / 100;
  const after = fromCents(p.usageCostAfterCreditCents);
  if (after == null) return null;
  const other = p.overageMetrics.filter((m) => m.service !== "BUILDS").reduce((t, m) => t + (m.totalCost ?? 0), 0) / 100;
  return Math.max(0, after - other);
}

/** Builds, plan fees and overage -> facts at project > type > what, for days in [from, to] (`today`: the open period's last day so far). */
export function expoFacts(apps: ExpoApp[], builds: ExpoBuild[], periods: ExpoPeriod[], o: Pick<ExpoOptions, "service" | "account" | "build_prices" | "charged_priorities">, from: string, to: string, today = to): { facts: FactInput[]; unpriced: string[]; checks: { period: string; priced_after_credit: number; api_after_credit: number | null }[]; fallback: number } {
  const merged = new FactRows(null);
  const unpriced = new Set<string>();
  const prices = { ...DEFAULT_BUILD_PRICES, ...o.build_prices };
  const names = new Map(apps.map((a) => [a.id, a.fullName]));
  const account: ContributorRef = { kind: "account", id: `account:${o.account}`, name: `Account (@${o.account})` };
  const ordered = [...periods].sort((x, y) => x.start.localeCompare(y.start));
  const periodOf = (iso: string) => ordered.find((p) => iso >= p.start && iso < p.end) ?? null;
  const creditLeft = new Map(ordered.map((p) => [p.start, buildCredit(p)]));
  const afterCredit = new Map<string, number>();
  const feeTotal = new Map<string, number>();
  const charges: { b: ExpoBuild; day: string; key: string; fee: number; credit: number; period: ExpoPeriod | null }[] = [];
  for (const b of [...builds].sort((x, y) => (x.createdAt ?? "").localeCompare(y.createdAt ?? "") || x.id.localeCompare(y.id))) {
    const day = buildDay(b);
    if (!isDay(day) || !charged(b, o.charged_priorities)) continue;
    const key = `${b.platform ?? "?"}:${resourceClass(b)}`;
    const fee = prices[key];
    if (fee == null) {
      unpriced.add(key);
      continue;
    }
    const p = periodOf(b.createdAt ?? "");
    const left = p ? (creditLeft.get(p.start) ?? 0) : 0;
    const credit = Math.min(fee, left);
    if (p) {
      creditLeft.set(p.start, left - credit);
      afterCredit.set(p.start, (afterCredit.get(p.start) ?? 0) + fee - credit);
      feeTotal.set(p.start, (feeTotal.get(p.start) ?? 0) + fee);
    }
    charges.push({ b, day, key, fee, credit, period: p });
  }
  // Each build's dollars: its share of the API's build cost for the period (allocate.split: whole cents that add up to
  // it), by fee after credit (by fee when the credit covered them all); the fee less credit itself when the API reports
  // no cost for the period, or the build has none.
  let fallback = 0;
  const netOf = new Map<(typeof charges)[number], number>();
  for (const p of ordered) {
    const api = apiBuildCost(p);
    const mine = charges.filter((c) => c.period === p);
    if (api == null || !mine.length) continue;
    const owed = afterCredit.get(p.start) ?? 0;
    for (const x of split(api, mine.map((c) => ({ key: c, weight: owed > 0 ? c.fee - c.credit : c.fee })))) netOf.set(x.key, x.amount);
  }
  for (const c of charges) {
    const { b, day, key, fee, credit } = c;
    const net = netOf.get(c) ?? fee - credit;
    if (!netOf.has(c)) fallback += fee - credit;
    if (day < from || day > to) continue;
    const what = `${TITLE[b.platform ?? ""] ?? b.platform} ${resourceClass(b).toLowerCase()}`;
    const path: ContributorRef[] = [
      { kind: "project", id: b.app_id, name: names.get(b.app_id) ?? b.app_id },
      { kind: "sku", id: "builds", name: "Builds" },
      { kind: "other", id: key, name: what },
    ];
    merged.add(pathKey(day, path), fact({ service: o.service, date: day, path, net, list: fee, discount: fee - net, quantity: 1, unit: "build" }));
  }
  // A period's figures that have no build or day of their own (allocate.overDays, by time): the plan fee over the whole
  // period it pays for; the overage and an unsplit build cost (both the period so far) over its days through today.
  const endOfToday = `${addDays(today, 1)}T00:00:00.000Z`;
  const overPeriod = (p: ExpoPeriod, usd: number, path: ContributorRef[], soFar: boolean, quantity: number | null = null) => {
    const until = soFar && endOfToday < p.end ? endOfToday : p.end;
    if (!(until > p.start)) return;
    for (const d of overDays(usd, p.start, until)) {
      if (d.day < from || d.day > to) continue;
      merged.add(pathKey(d.day, path), fact({ service: o.service, date: d.day, path, net: d.amount, quantity: quantity == null ? null : quantity * d.share }));
    }
  };
  // A period's API build cost is booked in full, whatever the builds' priority: with no charged build to split it over,
  // it is split over the period's other builds by fee, and with none priced it is one account line over its days.
  for (const p of ordered) {
    const api = apiBuildCost(p);
    if (!api || charges.some((c) => c.period === p)) continue;
    const others = builds.filter((b) => (b.status === "FINISHED" || b.status === "ERRORED") && !b.isWaived && isDay(buildDay(b)) && (b.createdAt ?? "") >= p.start && (b.createdAt ?? "") < p.end && prices[`${b.platform ?? "?"}:${resourceClass(b)}`] != null);
    if (others.length) {
      for (const { key: b, amount: net } of split(api, others.map((b) => ({ key: b, weight: prices[`${b.platform ?? "?"}:${resourceClass(b)}`] })))) {
        const day = buildDay(b);
        if (day < from || day > to) continue;
        const key = `${b.platform ?? "?"}:${resourceClass(b)}`;
        const path: ContributorRef[] = [
          { kind: "project", id: b.app_id, name: names.get(b.app_id) ?? b.app_id },
          { kind: "sku", id: "builds", name: "Builds" },
          { kind: "other", id: key, name: `${TITLE[b.platform ?? ""] ?? b.platform} ${resourceClass(b).toLowerCase()}` },
        ];
        merged.add(pathKey(day, path), fact({ service: o.service, date: day, path, net, quantity: 1, unit: "build" }));
      }
      continue;
    }
    overPeriod(p, api, [account, { kind: "sku", id: "builds", name: "Builds" }, { kind: "other", id: "not-split", name: "Builds (not split)" }], true);
  }
  for (const p of ordered) {
    const fee = fromCents(p.recurringCostCents) ?? 0;
    if (fee > 0) overPeriod(p, fee, [account, { kind: "sku", id: "plan", name: "Plan" }, { kind: "other", id: p.planCode ?? "plan", name: p.planCode ?? "plan" }], false);
    for (const m of p.overageMetrics) {
      if (m.service === "BUILDS" || !m.totalCost) continue; // builds are booked per build above
      const usd = (m.totalCost ?? 0) / 100;
      const path: ContributorRef[] = [account, { kind: "sku", id: (m.service ?? "other").toLowerCase(), name: m.service === "UPDATES" ? "Updates" : metricName(m.service ?? "other") }, { kind: "other", id: m.serviceMetric ?? "metric", name: metricName(m.serviceMetric ?? "metric") }];
      overPeriod(p, usd, path, true, m.value ?? null);
    }
  }
  const checks = ordered.map((p) => ({ period: `${p.start.slice(0, 10)}..${p.end.slice(0, 10)}`, priced_after_credit: Math.round((afterCredit.get(p.start) ?? 0) * 100) / 100, api_after_credit: fromCents(p.usageCostAfterCreditCents) }));
  return { facts: merged.result(nonZeroNetOrList).facts, unpriced: [...unpriced].sort(), checks, fallback: Math.round(fallback * 100) / 100 };
}

/** Stored projects, builds and billing periods -> facts. No vendor call. */
export function deriveExpo(records: RawRecord[], ctx: DeriveContext<ExpoOptions>): CollectOutput {
  const apps = payloads<ExpoApp>(records, EXPO_KINDS.app);
  const builds = payloads<ExpoBuild>(records, EXPO_KINDS.build);
  const periods = payloads<ExpoPeriod>(records, EXPO_KINDS.period);
  const r = expoFacts(apps, builds, periods, ctx.options, ctx.window.from, ctx.window.to, isoDay(ctx.now));
  if (r.unpriced.length) ctx.log({ event: "expo_unpriced", builds: r.unpriced });
  for (const c of r.checks) ctx.log({ event: "expo_period_check", ...c });
  if (r.fallback) ctx.log({ event: "expo_fee_fallback", usd: r.fallback, reason: "builds in periods whose API reports no build cost, booked at the published per-build fee" });
  return derived(ctx, "expo_derived", { facts: r.facts, unreadable: 0 }, { builds: builds.length, periods: periods.length });
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectExpo = viaRaw(fetchExpo, deriveExpo);

const optionsSchema = object({
  service: string({ default: DEFAULT_SERVICE }),
  account: string({ pattern: /^[a-z0-9][a-z0-9_-]*$/, hint: "the Expo organization name" }),
  build_prices: record(number({ min: 0 })),
  charged_priorities: list(string(), { default: ["HIGH"] }),
  auth: object({ token_env: envName("EXPO_TOKEN") }),
});

/** Expo: builds per project in the build cost the API reports, plan fees and overage per billing period (EAS GraphQL API). */
export const expo: Connector<ExpoOptions> = {
  describe: {
    type: "expo",
    vendor: "expo",
    name: "Expo",
    defaultCategory: "hosting",
    costType: "metered",
    kinds: ["project", "account", "sku", "other"],
    credentials: [
      {
        option: "token_env",
        what: "Robot access token",
        scope: "access token of a robot user with the Viewer role (VIEW permission) in the one organization",
        readOnly: true,
        required: true,
      },
    ],
    everyHours: 6,
    settleDays: 1,
    rereadDays: 3,
    lookback: { days: 3 },
    // Build dollars from the API's build cost (2); a period's plan fee and overage spread over its days (3): rebuild the
    // stored history once, from the raw store.
    deriveVersion: 3,
    // The open period's overage and build cost grow through it, and its builds' shares move: every derive rebooks the
    // last period (a month and a day) whole.
    rederiveDays: 32,
    // https://docs.expo.dev/eas/ : billing periods are read one by one (MAX_PERIODS), so a read never starts earlier.
    history: vendorHistory(HISTORY_DAYS),
    onePerType: true,
  },
  options: optionsSchema as Connector<ExpoOptions>["options"],
  serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
  fetch: fetchExpo,
  derive: deriveExpo,
  collect: collectExpo,
};

