import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { cloudflare, type CloudflareOptions } from "../src/connectors/cloudflare/index.ts";
import { expo, type ExpoOptions } from "../src/connectors/expo/index.ts";
import { invoiceChecks, railway, RAILWAY_USAGE_CONCURRENCY, railwaySpans, railwayTiming, type RailwayInvoice, type RailwayOptions, type RailwayUsage } from "../src/connectors/railway/index.ts";
import * as ReadLoop from "../src/connectors/read-loop.ts";
import type { CollectContext, FactInput } from "../src/connectors/types.ts";
import { connect, lastRuns, loadFacts, loadServices, migrate, type Db } from "../src/db.ts";
import { ApiError } from "../src/http.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { rederive } from "../src/spend/derive.ts";
import { formatDigest } from "../src/spend/messages.ts";
import { collectOnce } from "../src/spend/run.ts";
import { buildSeries, countsTowardTotal } from "../src/spend/series.ts";
import type { FetchLike } from "../src/types.ts";
import { fixture, refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The Railway (GraphQL usage per project, service and environment, priced at the published rates), Cloudflare (account
 * invoices attributed to zone and product, pay-as-you-go FOCUS rows) and Expo (builds priced per build, plan fee and
 * overage per billing period) connectors, against synthetic fixtures shaped like the live responses. None is a spend
 * source: the Brex charges stay the spend and these are each service's breakdown.
 */

type Json = Record<string, unknown>;
interface Call {
  url: string;
  headers: Record<string, string>;
  body: Json | null;
}

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const missing = { ok: false, status: 404, json: async () => ({}) };

/** Railway usage rows for one project query (the same every day): what a day of p-web looks like. */
const WEB_DAY = [
  { measurement: "CPU_USAGE", value: 43_200, tags: { serviceId: "s-api", environmentId: "e-prod" } },
  { measurement: "MEMORY_USAGE_GB", value: 4_320, tags: { serviceId: "s-api", environmentId: "e-prod" } },
  { measurement: "DISK_USAGE_GB", value: 43_200, tags: { serviceId: "s-pg", environmentId: "e-prod" } },
  { measurement: "NETWORK_TX_GB", value: 2, tags: { serviceId: "s-old", environmentId: "e-stg" } },
  { measurement: "BACKUP_USAGE_GB", value: 0, tags: { serviceId: "s-pg", environmentId: "e-prod" } },
];
/** Workspace-wide by project: p-web used things, p-gone is a deleted project, p-idle used nothing. */
const BY_PROJECT = [
  { measurement: "CPU_USAGE", value: 43_200, tags: { projectId: "p-web" } },
  { measurement: "MEMORY_USAGE_GB", value: 43_200, tags: { projectId: "p-gone" } },
  { measurement: "CPU_USAGE", value: 0, tags: { projectId: "p-idle" } },
];

/** Expo billing periods by the date asked: Dec (paid plan, $5 build credit, updates overage), Nov (free), before: none. */
function expoPeriod(date: string): Json {
  const period = (start: string, end: string, usage: Json | null, metrics: Json | null) => ({ data: { account: { byName: { billingPeriod: { start, end }, billingPeriodUsage: usage, usageMetrics: { byBillingPeriod: metrics } } } } });
  if (date >= "2026-12-02T22:28:56.000Z")
    return period(
      "2026-12-02T22:28:56.000Z",
      "2027-01-02T22:28:56.000Z",
      { planCode: "production_plus", totalCostCents: 20550, usageCostCents: 700, usageCostAfterCreditCents: 200, recurringCostCents: 19900 },
      {
        planMetrics: [{ service: "BUILDS", serviceMetric: "BUILDS", value: 700, limit: 500 }, { service: "UPDATES", serviceMetric: "UNIQUE_UPDATERS", value: 50_700, limit: 50_000 }],
        overageMetrics: [{ service: "BUILDS", serviceMetric: "BUILDS", value: 1, totalCost: 200 }, { service: "UPDATES", serviceMetric: "UNIQUE_UPDATERS", value: 700, totalCost: 350 }],
      },
    );
  if (date >= "2026-11-02T22:28:56.000Z") return period("2026-11-02T22:28:56.000Z", "2026-12-02T22:28:56.000Z", { planCode: "free", totalCostCents: 0, usageCostCents: 0, usageCostAfterCreditCents: 0, recurringCostCents: 0 }, { planMetrics: [], overageMetrics: [] });
  return period("2026-10-02T22:28:56.000Z", "2026-11-02T22:28:56.000Z", null, null);
}

/** An Expo billing period that is a paid calendar month, for any date (every month back to 2020 is paid). */
function paidEveryMonth(date: string): Json {
  const start = `${date.slice(0, 7)}-01T00:00:00.000Z`;
  const end = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 1)).toISOString();
  return { data: { account: { byName: { billingPeriod: { start, end }, billingPeriodUsage: { planCode: "production", totalCostCents: 0, usageCostCents: 0, usageCostAfterCreditCents: 0, recurringCostCents: 0 }, usageMetrics: { byBillingPeriod: { planMetrics: [], overageMetrics: [] } } } } } };
}

function fakeVendors(calls: Call[], extra?: (u: URL, body: Json | null) => unknown): FetchLike {
  return async (url, init) => {
    const u = new URL(url);
    const body = init?.body ? (JSON.parse(init.body) as Json) : null;
    calls.push({ url, headers: init?.headers ?? {}, body });
    const x = extra?.(u, body);
    if (x !== undefined) return ok(x);
    const q = String(body?.query ?? "");
    const v = (body?.variables ?? {}) as Json;
    if (u.host === "backboard.railway.com") {
      if (q.includes("projects(")) return ok(fixture("railway-projects.json"));
      if (q.includes("workspace(")) return ok(fixture("railway-invoices.json"));
      if (q.includes("usage(") && JSON.stringify(v.g) === '["PROJECT_ID","SERVICE_ID"]') return ok({ data: { usage: WEB_DAY.map((r) => ({ ...r, tags: { projectId: "p-web", serviceId: r.tags.serviceId } })) } });
      if (q.includes("usage(") && JSON.stringify(v.g) === '["PROJECT_ID"]') return ok({ data: { usage: BY_PROJECT } });
      if (q.includes("usage(") && v.p === "p-web") return ok({ data: { usage: WEB_DAY } });
      if (q.includes("usage(")) return ok({ errors: [{ message: "Project not found" }], data: null });
    }
    if (u.host === "api.cloudflare.com") {
      if (u.pathname.endsWith("/subscriptions")) return ok(fixture("cloudflare-subscriptions.json"));
      if (u.pathname.endsWith("/billing/history")) return ok(fixture("cloudflare-billing-history.json"));
      if (u.pathname.endsWith("/billable-usage")) return ok(u.searchParams.get("from")! <= "2026-11-20" && u.searchParams.get("to")! >= "2026-11-20" ? fixture("cloudflare-billable-usage.json") : { success: true, errors: [], messages: [], result: [] });
    }
    if (u.host === "api.expo.dev") {
      if (q.includes("appsPaginated")) return ok(fixture("expo-apps.json"));
      if (q.includes("builds(")) return ok(fixture("expo-builds.json"));
      if (q.includes("billingPeriod(")) return ok(expoPeriod(String(v.d)));
    }
    return missing;
  };
}

const R_OPTIONS: RailwayOptions = { service: "railway", workspace_id: "019072d5-0000-0000-0000-000000000001", prices: {}, invoice_items: { prod_plan: "Pro plan", prod_topup: "Committed spend top-up" }, daily_days: 7, backfill_months_per_run: 6, auth: { token_env: "RAILWAY_USAGE_TOKEN" } };
const C_OPTIONS: CloudflareOptions = { service: "cloudflare", account_id: "0123456789abcdef0123456789abcdef", match_seconds: 120, auth: { token_env: "CLOUDFLARE_API_TOKEN" } };
const E_OPTIONS: ExpoOptions = { service: "expo", account: "acme", build_prices: {}, charged_priorities: ["HIGH"], auth: { token_env: "EXPO_TOKEN" } };

function ctx<O>(options: O, fetchImpl: FetchLike, logs: Json[], from: string, to: string, now: string): CollectContext<O> {
  return { id: "x", options, secrets: { token_env: "placeholder-token" }, window: { from, to, backfill: false }, now: new Date(now), fetchImpl, log: (m) => logs.push(m) };
}

const line = (f: FactInput) => `${f.date} ${f.kind} ${f.basis} ${f.path.map((p) => p.name).join(" > ")} net ${f.net.toFixed(2)} list ${f.list.toFixed(2)}${f.quantity != null ? ` qty ${f.quantity}` : ""}`;
/** A usage query's [s, e) overlaps the calendar month `ym` (YYYY-MM): a fake whose project fails that whole month. */
const inMonth = (v: Json, ym: string) => String(v.s) < `${ym}-32` && String(v.e) > `${ym}-01T00:00:00.000Z`;
const total = (facts: FactInput[]) => Math.round(facts.reduce((t, f) => t + f.net, 0) * 100) / 100;

describe("railway usage connector", () => {
  it("reads the last week day by day and older days a calendar month per span", () => {
    assert.deepEqual(railwaySpans("2026-10-20", "2026-12-12", "2026-12-12", 7), [
      { from: "2026-10-20", to: "2026-10-31" },
      { from: "2026-11-01", to: "2026-11-30" },
      { from: "2026-12-01", to: "2026-12-04" },
      ...["05", "06", "07", "08", "09", "10", "11", "12"].map((d) => ({ from: `2026-12-${d}`, to: `2026-12-${d}` })),
    ]);
    // An incremental window inside the daily range is all days.
    assert.deepEqual(railwaySpans("2026-12-10", "2026-12-12", "2026-12-12", 7).length, 3);
  });

  it("books each project's usage per service and environment, keeps a deleted project whole, and books the invoice's plan, top-up and usage", async () => {
    const calls: Call[] = [];
    const logs: Json[] = [];
    const out = await railway.collect!(ctx(R_OPTIONS, fakeVendors(calls), logs, "2026-11-13", "2026-11-13", "2026-11-14T20:00:00Z"));
    assert.equal(calls[0].headers.Authorization, "Bearer placeholder-token");
    // Only read queries; the deleted and the idle projects are never queried by id. Nov 13 holds a period boundary
    // (23:09 UTC): the day is read in two parts.
    assert.ok(calls.every((c) => !/mutation/i.test(String(c.body?.query))));
    assert.deepEqual(calls.filter((c) => c.body?.variables && (c.body.variables as Json).p).map((c) => (c.body!.variables as Json).p), ["p-web", "p-web"]);
    assert.deepEqual(out.facts.map(line).sort(), [
      // The flat lines are spread over their invoice's period (Oct 13 23:09 to Nov 13 23:09 UTC): Nov 13 holds its share.
      "2026-11-13 usage invoice Workspace (plan and commitment) > Committed spend top-up net 5.09 list 5.09",
      "2026-11-13 usage invoice Workspace (plan and commitment) > Pro plan net 0.62 list 0.62",
      // Nov 13 is read in two parts (the fake answers each with a whole day's usage). The part before 23:09 UTC is the
      // closed period's (Oct 13 to Nov 13): its usage dollars, the $2,000 total less the $183.54 of flat lines, are split
      // over it. The part after is the open period's, with no current figure: at the rates ($31.25).
      "2026-11-13 usage usage p-gone (deleted) > (no service) > (no environment) > Memory net 591.27 list 591.27 qty 86400",
      "2026-11-13 usage usage website > Postgres > production > Volume storage net 8.87 list 8.87 qty 86400",
      "2026-11-13 usage usage website > api > production > Memory net 59.13 list 59.13 qty 8640",
      "2026-11-13 usage usage website > api > production > vCPU net 1182.53 list 1182.53 qty 86400",
      "2026-11-13 usage usage website > s-old (deleted) > staging > Network egress net 5.91 list 5.91 qty 4",
    ]);
    assert.equal(out.unreadable, 0);
    assert.ok(logs.some((l) => l.event === "railway_meta_read" && l.projects === 2 && l.invoices === 2));
    assert.ok(logs.some((l) => l.event === "railway_cost_read" && l.projects === 2 && l.deleted_projects === 1));
    assert.ok(logs.some((l) => l.event === "railway_derived" && l.facts === 7 && l.net === 1853.42 && l.estimated === 31.25));
  });

it("checks an invoice's metered lines against the priced usage only when every day of its period was read day by day", () => {
  const u = (day: string, to: string, measurement: string, value: number): RailwayUsage => ({ day, to, project_id: "p", service_id: "s", environment_id: "e", measurement, value });
  const inv = (start: string, end: string, usd: number): RailwayInvoice => ({ invoiceId: start, periodStart: `${start}T23:09:58.000Z`, periodEnd: `${end}T23:09:58.000Z`, total: null, status: "paid", spendCommitmentPrepayment: false, items: [{ productId: "m", priceDollars: 1e-6, quantity: usd * 1e6 }, { productId: "plan", priceDollars: 20, quantity: 1 }] });
  const usage = [u("2026-11-13", "2026-11-13", "CPU_USAGE", 43_200), u("2026-11-14", "2026-11-14", "MEMORY_USAGE_GB", 43_200), u("2026-10-01", "2026-10-31", "CPU_USAGE", 43_200)];
  assert.deepEqual(invoiceChecks(usage, [inv("2026-11-13", "2026-11-15", 30), inv("2026-10-13", "2026-11-13", 999)], {}), [{ period: "2026-11-13..2026-11-15", invoice_usage: 30, priced: 30 }]);
});

  /** Projects p-web, p-bad and p-two, all active in the span. `usage(p)` answers each project query. */
  const threeProjects = (usage: (p: string) => unknown) => (u: URL, b: Json | null): unknown => {
    if (u.host !== "backboard.railway.com") return undefined;
    const q = String(b?.query ?? "");
    const v = (b?.variables ?? {}) as Json;
    const node = (id: string, name: string) => ({ node: { id, name, services: { edges: [{ node: { id: "s-api", name: "api" } }] }, environments: { edges: [{ node: { id: "e-prod", name: "production" } }] } } });
    if (q.includes("projects(")) return { data: { projects: { pageInfo: { hasNextPage: false }, edges: [node("p-web", "website"), node("p-bad", "broken"), node("p-two", "second")] } } };
    if (q.includes("usage(") && JSON.stringify(v.g) === '["PROJECT_ID"]')
      return { data: { usage: ["p-web", "p-bad", "p-two"].map((p) => ({ measurement: "CPU_USAGE", value: 43_200, tags: { projectId: p } })) } };
    if (q.includes("usage(")) return usage(String(v.p));
    return undefined;
  };
  const projectDay = (service: string) => ({ data: { usage: [{ measurement: "CPU_USAGE", value: 43_200, tags: { serviceId: service, environmentId: "e-prod" } }] } });
  const problem = { errors: [{ message: "Problem processing request" }], data: null };

  it("one project's failed usage query is a gap, not a failed read: the other projects are kept and the gap is reported", async () => {
    const logs: Json[] = [];
    const f = fakeVendors([], threeProjects((p) => (p === "p-bad" ? problem : projectDay("s-api"))));
    const out = await railway.fetch!(ctx(R_OPTIONS, f, logs, "2026-11-13", "2026-11-13", "2026-11-14T20:00:00Z"));
    assert.deepEqual(out.gaps, [{ from: "2026-11-13", to: "2026-11-13", what: "project broken", error: "railway /graphql/v2 usage failed (HTTP 200): Problem processing request", retry: true, persistentRetryHours: 24 }]);
    const usage = out.records.filter((r) => r.kind === "railway.usage").map((r) => r.key).sort();
    // Nothing for the failed project: a record a good read stored for it stays as it is (no stand-in that would replace it).
    // Two parts of Nov 13 per project (a period boundary at 23:09 UTC); one gap for p-bad's two failed parts.
    assert.deepEqual(usage, ["2026-11-13|2026-11-13|p-two", "2026-11-13|2026-11-13|p-two|2026-11-13T23:09:58.000Z", "2026-11-13|2026-11-13|p-web", "2026-11-13|2026-11-13|p-web|2026-11-13T23:09:58.000Z"]);
    assert.ok(logs.some((l) => l.event === "railway_usage_gap" && l.project === "p-bad" && l.from === "2026-11-13" && /Problem processing request/.test(String(l.error))));
    const facts = (await railway.collect!(ctx(R_OPTIONS, f, [], "2026-11-13", "2026-11-13", "2026-11-14T20:00:00Z"))).facts.map(line).sort();
    assert.deepEqual(facts.filter((x) => x.includes("vCPU")).map((x) => x.split(" > ")[0].split(" ").at(-1)), ["second", "website"]);
  });

  it("the read fails when every project's usage query fails, or the workspace usage query fails", async () => {
    const all = fakeVendors([], threeProjects(() => problem));
    await assert.rejects(railway.fetch!(ctx(R_OPTIONS, all, [], "2026-11-13", "2026-11-13", "2026-11-14T20:00:00Z")), (e: unknown) => e instanceof ApiError && /Problem processing request/.test(e.message));
    const ws = fakeVendors([], (u, b) => (u.host === "backboard.railway.com" && JSON.stringify((b?.variables as Json | undefined)?.g) === '["PROJECT_ID"]' ? problem : threeProjects(() => projectDay("s-api"))(u, b)));
    await assert.rejects(railway.fetch!(ctx(R_OPTIONS, ws, [], "2026-11-13", "2026-11-13", "2026-11-14T20:00:00Z")), (e: unknown) => e instanceof ApiError && /Problem processing request/.test(e.message));
  });

  it("a project query refused for auth (HTTP 401/403, or GraphQL Not Authorized) fails the read, never a gap", async () => {
    const notAuthorized = fakeVendors([], threeProjects((p) => (p === "p-bad" ? { errors: [{ message: "Not Authorized" }], data: null } : projectDay("s-api"))));
    await assert.rejects(railway.fetch!(ctx(R_OPTIONS, notAuthorized, [], "2026-11-13", "2026-11-13", "2026-11-14T20:00:00Z")), (e: unknown) => e instanceof ApiError && /usage failed \(HTTP 200\): Not Authorized/.test(e.message));
    for (const status of [401, 403]) {
      const inner = fakeVendors([], threeProjects(() => projectDay("s-api")));
      const f: FetchLike = async (url, init) => {
        const v = ((init?.body ? JSON.parse(init.body) : {}) as Json).variables as Json | undefined;
        if (v?.p === "p-bad") return { ok: false, status, json: async () => ({}) };
        return inner(url, init);
      };
      await assert.rejects(railway.fetch!(ctx(R_OPTIONS, f, [], "2026-11-13", "2026-11-13", "2026-11-14T20:00:00Z")), (e: unknown) => e instanceof ApiError && e.status === status, `HTTP ${status}`);
    }
  });

  it(`never has more than ${RAILWAY_USAGE_CONCURRENCY} usage queries in flight (Railway refuses more than 16 per client)`, async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `p-${String(i).padStart(2, "0")}`);
    let inFlight = 0;
    let peak = 0;
    const f: FetchLike = async (url, init) => {
      const b = init?.body ? (JSON.parse(init.body) as Json) : null;
      const q = String(b?.query ?? "");
      const v = (b?.variables ?? {}) as Json;
      if (q.includes("projects(")) return ok({ data: { projects: { pageInfo: { hasNextPage: false }, edges: ids.map((id) => ({ node: { id, name: id, services: { edges: [] }, environments: { edges: [] } } })) } } });
      if (q.includes("workspace(")) return ok({ data: { workspace: { customer: { invoices: [] } } } });
      if (!q.includes("usage(")) return missing;
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        // A fake server that refuses a query over the limit, like Railway's concurrency error.
        if (inFlight > RAILWAY_USAGE_CONCURRENCY) return ok({ errors: [{ message: `Too many usage queries are running at once. Limit: ${RAILWAY_USAGE_CONCURRENCY}` }], data: null });
        await new Promise((r) => setTimeout(r, 5));
        if (JSON.stringify(v.g) === '["PROJECT_ID"]') return ok({ data: { usage: ids.map((p) => ({ measurement: "CPU_USAGE", value: 1, tags: { projectId: p } })) } });
        return ok({ data: { usage: [{ measurement: "CPU_USAGE", value: 1, tags: { serviceId: "s", environmentId: "e" } }] } });
      } finally {
        inFlight--;
      }
    };
    const out = await railway.fetch!(ctx({ ...R_OPTIONS, daily_days: 60 }, f, [], "2026-11-13", "2026-11-13", "2026-12-14T20:00:00Z"));
    assert.deepEqual(out.gaps ?? [], []);
    assert.ok(peak <= RAILWAY_USAGE_CONCURRENCY, `peak ${peak}`);
    assert.equal(out.records.filter((r) => r.kind === "railway.usage").length, 20);
  });

  it("a GraphQL error is a failed read, never no rows", async () => {
    const f = fakeVendors([], (u, b) => (u.host === "backboard.railway.com" && String(b?.query).includes("projects(") ? { errors: [{ message: "Not Authorized" }], data: null } : undefined));
    await assert.rejects(railway.fetch!(ctx(R_OPTIONS, f, [], "2026-11-13", "2026-11-13", "2026-11-14T20:00:00Z")), (e: unknown) => e instanceof ApiError && /projects failed \(HTTP 200\): Not Authorized/.test(e.message));
  });
});

describe("cloudflare billing connector", () => {
  it("attributes each invoice to the subscription it bought or renewed, keeps Registrar charges as one line, and adds pay-as-you-go rows", async () => {
    const calls: Call[] = [];
    const logs: Json[] = [];
    const out = await cloudflare.collect!(ctx(C_OPTIONS, fakeVendors(calls), logs, "2026-11-01", "2026-11-30", "2026-12-01T20:00:00Z"));
    assert.equal(calls[0].headers.Authorization, "Bearer placeholder-token");
    const subscription = (f: { path: { id: string }[] }) => ["z-a", "z-b", "z-c"].includes(f.path[0].id) && f.path.length === 2;
    assert.deepEqual(out.facts.filter((f) => !subscription(f)).map(line).sort(), [
      "2026-11-09 usage invoice Account (no zone) > Registrar and other charges net 171.17 list 171.17",
      "2026-11-20 usage usage Account (no zone) > Workers > Workers Standard requests net 1.25 list 1.25 qty 5000000",
      "2026-11-20 usage usage alpha.test > R2 > R2 storage net 0.75 list 0.75 qty 50",
      "2026-11-25 refund invoice Account (no zone) > Registrar and other charges net -5.00 list -5.00",
    ]);
    // Each subscription invoice is spread over the period it pays for. The renewal on the 19th: the two subscriptions
    // that renew then and existed before it, split by price ($10 + $25), over Nov 19 to Dec 19. Two subscriptions were
    // bought minutes apart on the 21st: each invoice is the one created seconds after it, over Nov 21 to the next
    // renewal (Dec 19). November holds its days' share.
    const sub = (zone: string, plan: string) => out.facts.filter((f) => f.path[0].id === zone && f.path[1].id === plan);
    const days = (xs: { date: string }[]) => [xs[0]?.date, xs.at(-1)?.date, xs.length];
    assert.deepEqual(days(sub("z-b", "advanced_cert_manager")), ["2026-11-19", "2026-11-30", 12]);
    assert.deepEqual(days(sub("z-c", "pro")), ["2026-11-19", "2026-11-30", 12]);
    assert.deepEqual(days(sub("z-a", "pro")), ["2026-11-21", "2026-11-30", 10]);
    assert.deepEqual(days(sub("z-a", "advanced_cert_manager")), ["2026-11-21", "2026-11-30", 10]);
    // Over the whole periods the invoices add up: $35 + $21.80 + $10.88.
    const all = await cloudflare.collect!(ctx(C_OPTIONS, fakeVendors([]), [], "2026-11-01", "2026-12-31", "2027-01-01T20:00:00Z"));
    assert.equal(total(all.facts.filter(subscription)), 67.68);
    // The invoice without a date is counted; March is outside the window.
    assert.equal(out.unreadable, 1);
    assert.ok(logs.some((l) => l.event === "cloudflare_billing_read" && l.subscriptions === 5));
    assert.ok(logs.some((l) => l.event === "cloudflare_derived" && l.invoices_attributed === 3 && l.invoices_other === 3));
  });

  it("reads pay-as-you-go usage 31 days per request", async () => {
    const calls: Call[] = [];
    await cloudflare.fetch!(ctx(C_OPTIONS, fakeVendors(calls), [], "2026-10-01", "2026-12-12", "2026-12-12T20:00:00Z"));
    const spans = calls.filter((c) => c.url.includes("/billable-usage")).map((c) => `${new URL(c.url).searchParams.get("from")}..${new URL(c.url).searchParams.get("to")}`);
    assert.deepEqual(spans, ["2026-10-01..2026-10-31", "2026-11-01..2026-12-01", "2026-12-02..2026-12-12"]);
  });
});

describe("expo connector", () => {
  it("prices charged builds per project, takes the plan's build credit off in order, and books the plan and updates overage per period", async () => {
    const calls: Call[] = [];
    const logs: Json[] = [];
    const out = await expo.collect!(ctx(E_OPTIONS, fakeVendors(calls), logs, "2026-11-01", "2026-12-12", "2026-12-12T20:00:00Z"));
    assert.equal(calls[0].headers.Authorization, "Bearer placeholder-token");
    assert.deepEqual(out.facts.filter((f) => f.path[1].id === "builds").map(line).sort(), [
      // $5 of build credit: the Android ($1) and the iOS medium ($2) are covered, $2 of the iOS large's $4 is not.
      "2026-12-04 usage usage @acme/mobile > Builds > Android medium net 0.00 list 1.00 qty 1",
      "2026-12-04 usage usage @acme/mobile > Builds > iOS medium net 0.00 list 2.00 qty 1",
      "2026-12-06 usage usage @acme/mobile > Builds > iOS large net 2.00 list 4.00 qty 1",
    ]);
    // Not charged: the waived errored build, the canceled one, the normal-priority one; Oct 30 is before the window.
    assert.ok(logs.some((l) => l.event === "expo_builds_read" && l.builds === 6));
    assert.ok(logs.some((l) => l.event === "expo_periods_read" && l.periods === 2));
    // The priced builds after credit equal what the API says the period's usage costs after credit.
    assert.ok(logs.some((l) => l.event === "expo_period_check" && l.priced_after_credit === 2 && l.api_after_credit === 2));
    // The period (Dec 2 22:28:56 to Jan 2): the $199 plan fee over all its days, the updates overage so far ($3.50, 700
    // updaters) over its days through today (Dec 12).
    const plan = out.facts.filter((f) => f.path[1].id === "plan");
    assert.deepEqual([plan[0].date, plan.at(-1)!.date, plan.length], ["2026-12-02", "2026-12-12", 11]);
    const shareSoFar = (Date.parse("2026-12-13T00:00:00Z") - Date.parse("2026-12-02T22:28:56Z")) / (Date.parse("2027-01-02T22:28:56Z") - Date.parse("2026-12-02T22:28:56Z"));
    assert.ok(Math.abs(total(plan) - 199 * shareSoFar) < 0.05, String(total(plan)));
    const updates = out.facts.filter((f) => f.path[1].id === "updates");
    assert.deepEqual([updates[0].date, updates.at(-1)!.date, total(updates)], ["2026-12-02", "2026-12-12", 3.5]);
    assert.ok(Math.abs(updates.reduce((t, f) => t + (f.quantity ?? 0), 0) - 700) < 1e-9);
    // The whole period, once it is over: the plan fee in full.
    const later = await expo.collect!(ctx(E_OPTIONS, fakeVendors([]), [], "2026-11-01", "2027-01-03", "2027-01-03T20:00:00Z"));
    assert.equal(total(later.facts.filter((f) => f.path[1].id === "plan")), 199);
  });

  it("walks billing periods through the shared pager: past its cap the read fails (page_cap_hit), never a silent partial read", async () => {
    // Every month back to 2020 is a paid period: a window from 2020 needs more periods than the cap allows.
    const calls: Call[] = [];
    const logs: Json[] = [];
    const vendors = fakeVendors(calls, (u, body) => (u.host === "api.expo.dev" && String(body?.query ?? "").includes("billingPeriod(") ? paidEveryMonth(String((body?.variables as Json).d)) : undefined));
    await assert.rejects(expo.fetch!(ctx(E_OPTIONS, vendors, logs, "2020-01-01", "2026-12-12", "2026-12-12T20:00:00Z")), (e: unknown) => e instanceof ApiError && /more than 14 pages/.test(e.message));
    assert.ok(logs.some((l) => l.event === "page_cap_hit" && l.source === "expo" && l.what === "billingPeriod" && l.pages === 14));
    assert.equal(calls.filter((c) => String(c.body?.query ?? "").includes("billingPeriod(")).length, 14);
  });
});

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const URL_ = process.env.TEST_DATABASE_URL;

describe("railway, cloudflare and expo on Postgres: raw store, rederive, Brex stays the spend", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("stores raw records, keeps the vendor facts out of every total, rederives them unchanged, and opens no alert from them", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-11-01 }
connectors:
  railway: { type: railway, workspace_id: 019072d5-0000-0000-0000-000000000001, daily_days: 7, invoice_items: { prod_plan: Pro plan, prod_topup: Committed spend top-up }, auth: { token_env: TEST_RAILWAY } }
  cloudflare: { type: cloudflare, account_id: 0123456789abcdef0123456789abcdef, auth: { token_env: TEST_CF } }
  expo: { type: expo, account: acme, auth: { token_env: TEST_EXPO } }
  brex:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants:
      - { match: "^railway", service: railway }
      - { match: "^cloudflare", service: cloudflare }
      - { match: "^650 industries", service: expo }
services:
  railway: { name: Railway, vendor: railway, category: hosting, cost_type: card, primary_connector: brex }
  cloudflare: { name: Cloudflare, vendor: cloudflare, category: network-domains, cost_type: card, primary_connector: brex }
  expo: { name: Expo, vendor: expo, category: hosting, cost_type: card, primary_connector: brex }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const brex = (u: URL): Json | undefined => {
      if (u.host !== "api.brex.com") return undefined;
      if (u.pathname === "/v2/cards") return { items: [{ id: "card_ops", card_name: "Ops tools", status: "ACTIVE" }], next_cursor: null };
      if (u.pathname === "/v2/transactions/card/primary")
        return {
          items: [
            { id: "tx-r", card_id: "card_ops", description: "Railway", amount: { amount: 200000, currency: "USD" }, posted_at_date: "2026-11-05", type: "PURCHASE", merchant: { raw_descriptor: "RAILWAY", mcc: "7372" } },
            { id: "tx-c", card_id: "card_ops", description: "Cloudflare", amount: { amount: 17117, currency: "USD" }, posted_at_date: "2026-11-10", type: "PURCHASE", merchant: { raw_descriptor: "CLOUDFLARE", mcc: "7372" } },
            { id: "tx-e", card_id: "card_ops", description: "Expo", amount: { amount: 19900, currency: "USD" }, posted_at_date: "2026-12-03", type: "PURCHASE", merchant: { raw_descriptor: "650 INDUSTRIES (EXPO)", mcc: "7372" } },
          ],
          next_cursor: null,
        };
      if (u.pathname === "/v2/users" || u.pathname === "/v1/expenses") return { items: [], next_cursor: null };
      return undefined;
    };
    const outputs = new LogOutputs(() => {});
    const logs: Json[] = [];
    const env = { TEST_RAILWAY: "r", TEST_CF: "c", TEST_EXPO: "e", TEST_BREX: "b", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const now = new Date("2026-12-12T21:00:00Z");
    const s = await collectOnce({ config, db, env, now, fetchImpl: fakeVendors([], (u) => brex(u)), log: (m) => logs.push(m), outputs, notion: null });
    assert.deepEqual(Object.fromEntries(s.sources.map((x) => [x.connector, x.state])), { railway: "ok", cloudflare: "ok", expo: "ok", brex: "ok" });

    const raw = await db.query<{ connector: string; kind: string; n: string }>("select connector, kind, count(*) n from raw_record group by 1, 2 order by 1, 2");
    const kinds = raw.rows.filter((r) => r.connector !== "brex").map((r) => `${r.connector} ${r.kind}`);
    assert.deepEqual(kinds, ["cloudflare cloudflare.invoice", "cloudflare cloudflare.subscription", "cloudflare cloudflare.usage", "expo expo.app", "expo expo.build", "expo expo.period", "railway railway.invoice", "railway railway.project", "railway railway.usage"]);

    const services = new Map((await loadServices(db)).map((x) => [x.id, x]));
    const facts = await loadFacts(db, "2026-11-01");
    const sum = (svc: string, counted: boolean) => Math.round(facts.filter((f) => f.service === svc && countsTowardTotal(f, services.get(svc)) === counted).reduce((a, f) => a + f.net, 0) * 100) / 100;
    // Counted: the card charges only. The vendor facts are stored, and not counted.
    assert.equal(sum("railway", true), 2000);
    assert.equal(sum("cloudflare", true), 171.17);
    assert.equal(sum("expo", true), 199);
    assert.ok(sum("railway", false) > 0);
    // Booked through today (Dec 12): a subscription invoice and Expo's plan fee are spread over the periods they pay, and
    // the days after today are booked as the later collects reach them (the unit tests add those periods up whole).
    assert.equal(sum("cloudflare", false), 221.22);
    assert.equal(sum("expo", false), 70.1);

    // Rederive from the raw store: the same facts.
    const mine = (rows: typeof facts) => rows.filter((f) => ["railway", "cloudflare", "expo"].includes(f.connector)).map((f) => `${f.connector} ${f.day} ${f.net.toFixed(6)}`).sort();
    const before = mine(facts);
    await rederive({ config, db, log: () => {}, now });
    assert.deepEqual(mine(await loadFacts(db, "2026-11-01")), before);

    // The vendor facts open no alert: only counted spend feeds the checks.
    const alerts = await db.query<{ scope_key: string }>("select scope_key from alert");
    assert.deepEqual(alerts.rows.filter((r) => /railway|cloudflare|expo/.test(r.scope_key) && !/brex/.test(r.scope_key)), []);
  });

  it("a Railway project-month that fails is a gap: the run stays good, the gap is in the run and the digest, the read moves past it, and a later run reads that month again", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-11-01 }
connectors:
  rw_gap: { type: railway, workspace_id: 019072d5-0000-0000-0000-000000000001, daily_days: 7, auth: { token_env: TEST_RAILWAY } }
services:
  railway: { name: Railway, vendor: railway, category: hosting }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const node = (id: string, name: string) => ({ node: { id, name, services: { edges: [{ node: { id: `s-${id}`, name: "api" } }] }, environments: { edges: [{ node: { id: "e-prod", name: "production" } }] } } });
    // `failNov`: p-bad's November month query answers Railway's "Problem processing request" (HTTP 200).
    const vendor = (failNov: boolean): FetchLike => async (_url, init) => {
      const b = init?.body ? (JSON.parse(init.body) as Json) : null;
      const q = String(b?.query ?? "");
      const v = (b?.variables ?? {}) as Json;
      if (q.includes("projects(")) return ok({ data: { projects: { pageInfo: { hasNextPage: false }, edges: [node("p-web", "website"), node("p-bad", "broken")] } } });
      if (q.includes("workspace(")) return ok({ data: { workspace: { customer: { invoices: [] } } } });
      if (!q.includes("usage(")) return missing;
      if (JSON.stringify(v.g) === '["PROJECT_ID","SERVICE_ID"]') return ok({ data: { usage: ["p-web", "p-bad"].map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p, serviceId: `s-${p}` } })) } });
      if (JSON.stringify(v.g) === '["PROJECT_ID"]') return ok({ data: { usage: ["p-web", "p-bad"].map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p } })) } });
      if (failNov && v.p === "p-bad" && inMonth(v, "2026-11")) return ok({ errors: [{ message: "Problem processing request" }], data: null });
      return ok({ data: { usage: [{ measurement: "CPU_USAGE", value: 1440, tags: { serviceId: `s-${v.p}`, environmentId: "e-prod" } }] } });
    };
    const env = { TEST_RAILWAY: "r", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const logs: Json[] = [];
    const run = (failNov: boolean, now: string) => collectOnce({ config, db, env, now: new Date(now), fetchImpl: vendor(failNov), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, only: ["rw_gap"], force: true });

    const first = await run(true, "2026-12-12T21:00:00Z");
    assert.deepEqual(first.sources.map((x) => `${x.connector} ${x.state}`), ["rw_gap ok"]);

    assert.ok(logs.some((l) => l.event === "railway_usage_gap" && l.project === "p-bad" && l.from === "2026-11-01"));
    assert.ok(logs.some((l) => l.event === "source_read_gaps" && l.connector === "rw_gap" && l.gaps === 1));
    const runs = await lastRuns(db);
    assert.match(runs.get("rw_gap")?.gaps ?? "", /project broken 2026-11-01\.\.2026-11-30: .*Problem processing request/);
    // The read moves past the gap (the days after it are marked read); November waits for its retry.
    const cov = await db.query<{ to_day: string }>("select to_day::text from raw_fetch where connector = 'rw_gap'");
    assert.ok(cov.rows.some((r) => r.to_day === "2026-12-11"), JSON.stringify(cov.rows));
    assert.ok(logs.some((l) => l.event === "gap_retry_scheduled" && l.from === "2026-11-01" && l.tries === 1));
    // The other project's facts are written, December too.
    const facts = (await loadFacts(db, "2026-11-01")).filter((f) => f.connector === "rw_gap");
    assert.ok(facts.some((f) => f.day === "2026-12-12"));
    const digest = formatDigest({ ctx: { config, set: buildSeries(config, [], [], [], "2026-12-12"), todayVendor: "2026-12-12", now: new Date("2026-12-12T21:00:00Z") }, alerts: [], runs, localDate: "2026-12-12" });
    assert.match(digest, /rw_gap ok .* \(gaps: project broken 2026-11-01\.\.2026-11-30: .*Problem processing request\)/);

    // An hour later the retry is not due: November is not read, and it is still shown as a gap.
    const second = await run(false, "2026-12-12T22:00:00Z");
    assert.deepEqual(second.sources.map((x) => `${x.connector} ${x.state} ${x.gaps ?? 0}`), ["rw_gap ok 1"]);
    assert.match((await lastRuns(db)).get("rw_gap")?.gaps ?? "", /project broken 2026-11-01\.\.2026-11-30: failed 1 time\(s\)/);
    // Seven hours on it is due: November is read again, cleanly, and the gap is gone.
    const third = await run(false, "2026-12-13T04:00:00Z");
    assert.deepEqual(third.sources.map((x) => `${x.connector} ${x.state} ${x.gaps ?? 0}`), ["rw_gap ok 0"]);
    assert.equal((await lastRuns(db)).get("rw_gap")?.gaps ?? null, null);
    const cov2 = await db.query<{ from_day: string; to_day: string }>("select from_day::text, to_day::text from raw_fetch where connector = 'rw_gap'");
    assert.ok(cov2.rows.some((r) => r.from_day <= "2026-11-01" && r.to_day >= "2026-11-30"), JSON.stringify(cov2.rows));
  });

  it("a first read slower than the time budget stops at it, stores what it read, and later hourly runs finish the backfill", async () => {
    // In production 0.11.8's first Railway read took 12 minutes (a month or billing period ~4 minutes, one project at a
    // time), the deploy check wants the whole collect within 15, and the deploy rolled back. This fake Railway answers
    // each usage query 20 s later on a virtual clock (railwayTiming and readClock), so a month of 5 projects is 2 minutes.
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-06-01 }
connectors:
  rw_slow: { type: railway, workspace_id: 019072d5-0000-0000-0000-000000000001, daily_days: 7, auth: { token_env: TEST_RAILWAY } }
services:
  railway: { name: Railway, vendor: railway, category: hosting }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const projects = ["p-a", "p-b", "p-c", "p-d", "p-e"];
    const node = (id: string) => ({ node: { id, name: id, services: { edges: [{ node: { id: `s-${id}`, name: "api" } }] }, environments: { edges: [{ node: { id: "e-prod", name: "production" } }] } } });
    const clock = { t: 1_000_000_000 };
    const vendor: FetchLike = async (_url, init) => {
      const b = init?.body ? (JSON.parse(init.body) as Json) : null;
      const q = String(b?.query ?? "");
      const v = (b?.variables ?? {}) as Json;
      if (q.includes("projects(")) return ok({ data: { projects: { pageInfo: { hasNextPage: false }, edges: projects.map(node) } } });
      if (q.includes("workspace(")) return ok({ data: { workspace: { customer: { invoices: [] } } } });
      if (!q.includes("usage(")) return missing;
      clock.t += 20_000;
      if (JSON.stringify(v.g) === '["PROJECT_ID","SERVICE_ID"]') return ok({ data: { usage: projects.map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p, serviceId: `s-${p}` } })) } });
      if (JSON.stringify(v.g) === '["PROJECT_ID"]') return ok({ data: { usage: projects.map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p } })) } });
      return ok({ data: { usage: [{ measurement: "CPU_USAGE", value: 1440, tags: { serviceId: `s-${v.p}`, environmentId: "e-prod" } }] } });
    };
    // The read loop's clock (absent before the time budget: then nothing to swap, and the budget is never checked).
    const readClock = (ReadLoop as { readClock?: { now: () => number } }).readClock ?? { now: () => 0 };
    const savedRead = { ...readClock };
    const savedRailway = { ...railwayTiming };
    Object.assign(readClock, { now: () => clock.t });
    Object.assign(railwayTiming, { now: () => clock.t, sleep: async (ms: number) => void (clock.t += ms) });
    try {
      const env = { TEST_RAILWAY: "r", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
      const logs: Json[] = [];
      const run = async (now: string) => {
        const t0 = clock.t;
        const s = await collectOnce({ config, db, env, now: new Date(now), fetchImpl: vendor, log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, only: ["rw_slow"] });
        return { s, ms: clock.t - t0 };
      };
      const covered = async () => (await db.query<{ to_day: string }>("select max(to_day)::text to_day from raw_fetch where connector = 'rw_slow'")).rows[0].to_day;

      // First run (nothing stored): June to Dec 11 is six months and the settled days, ~13 minutes of queries unbudgeted.
      const first = await run("2026-12-12T21:00:00Z");
      assert.deepEqual(first.s.sources.map((x) => `${x.connector} ${x.state}`), ["rw_slow ok"]);
      // It starts no span that would not end within the 4-minute budget (the longest so far, a month, is 2 minutes).
      assert.ok(first.ms <= 4 * 60_000, `the first read took ${first.ms / 60_000} minutes`);
      assert.ok(logs.some((l) => l.event === "read_budget_stop"));
      // What it read is stored, marked read, and derived: June.
      const c1 = await covered();
      assert.ok(c1 >= "2026-06-30" && c1 < "2026-12-11", `covered to ${c1}`);
      assert.ok((await loadFacts(db, "2026-06-01")).some((f) => f.connector === "rw_slow" && f.day === "2026-06-15"));
      assert.match((await lastRuns(db)).get("rw_slow")?.gaps ?? "", /read time budget/);

      // The next hourly runs read on from there, each within the budget, until the backfill is done.
      let now = Date.parse("2026-12-12T22:00:00Z");
      let c = c1;
      for (let i = 0; i < 16 && c < "2026-12-11"; i++, now += 3_600_000) {
        const r = await run(new Date(now).toISOString());
        assert.ok(r.ms <= 4 * 60_000, `run ${i + 2} took ${r.ms / 60_000} minutes`);
        const next = await covered();
        assert.ok(next > c, `run ${i + 2} did not move on from ${c}`);
        c = next;
      }
      assert.ok(c >= "2026-12-11", `covered to ${c} after the hourly runs`);
      const days = new Set((await loadFacts(db, "2026-06-01")).filter((f) => f.connector === "rw_slow").map((f) => f.day));
      assert.ok(["2026-06-15", "2026-08-15", "2026-10-15", "2026-12-05"].every((d) => days.has(d)), "every month is booked");
    } finally {
      Object.assign(readClock, savedRead);
      Object.assign(railwayTiming, savedRailway);
    }
  });

  it("a project-month that always fails does not hold the backfill back: later months are read, and it stays a gap", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-05-01 }
connectors:
  rw_stuck: { type: railway, workspace_id: 019072d5-0000-0000-0000-000000000001, daily_days: 7, backfill_months_per_run: 2, auth: { token_env: TEST_RAILWAY } }
services:
  railway: { name: Railway, vendor: railway, category: hosting }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const node = (id: string, name: string) => ({ node: { id, name, services: { edges: [{ node: { id: `s-${id}`, name: "api" } }] }, environments: { edges: [{ node: { id: "e-prod", name: "production" } }] } } });
    let juneAsked = 0;
    // p-bad's June query always answers "Problem processing request".
    const vendor: FetchLike = async (_url, init) => {
      const b = init?.body ? (JSON.parse(init.body) as Json) : null;
      const q = String(b?.query ?? "");
      const v = (b?.variables ?? {}) as Json;
      if (q.includes("projects(")) return ok({ data: { projects: { pageInfo: { hasNextPage: false }, edges: [node("p-web", "website"), node("p-bad", "broken")] } } });
      if (q.includes("workspace(")) return ok({ data: { workspace: { customer: { invoices: [] } } } });
      if (!q.includes("usage(")) return missing;
      if (JSON.stringify(v.g) === '["PROJECT_ID","SERVICE_ID"]') return ok({ data: { usage: ["p-web", "p-bad"].map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p, serviceId: `s-${p}` } })) } });
      if (JSON.stringify(v.g) === '["PROJECT_ID"]') return ok({ data: { usage: ["p-web", "p-bad"].map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p } })) } });
      if (v.p === "p-bad" && inMonth(v, "2026-06")) {
        juneAsked++;
        return ok({ errors: [{ message: "Problem processing request" }], data: null });
      }
      return ok({ data: { usage: [{ measurement: "CPU_USAGE", value: 1440, tags: { serviceId: `s-${v.p}`, environmentId: "e-prod" } }] } });
    };
    const env = { TEST_RAILWAY: "r", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const run = () => collectOnce({ config, db, env, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: vendor, log: () => {}, outputs: new LogOutputs(() => {}), notion: null, only: ["rw_stuck"], force: true });
    for (let i = 0; i < 4; i++) assert.deepEqual((await run()).sources.map((x) => x.state), ["ok"]);
    // Two months a run: May-Jun, Jul-Aug, Sep-Oct, Nov-Dec. Before, every run restarted at June and never got past July.
    const cov = await db.query<{ to_day: string }>("select max(to_day)::text as to_day from raw_fetch where connector = 'rw_stuck'");
    assert.equal(cov.rows[0].to_day, "2026-12-11");
    // June stays a gap, and is not asked again until its retry is due. It was asked 3 times: the month, then its two
    // halves (the read splits a failed span; both halves failed too, so June stays one gap).
    assert.match((await lastRuns(db)).get("rw_stuck")?.gaps ?? "", /project broken 2026-06-01\.\.2026-06-30/);
    assert.equal(juneAsked, 3);
  });

  it("a retry gap is remembered with the coverage that moved past it, even when the derive then fails", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-11-01 }
connectors:
  rw_derive: { type: railway, workspace_id: 019072d5-0000-0000-0000-000000000001, daily_days: 7, auth: { token_env: TEST_RAILWAY } }
services:
  railway: { name: Railway, vendor: railway, category: hosting }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const node = (id: string, name: string) => ({ node: { id, name, services: { edges: [{ node: { id: `s-${id}`, name: "api" } }] }, environments: { edges: [{ node: { id: "e-prod", name: "production" } }] } } });
    const vendor: FetchLike = async (_url, init) => {
      const b = init?.body ? (JSON.parse(init.body) as Json) : null;
      const q = String(b?.query ?? "");
      const v = (b?.variables ?? {}) as Json;
      if (q.includes("projects(")) return ok({ data: { projects: { pageInfo: { hasNextPage: false }, edges: [node("p-web", "website"), node("p-bad", "broken")] } } });
      if (q.includes("workspace(")) return ok({ data: { workspace: { customer: { invoices: [] } } } });
      if (!q.includes("usage(")) return missing;
      if (JSON.stringify(v.g) === '["PROJECT_ID","SERVICE_ID"]') return ok({ data: { usage: [] } });
      if (JSON.stringify(v.g) === '["PROJECT_ID"]') return ok({ data: { usage: ["p-web", "p-bad"].map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p } })) } });
      if (v.p === "p-bad" && inMonth(v, "2026-11")) return ok({ errors: [{ message: "Problem processing request" }], data: null });
      return ok({ data: { usage: [{ measurement: "CPU_USAGE", value: 1440, tags: { serviceId: `s-${v.p}`, environmentId: "e-prod" } }] } });
    };
    const env = { TEST_RAILWAY: "r", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const derive = railway.derive;
    railway.derive = () => {
      throw new Error("derive broke");
    };
    try {
      const r = await collectOnce({ config, db, env, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: vendor, log: () => {}, outputs: new LogOutputs(() => {}), notion: null, only: ["rw_derive"], force: true });
      assert.deepEqual(r.sources.map((x) => x.state), ["failed"]);
    } finally {
      railway.derive = derive;
    }
    // The coverage moved past November; the retry of p-bad's November is there with it.
    const cov = await db.query<{ to_day: string }>("select max(to_day)::text as to_day from raw_fetch where connector = 'rw_derive'");
    assert.ok(cov.rows[0].to_day >= "2026-11-30", JSON.stringify(cov.rows));
    const marks = await db.query<{ name: string }>("select name from marker where starts_with(name, 'gap-retry#rw_derive#')");
    assert.equal(marks.rows.length, 1);
    assert.match(marks.rows[0].name, /^gap-retry#rw_derive#2026-11-01#2026-11-30#1#/);
  });

  it("a day read cleanly keeps its spend when a later run's project query for it fails: never counted twice", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-12-08 }
connectors:
  rw_twice: { type: railway, workspace_id: 019072d5-0000-0000-0000-000000000001, daily_days: 7, auth: { token_env: TEST_RAILWAY } }
services:
  railway: { name: Railway, vendor: railway, category: hosting }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const node = (id: string, name: string) => ({ node: { id, name, services: { edges: [{ node: { id: `s-${id}`, name: "api" } }] }, environments: { edges: [{ node: { id: "e-prod", name: "production" } }] } } });
    // `failBad`: every p-bad project query answers Railway's "Problem processing request" (HTTP 200).
    const vendor = (failBad: boolean): FetchLike => async (_url, init) => {
      const b = init?.body ? (JSON.parse(init.body) as Json) : null;
      const q = String(b?.query ?? "");
      const v = (b?.variables ?? {}) as Json;
      if (q.includes("projects(")) return ok({ data: { projects: { pageInfo: { hasNextPage: false }, edges: [node("p-web", "website"), node("p-bad", "broken")] } } });
      if (q.includes("workspace(")) return ok({ data: { workspace: { customer: { invoices: [] } } } });
      if (!q.includes("usage(")) return missing;
      if (JSON.stringify(v.g) === '["PROJECT_ID","SERVICE_ID"]') return ok({ data: { usage: ["p-web", "p-bad"].map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p, serviceId: `s-${p}` } })) } });
      if (JSON.stringify(v.g) === '["PROJECT_ID"]') return ok({ data: { usage: ["p-web", "p-bad"].map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p } })) } });
      if (failBad && v.p === "p-bad") return ok({ errors: [{ message: "Problem processing request" }], data: null });
      return ok({ data: { usage: [{ measurement: "CPU_USAGE", value: 1440, tags: { serviceId: `s-${v.p}`, environmentId: "e-prod" } }] } });
    };
    const env = { TEST_RAILWAY: "r", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const logs: Json[] = [];
    const run = (failBad: boolean, now: string) => collectOnce({ config, db, env, now: new Date(now), fetchImpl: vendor(failBad), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, only: ["rw_twice"], force: true });
    const spend = async () => {
      const facts = (await loadFacts(db, "2026-12-01")).filter((f) => f.connector === "rw_twice" && f.net !== 0);
      const byDay = new Map<string, number>();
      for (const f of facts) byDay.set(f.day, Math.round(((byDay.get(f.day) ?? 0) + f.net) * 100) / 100);
      return { byDay: Object.fromEntries([...byDay].sort()), facts: facts.length };
    };

    assert.deepEqual((await run(false, "2026-12-12T21:00:00Z")).sources.map((x) => `${x.connector} ${x.state}`), ["rw_twice ok"]);
    const clean = await spend();
    assert.ok(Object.keys(clean.byDay).includes("2026-12-11"), JSON.stringify(clean));

    // Dec 12 was still open (read per project and service). Once it settles, the next run reads it per project, and
    // p-bad's query fails: what was stored for p-bad that day stays.
    assert.deepEqual((await run(true, "2026-12-13T08:00:00Z")).sources.map((x) => `${x.connector} ${x.state}`), ["rw_twice ok"]);
    assert.ok(logs.some((l) => l.event === "railway_usage_gap" && l.project === "p-bad" && l.from === "2026-12-12"));
    const upTo = (s: { byDay: Record<string, number> }) => Object.fromEntries(Object.entries(s.byDay).filter(([d]) => d <= "2026-12-12"));
    assert.deepEqual(upTo(await spend()), upTo(clean));
  });

  it("an Expo backfill_from older than its billing-period walk is clipped to its history (logged), not a failed read", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2020-01-01 }
connectors:
  expo_old: { type: expo, account: acme, auth: { token_env: TEST_EXPO } }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const calls: Call[] = [];
    const logs: Json[] = [];
    const periods = (u: URL, body: Json | null) => (u.host === "api.expo.dev" && String(body?.query ?? "").includes("billingPeriod(") ? paidEveryMonth(String((body?.variables as Json).d)) : undefined);
    const env = { TEST_EXPO: "e", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const s = await collectOnce({ config, db, env, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: fakeVendors(calls, periods), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null });
    assert.deepEqual(s.sources.map((x) => [x.connector, x.state]), [["expo_old", "ok"]], JSON.stringify(logs.filter((l) => l.event === "source_failed")));
    const clipped = logs.find((l) => l.event === "fetch_history_clipped" && l.connector === "expo_old");
    assert.deepEqual(clipped && { from: clipped.from, history_from: clipped.history_from, history_days: clipped.history_days }, { from: "2020-01-01", history_from: "2025-12-12", history_days: 365 });
    assert.ok(!logs.some((l) => l.event === "page_cap_hit"));
    assert.ok(calls.filter((c) => String(c.body?.query ?? "").includes("billingPeriod(")).length < 14);
  });
});
