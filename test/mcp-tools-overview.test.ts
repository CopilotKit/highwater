/**
 * The overview tools (spend_summary, forecast, budget_status; spec 8.1/8.2) on the real surface: real Postgres 18 with the
 * real logins, the real startWeb with MCP wiring (test/mcp-app.ts) and the official SDK client over Streamable HTTP.
 * Spec section 12 row "Read tools return data" for these three: on seedDashboard plus the sentinels (an excluded line item
 * among them), each result equals the allowlisted fields of overviewV2 built from the dashboard's own reads for the same
 * clock and month, carries the envelope, and holds no sentinel and no excluded row.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { FactInput } from "../src/connectors/types.ts";
import { syncRegistry, upsertFacts } from "../src/db.ts";
import { RECENT_DAYS } from "../src/dashboard/model.ts";
import { changeOf } from "../src/dashboard/table.ts";
import { overviewExport } from "../src/dashboard/v2/exports.ts";
import { csv } from "../src/dashboard/xlsx.ts";
import { readAlerts, readCards, readCoverage, readPaymentEvents, readRuns, readServiceProfiles, readSpend } from "../src/dashboard/queries.ts";
import { context, DEFAULT_VIEW, overviewV2, v2WindowStart, type OverviewV2, type ServiceLineV2 } from "../src/dashboard/v2/model.ts";
import { sourceFreshness } from "../src/freshness.ts";
import { budgetLine, forecastService, forecastTotal, summaryLine, summaryTotal } from "../src/mcp/redact.ts";
import { budgetStatusTool } from "../src/mcp/tools/budget-status.ts";
import { forecastTool } from "../src/mcp/tools/forecast.ts";
import { spendSummaryTool } from "../src/mcp/tools/spend-summary.ts";
import { arrearsConnectors } from "../src/spend/uncovered.ts";
import { addDays, DAY_MS, isoDay } from "../src/time.ts";
import { Level } from "../src/types.ts";
import { DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { mcpApp, type McpApp } from "./mcp-app.ts";
import { REGULAR, sdkClient } from "./mcp-helpers.ts";
import { findSentinels, seedSentinels, SENTINEL_PATTERN } from "./mcp-sentinels.ts";

const DB = process.env.TEST_DATABASE_URL;
const ENVELOPE = ["as_of", "fresh", "basis", "truncated"] as const;

/** T1's YAML additions: one budget the CI runner's projection goes over, one the build cache stays under, and the exclusion pattern of the seeded excluded line item. */
const YAML = `${DASH_YAML}collect:
  exclude_accounts: ["${SENTINEL_PATTERN}"]
budgets:
  - { scope: { service: ci-runner }, monthly: 100 }
  - { scope: { service: build-cache }, monthly: 100000 }
  - { scope: { service: quiet-tool }, monthly: 50 }
`;

/** quiet-tool has a budget but no facts in either period and no alert, so overviewV2's display lines drop it; budget_status must still list it. */
const QUIET: ServiceLineV2 = { id: "quiet-tool", name: "Quiet tool", costType: "metered", counts: "", total: 0, before: 0, gap: null, budget: { monthly: 50, used: 0 }, status: { level: Level.OK, text: "OK" }, months: [] };

type ToolCallResult = { content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

/** overviewV2 from the dashboard's own reads (v2/index.ts load) for the app's clock and `month`, span 1. */
async function overviewOf(a: McpApp, now: Date, month: string | null): Promise<OverviewV2> {
  const db = a.owner;
  const today = isoDay(now);
  const asked = month ? `${month}-01` : null;
  const [read, alerts, events, cards, runs, coverage, profiles] = await Promise.all([
    readSpend(db, v2WindowStart(today, asked && asked < today ? asked : undefined, 1), arrearsConnectors(a.config)),
    readAlerts(db, addDays(today, -RECENT_DAYS)),
    readPaymentEvents(db, new Date(now.getTime() - RECENT_DAYS * DAY_MS)),
    readCards(db),
    readRuns(db),
    readCoverage(db),
    readServiceProfiles(db),
  ]);
  const ctx = context(a.config, { read, alerts, events, cards, fresh: sourceFreshness(a.config, runs, now), coverage, profiles }, now, asked, DEFAULT_VIEW);
  return overviewV2(ctx, null);
}

describe("overview tools: spend_summary, forecast, budget_status", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  let a: McpApp;
  let c: Awaited<ReturnType<typeof sdkClient>>;
  let now: Date;

  const dashboard = (month: string | null) => overviewOf(a, now, month);

  /** One SDK tools/call: the structured result, its envelope checked and then removed. */
  async function call(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const r = (await c.client.callTool({ name, arguments: args })) as ToolCallResult;
    assert.notEqual(r.isError, true, r.content?.[0]?.text);
    const s = { ...(r.structuredContent ?? {}) };
    for (const k of ENVELOPE) assert.ok(Object.hasOwn(s, k), `${name}: ${k} is present`);
    assert.equal(s.basis, "accrued");
    assert.equal(s.truncated, false);
    assert.match(String(s.as_of), / P[SD]T$/, `${name}: as_of is local time`);
    assert.deepEqual(findSentinels(r), [], `${name}: no admin-only value`);
    assert.ok(!JSON.stringify(r).toLowerCase().includes("excluded"), `${name}: no excluded row`);
    for (const k of ENVELOPE) delete s[k];
    return s;
  }

  before(async () => {
    a = await mcpApp({ dbUrl: DB ?? "", yaml: YAML, tools: (config) => [spendSummaryTool(config), forecastTool(config), budgetStatusTool(config)] });
    now = a.base.clock.now;
    const today = isoDay(now);
    await seedDashboard(a.owner, a.config, today, now);
    await seedSentinels(a.owner, a.config, today, now);
    c = await sdkClient(a, { as: REGULAR });
  });
  after(async () => {
    await c?.close();
    await a?.close();
  });

  test("the seed works: the dashboard's own overview counts spend, and its reads hold the excluded line item", async () => {
    const o = await dashboard(null);
    assert.ok(o.kpi.period.now > 0 && o.services.length > 0);
    assert.ok(o.cal.partial, "the current month is partial");
    assert.ok(findSentinels(await readSpend(a.owner, v2WindowStart(isoDay(now), undefined, 1), arrearsConnectors(a.config))).some((s) => s.startsWith(SENTINEL_PATTERN)));
  });

  test("spend_summary equals the allowlisted overview: total against last month and every service line", async () => {
    const got = await call("spend_summary");
    const o = await dashboard(null);
    assert.deepEqual(got, { month: o.cal.m0.slice(0, 7), total: summaryTotal(o.kpi.period), services: o.services.map((l) => summaryLine(l, a.config)) });
    const ci = (got.services as Record<string, unknown>[]).find((s) => s.id === "ci-runner");
    assert.equal(ci?.category, a.config.categories.find((x) => x.id === "ci")?.name);
    assert.match(String(ci?.total), /^\d+\.\d{2}$/, "money is a decimal string");
  });

  test("spend_summary for a past month is that month", async () => {
    const month = addDays(`${isoDay(now).slice(0, 7)}-01`, -1).slice(0, 7);
    const got = await call("spend_summary", { month });
    const o = await dashboard(month);
    assert.equal(got.month, month);
    assert.deepEqual(got, { month, total: summaryTotal(o.kpi.period), services: o.services.map((l) => summaryLine(l, a.config)) });
  });

  test("forecast equals kpi.projected and kpi.projectedBy; a past month has no projection", async () => {
    const got = await call("forecast");
    const o = await dashboard(null);
    assert.ok(o.kpi.projectedBy.length > 0);
    assert.deepEqual(got, { month: o.cal.m0.slice(0, 7), projected: forecastTotal(o.kpi.projected), services: o.kpi.projectedBy.map(forecastService) });
    const month = addDays(`${isoDay(now).slice(0, 7)}-01`, -1).slice(0, 7);
    assert.deepEqual(await call("forecast", { month }), { month, projected: null, services: [] });
  });

  test("budget_status: only services with a budget, projected from kpi.projectedBy, will_go_over derived", async () => {
    const got = await call("budget_status");
    const o = await dashboard(null);
    const by = new Map(o.kpi.projectedBy.map((p) => [p.id, p.value]));
    assert.ok(!o.services.some((l) => l.id === "quiet-tool"), "the overview's display lines drop quiet-tool");
    const want = [...o.services.filter((l) => l.budget != null).map((l) => budgetLine(l, by.get(l.id) ?? null)), budgetLine(QUIET, by.get("quiet-tool") ?? null)];
    assert.deepEqual(got, { month: o.cal.m0.slice(0, 7), services: want });
    const lines = got.services as Record<string, unknown>[];
    assert.deepEqual(lines.map((l) => l.id).sort(), ["build-cache", "ci-runner", "quiet-tool"]);
    assert.equal(lines.find((l) => l.id === "quiet-tool")?.total, "0.00", "a budgeted service with no spend is listed with spend 0");
    assert.equal(lines.find((l) => l.id === "ci-runner")?.will_go_over, true);
    assert.equal(lines.find((l) => l.id === "build-cache")?.will_go_over, false);
    const month = addDays(`${isoDay(now).slice(0, 7)}-01`, -1).slice(0, 7);
    const past = (await call("budget_status", { month })).services as Record<string, unknown>[];
    assert.ok(past.length === 3 && past.every((l) => l.projected === null && l.will_go_over === null));
  });
});

/**
 * R3-06/R3-07: spend_summary's money and change are the dashboard's numbers for the same data. Money as the dashboard's
 * export writes it (xlsx.ts csv: two decimals of the amount), change as the export's "Change %" (table.ts changeOf: no
 * number when nothing positive came before). Seeded on a half-cent, a negative half-cent (a refund) and a service whose
 * earlier month is a net credit.
 */
describe("spend_summary money and change equal the dashboard's", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  const MONEY_YAML = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  builds: { type: depot, price_per_minute: { default: 0.004 } }
services:
  half-up: { name: Half up, category: ci, primary_connector: builds }
  refund: { name: Refund, category: ci, primary_connector: builds }
  credit-before: { name: Credit before, category: ci, primary_connector: builds }
`;
  let a: McpApp;
  let c: Awaited<ReturnType<typeof sdkClient>>;
  let now: Date;
  let m1: string;

  const fact = (service: string, date: string, net: number): FactInput => ({ service, date, kind: "usage", basis: "usage", path: [{ kind: "project", id: service, name: service }], list: net, discount: 0, net, currency: "USD", quantity: null, unit: null });
  /** The dashboard export's money cell for an amount ("-1.13"). */
  const cents = (v: number) => csv({ name: "x", rows: [[{ money: v }]] }).trim();
  /** A ratio as the export's "Change %" (one decimal), null stays null. */
  const asPct = (r: unknown) => (r == null ? null : Math.round(Number(r) * 1000) / 10);

  before(async () => {
    a = await mcpApp({ dbUrl: DB ?? "", yaml: MONEY_YAML, tools: (config) => [spendSummaryTool(config)] });
    now = a.base.clock.now;
    const today = isoDay(now);
    const first = (d: string) => `${d.slice(0, 7)}-01`;
    const m1d = addDays(first(today), -1);
    const m2d = addDays(first(m1d), -1);
    const m3d = addDays(first(m2d), -1);
    m1 = m1d.slice(0, 7);
    const [d1, d2, d3] = [`${first(m1d).slice(0, 7)}-05`, `${first(m2d).slice(0, 7)}-05`, first(m3d)];
    await syncRegistry(a.owner, a.config);
    await upsertFacts(
      a.owner,
      "builds",
      "metered",
      [
        // Data before the compared month, so no comparison is n/a for a gap.
        fact("half-up", d3, 1),
        fact("refund", d3, 1),
        fact("credit-before", d3, 1),
        fact("half-up", d2, 1.125),
        fact("half-up", d1, 1.005),
        fact("refund", d2, 2),
        fact("refund", d1, -1.125),
        fact("credit-before", d2, -100),
        fact("credit-before", d1, 50),
      ],
      2,
      today,
    );
    c = await sdkClient(a, { as: REGULAR });
  });
  after(async () => {
    await c?.close();
    await a?.close();
  });

  test("every amount and change equals the dashboard export for the same month", async () => {
    const r = (await c.client.callTool({ name: "spend_summary", arguments: { month: m1 } })) as ToolCallResult;
    assert.notEqual(r.isError, true, r.content?.[0]?.text);
    const got = r.structuredContent as { total: Record<string, unknown>; services: Record<string, unknown>[] };
    const o = await overviewOf(a, now, m1);
    const rows = overviewExport(o, new URL(`http://localhost/?month=${m1}`), now, "America/Los_Angeles").tables[0].rows;
    const lines = Object.fromEntries(got.services.map((s) => [String(s.id), s]));
    assert.deepEqual(Object.keys(lines).sort(), ["credit-before", "half-up", "refund"]);
    const mcp = got.services.map((s) => ({ name: s.name, total: s.total, before: s.before, change: asPct(s.change) }));
    const dash = got.services.map((s) => {
      const row = rows.find((x) => x.name === s.name);
      assert.ok(row, `the export has ${String(s.name)}`);
      return { name: s.name, total: cents(Number(row.total)), before: cents(Number(row.before)), change: row.change };
    });
    const p = o.kpi.period;
    const pc = p.gap ? null : changeOf(p.now, p.before);
    const dashTotal = { total: cents(p.now), before: cents(p.before), change: pc == null || !Number.isFinite(pc) ? null : Math.round(pc * 1000) / 10 };
    const mcpTotal = { total: got.total.total, before: got.total.before, change: asPct(got.total.change) };
    assert.deepEqual({ services: mcp, total: mcpTotal }, { services: dash, total: dashTotal }, "spend_summary equals the dashboard");
    // The cases by name: a refund rounds like a charge, and a net-credit earlier month has no change.
    assert.equal(lines.refund.total, "-1.13");
    assert.equal(lines["half-up"].before, "1.13");
    assert.equal(lines["credit-before"].change, null);
  });
});
