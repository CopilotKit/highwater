import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { neon, type NeonOptions } from "../src/connectors/neon/index.ts";
import type { CollectContext, FactInput } from "../src/connectors/types.ts";
import { vercel, type VercelOptions } from "../src/connectors/vercel/index.ts";
import { connect, loadFacts, loadServices, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { rederive } from "../src/spend/derive.ts";
import { readCoverage, readRuns, readServiceProfiles, readSpend } from "../src/dashboard/queries.ts";
import { context, serviceV2, v2WindowStart } from "../src/dashboard/v2/model.ts";
import { serviceV2View } from "../src/dashboard/v2/views.ts";
import { sourceFreshness } from "../src/freshness.ts";
import { collectOnce } from "../src/spend/run.ts";
import { isoDay } from "../src/time.ts";
import { countsTowardTotal } from "../src/spend/series.ts";
import type { FetchLike } from "../src/types.ts";
import { FIXTURES, refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The Vercel (FOCUS billing charges, JSONL) and Neon (consumption history, quantities priced at list) connectors,
 * against synthetic fixtures shaped like the APIs' responses. Neither is a spend source: Brex charges are.
 */

type Json = Record<string, unknown>;
interface Call {
  url: string;
  headers: Record<string, string>;
}

const VERCEL_JSONL = readFileSync(join(FIXTURES, "vercel-charges.jsonl"), "utf8");

/** Vercel: every span gets the fixture (rows outside a span are the connector's to drop). Neon: built per request. */
function fakeVendors(calls: Call[], neonUsage: (u: URL) => Json | null = () => null, extra?: (u: URL) => Json | null): FetchLike {
  return async (url, init) => {
    const u = new URL(url);
    calls.push({ url, headers: init?.headers ?? {} });
    if (u.host === "api.vercel.com" && u.pathname === "/v1/billing/charges") return { ok: true, status: 200, json: async () => ({}), text: async () => VERCEL_JSONL };
    let body: Json | null = extra?.(u) ?? null;
    if (!body && u.host === "console.neon.tech" && u.pathname === "/api/v2/projects") body = { projects: [{ id: "p-ana", name: "analytics" }, { id: "p-app", name: "app" }] };
    if (!body && u.host === "console.neon.tech" && u.pathname === "/api/v2/consumption_history/v2/projects") body = neonUsage(u);
    return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
  };
}

const V_OPTIONS: VercelOptions = { service: "vercel", team_id: "team_test", auth: { token_env: "VERCEL_TOKEN" } };
const N_OPTIONS: NeonOptions = { service: "neon", org_id: "org-test-123", prices: {}, included: {}, auth: { api_key_env: "NEON_API_KEY" } };

function ctx<O>(options: O, secrets: Record<string, string>, fetchImpl: FetchLike, logs: Json[], from: string, to: string, now: string): CollectContext<O> {
  return { id: "x", options, secrets, window: { from, to, backfill: false }, now: new Date(now), fetchImpl, log: (m) => logs.push(m) };
}

const line = (f: { date: string; kind: string; path: { kind: string; name: string }[]; net: number; list: number; quantity: number | null }) =>
  `${f.date} ${f.kind} ${f.path.map((p) => `${p.kind}:${p.name}`).join(" > ")} net ${f.net.toFixed(3)} list ${f.list.toFixed(3)} qty ${f.quantity ?? "-"}`;

const metric = (metric_name: string, value: number) => ({ metric_name, value });
/** One consumption response: project -> periods (plan, rows of [day, metrics]). */
function usage(projects: Record<string, { plan: string; rows: [string, ReturnType<typeof metric>[]][] }[]>): Json {
  return {
    projects: Object.entries(projects).map(([project_id, periods]) => ({
      project_id,
      periods: periods.map((p, i) => ({ period_plan: p.plan, period_start: `period-${i}`, consumption: p.rows.map(([day, metrics]) => ({ timeframe_start: `${day}T00:00:00Z`, metrics })) })),
    })),
  };
}

/** Today Dec 12: daily reaches back to Oct 14, monthly to Jan 1. */
const NEON_NOW = "2026-12-12T21:00:00Z";
function neonUsage(u: URL): Json {
  if (u.searchParams.get("granularity") === "monthly")
    return usage({
      "p-ana": [
        { plan: "launch", rows: [["2026-09-01", [metric("compute_unit_seconds", 36_000)]]] },
        { plan: "launch", rows: [["2026-10-01", [metric("compute_unit_seconds", 72_000)]]] },
      ],
    });
  return usage({
    "p-ana": [
      { plan: "launch", rows: [["2026-10-14", [metric("compute_unit_seconds", 3600)]]] },
      {
        plan: "scale",
        rows: [
          ["2026-11-01", [metric("public_network_transfer_bytes", 400e9), metric("root_branch_bytes_month", 10e9)]],
          ["2026-11-02", [metric("public_network_transfer_bytes", 200e9), metric("instant_restore_bytes_month", 5e9)]],
          ["2026-11-03", [metric("compute_unit_seconds", 3600), metric("extra_branches_month", 744)]],
        ],
      },
    ],
    "p-app": [{ plan: "scale", rows: [["2026-11-03", [metric("compute_unit_seconds", 7200), metric("unknown_metric", 5)]]] }],
  });
}

describe("vercel billing charges connector", () => {
  it("reads the window a week per request and books each Pacific day's charges at project > product category > product", async () => {
    const calls: Call[] = [];
    const logs: Json[] = [];
    const out = await vercel.collect!(ctx(V_OPTIONS, { token_env: "vercel-placeholder" }, fakeVendors(calls), logs, "2026-11-29", "2026-12-01", "2026-12-01T20:00:00Z"));
    assert.equal(calls.length, 1);
    const q = new URL(calls[0].url).searchParams;
    assert.equal(q.get("teamId"), "team_test");
    assert.equal(q.get("from"), "2026-11-29T00:00:00.000Z");
    assert.equal(q.get("to"), "2026-12-02T12:00:00.000Z");
    assert.equal(calls[0].headers.Authorization, "Bearer vercel-placeholder");
    assert.deepEqual(out.facts.map(line).sort(), [
      // Two regions of one product, one line: net = billed (after commitment credits), list = effective.
      "2026-11-29 usage project:website > sku:Vercel Delivery Network > other:Fast Data Transfer net 1.500 list 2.000 qty 15",
      "2026-11-29 usage project:docs > sku:Vercel Functions > other:Fluid Active CPU net 2.250 list 2.250 qty 3",
      // Seats have no project: the team line.
      "2026-11-30 usage project:Team (no project) > sku:Subscription Licenses > other:Additional Team Seats net 20.000 list 20.000 qty -",
      "2026-12-01 usage project:website > sku:Build & Deploy > other:Build CPU Minutes net 3.000 list 3.000 qty 120",
    ].sort());
    // Nov 28 (the day before the window) and Dec 2 (after it) are dropped; the line that is not JSON is counted.
    assert.equal(out.unreadable, 1);
    const read = logs.find((l) => l.event === "vercel_cost_read")!;
    assert.deepEqual([read.returned, read.not_json, read.rows, read.unreadable], [7, 1, 6, 1]);
    assert.ok(logs.some((l) => l.event === "vercel_derived" && l.facts === 4));
  });

  it("splits a long window into week-long requests (a busy team's month is ~40 MB)", async () => {
    const calls: Call[] = [];
    await vercel.fetch!(ctx(V_OPTIONS, { token_env: "t" }, fakeVendors(calls), [], "2026-11-01", "2026-11-30", "2026-12-01T20:00:00Z"));
    assert.deepEqual(
      calls.map((c) => new URL(c.url).searchParams.get("from")?.slice(0, 10)),
      ["2026-11-01", "2026-11-08", "2026-11-15", "2026-11-22", "2026-11-29"],
    );
  });
});

describe("vercel: charge rows stored before ChargePeriodEnd was kept", () => {
  // The raw store as an earlier version left it: charge days back to Oct 1 (keys `day|project|sku`), none read with
  // ChargePeriodEnd kept (no `vercel.period_read` marker). A read now covers Dec 15-17.
  const storedDays = Array.from({ length: 78 }, (_, i) => isoDay(new Date(Date.parse("2026-10-01T00:00:00Z") + i * 86_400_000)));
  const storedKeys = async (kind: string) => (kind === "vercel.charge" ? storedDays.map((d) => `${d}|team|sku_pro_seats`) : []);
  // Billing charges answer: a month of seats (Nov 2 to Dec 2 Pacific) for any request that covers Nov 2.
  const seats = { BilledCost: 60, EffectiveCost: 60, BillingCurrency: "USD", BillingPeriodStart: "2026-11-02T08:00:00.000Z", ChargePeriodStart: "2026-11-02T08:00:00.000Z", ChargePeriodEnd: "2026-12-02T08:00:00.000Z", ChargeCategory: "Purchase", ServiceName: "Pro Seats", x_ServiceCategory: "Subscription Licenses", SkuId: "sku_pro_seats", ConsumedQuantity: 3, ConsumedUnit: "Seats", Tags: {} };
  const vendor = (calls: string[]): FetchLike => async (url) => {
    const u = new URL(url);
    calls.push(`${u.searchParams.get("from")?.slice(0, 10)}..${u.searchParams.get("to")?.slice(0, 10)}`);
    const covers = u.searchParams.get("from")! <= seats.ChargePeriodStart && u.searchParams.get("to")! > seats.ChargePeriodStart;
    return { ok: true, status: 200, json: async () => ({}), text: async () => (covers ? JSON.stringify(seats) + "\n" : "") };
  };

  it("are read again, newest first, a bounded number of weeks a read, so a recurring charge is stored with its period end", async () => {
    const calls: string[] = [];
    const logs: Json[] = [];
    const c = { ...ctx(V_OPTIONS, { token_env: "t" }, vendor(calls), logs, "2026-12-15", "2026-12-17", "2026-12-17T20:00:00Z"), storedKeys };
    const out = await vercel.fetch!(c);
    // The window's week, then 8 earlier weeks, newest first.
    assert.ok(calls.length > 1, `only the window was read: ${calls.join(", ")}`);
    const rec = out.records.find((r) => r.kind === "vercel.charge" && r.key.startsWith("2026-11-02|"));
    assert.ok(rec, "the Nov 2 seats row was read again");
    assert.equal((rec!.payload as { rows: { ChargePeriodEnd?: string }[] }).rows[0].ChargePeriodEnd, "2026-12-02T08:00:00.000Z");
  });

  it("derive keeps the stored facts of days not read again yet (the rebuild waits for them), and spreads those read again", async () => {
    const records = [
      { kind: "vercel.charge", key: "2026-10-05|team|sku_pro_seats", day: "2026-10-05", payload: { rows: [{ ...seats, ChargePeriodStart: "2026-10-05T07:00:00.000Z", ChargePeriodEnd: undefined }] } },
      { kind: "vercel.charge", key: "2026-11-02|team|sku_pro_seats", day: "2026-11-02", payload: { rows: [seats] } },
      { kind: "vercel.period_read", key: "2026-11-02", day: "2026-11-02", payload: {} },
    ];
    const out = vercel.derive!(records, { id: "vercel", options: V_OPTIONS, window: { from: "2026-10-01", to: "2026-12-17", backfill: false }, now: new Date("2026-12-17T20:00:00Z"), log: () => {} });
    assert.ok(out.keep?.some((k) => k.from <= "2026-10-05" && k.to >= "2026-10-05"), `Oct 5 not kept: ${JSON.stringify(out.keep)}`);
    assert.ok(!out.keep?.some((k) => k.from <= "2026-11-02" && k.to >= "2026-11-02"));
    assert.equal(new Set(out.facts.filter((f) => f.date >= "2026-11-02").map((f) => f.date)).size, 30);
  });
});

describe("neon consumption connector", () => {
  it("reads days for the last 60 days and months before them, and prices each project's metrics at the period's plan", async () => {
    const calls: Call[] = [];
    const logs: Json[] = [];
    const out = await neon.collect!(ctx(N_OPTIONS, { api_key_env: "neon-placeholder" }, fakeVendors(calls, neonUsage), logs, "2026-09-01", "2026-12-12", NEON_NOW));
    const usageCalls = calls.filter((c) => c.url.includes("/consumption_history/")).map((c) => new URL(c.url).searchParams);
    assert.deepEqual(
      usageCalls.map((q) => [q.get("granularity"), q.get("from"), q.get("to"), q.get("org_id")]),
      [
        // Through October, the month the daily range starts in: its days before Oct 14 come from its monthly total.
        ["monthly", "2026-09-01T00:00:00Z", "2026-11-01T00:00:00Z", "org-test-123"],
        ["daily", "2026-10-14T00:00:00Z", "2026-12-13T00:00:00Z", "org-test-123"],
      ],
    );
    assert.ok(usageCalls[1].get("metrics")!.split(",").includes("compute_unit_seconds"));
    assert.equal(calls[0].headers.Authorization, "Bearer neon-placeholder");
    // September's 10 CU-hours ($1.06) are spread over its 30 days; October's 20, less the 1 read day by day (Oct 14),
    // over Oct 1 to Oct 13 (19 CU-hours, $2.01 in whole cents).
    const sum = (pick: (f: FactInput) => boolean) => Math.round(out.facts.filter(pick).reduce((t, f) => t + f.net, 0) * 100) / 100;
    const sept = out.facts.filter((f) => f.date.startsWith("2026-09"));
    assert.equal(sept.length, 30);
    assert.equal(sum((f) => f.date.startsWith("2026-09")), 1.06);
    assert.ok(Math.abs(sept.reduce((t, f) => t + (f.quantity ?? 0), 0) - 10) < 1e-9);
    const early = out.facts.filter((f) => f.date >= "2026-10-01" && f.date < "2026-10-14");
    assert.equal(early.length, 13);
    assert.equal(sum((f) => f.date >= "2026-10-01" && f.date < "2026-10-14"), 2.01);
    assert.ok(Math.abs(early.reduce((t, f) => t + (f.quantity ?? 0), 0) - 19) < 1e-9);
    assert.deepEqual(out.facts.filter((f) => f.date >= "2026-10-14").map(line).sort(), [
      "2026-10-14 usage project:analytics > sku:Compute net 0.106 list 0.106 qty 1",
      "2026-11-01 usage project:analytics > sku:Storage (root branches) net 3.500 list 3.500 qty 10",
      // 500 GB of public transfer a month are included per project: 400 + 200 bills 100 GB on the 2nd.
      "2026-11-02 usage project:analytics > sku:Public network transfer net 9.000 list 9.000 qty 200",
      "2026-11-02 usage project:analytics > sku:Instant restore net 1.000 list 1.000 qty 5",
      // Scale plan: $0.222 a CU-hour; 744 extra branch-hours are one branch-month at $1.50.
      "2026-11-03 usage project:analytics > sku:Compute net 0.222 list 0.222 qty 1",
      "2026-11-03 usage project:analytics > sku:Extra branches net 1.500 list 1.500 qty 744",
      "2026-11-03 usage project:app > sku:Compute net 0.444 list 0.444 qty 2",
    ].sort());
    assert.deepEqual(logs.filter((l) => l.event === "neon_cost_read").map((l) => [l.granularity, l.rows]), [["monthly", 2], ["daily", 5]]);
  });

  it("a configured price wins over the list price (the bill does not charge instant restore)", async () => {
    const out = await neon.collect!(ctx({ ...N_OPTIONS, prices: { scale: { instant_restore_bytes_month: 0 } } }, { api_key_env: "k" }, fakeVendors([], neonUsage), [], "2026-11-01", "2026-12-12", NEON_NOW));
    assert.equal(out.facts.filter((f) => f.path[1].id === "instant_restore_bytes_month").length, 0);
  });

  it("a plan change mid-month keeps both periods' rows for the same project and timeframe (Oct 28: launch to scale)", async () => {
    const twoPeriods = (u: URL): Json =>
      u.searchParams.get("granularity") === "monthly"
        ? usage({ "p-ana": [{ plan: "launch", rows: [["2026-09-01", [metric("compute_unit_seconds", 36_000)]]] }, { plan: "scale", rows: [["2026-09-01", [metric("compute_unit_seconds", 3600)]]] }] })
        : usage({ "p-ana": [{ plan: "launch", rows: [["2026-11-03", [metric("compute_unit_seconds", 3600)]]] }, { plan: "scale", rows: [["2026-11-03", [metric("compute_unit_seconds", 3600)]]] }] });
    const f = await neon.fetch!(ctx(N_OPTIONS, { api_key_env: "k" }, fakeVendors([], twoPeriods), [], "2026-09-01", "2026-12-12", NEON_NOW));
    // The raw store keeps one record per (kind, key): the four rows need four keys.
    assert.equal(new Set(f.records.filter((r) => r.kind === "neon.usage").map((r) => r.key)).size, 4);
    const out = neon.derive!(f.records, { id: "neon", options: N_OPTIONS, window: { from: "2026-09-01", to: "2026-12-12", backfill: false }, now: new Date(NEON_NOW), log: () => {} });
    // Each plan priced at its own rate, then one fact per day and line item: Sep 10 x $0.106 + 1 x $0.222 over its 30
    // days; Nov 3 $0.106 + $0.222.
    const sept = out.facts.filter((f2) => f2.date.startsWith("2026-09"));
    assert.equal(sept.length, 30);
    assert.equal(Math.round(sept.reduce((t, f2) => t + f2.net, 0) * 100), 128);
    assert.deepEqual(out.facts.filter((f2) => f2.date >= "2026-10-01").map((f2) => `${f2.date} ${f2.net.toFixed(3)}`), ["2026-11-03 0.328"]);
  });

  it("a timeframe repeated in the next billing period (a remainder of extra branches) is added, once per period, never overwritten", async () => {
    const period = (start: string, plan: string, rows: [string, ReturnType<typeof metric>[]][]) => ({ period_start: `${start}T00:00:00Z`, period_plan: plan, consumption: rows.map(([day, m]) => ({ timeframe_start: `${day}T00:00:00Z`, metrics: m })) });
    const body = (u: URL): Json =>
      u.searchParams.get("granularity") === "monthly"
        ? { projects: [{ project_id: "p-ana", periods: [period("2026-09-01", "launch", [["2026-09-01", [metric("extra_branches_month", 744)]]]), period("2026-10-01", "launch", [["2026-09-01", [metric("extra_branches_month", 744)]]])] }] }
        : { projects: [{ project_id: "p-ana", periods: [period("2026-11-01", "scale", [["2026-11-30", [metric("compute_unit_seconds", 3600)]]]), period("2026-12-01", "scale", [["2026-11-30", [metric("compute_unit_seconds", 3600)]]])] }] };
    const f = await neon.fetch!(ctx(N_OPTIONS, { api_key_env: "k" }, fakeVendors([], body), [], "2026-09-01", "2026-12-12", NEON_NOW));
    assert.equal(new Set(f.records.filter((r) => r.kind === "neon.usage").map((r) => r.key)).size, 4);
    const out = neon.derive!(f.records, { id: "neon", options: N_OPTIONS, window: { from: "2026-09-01", to: "2026-12-12", backfill: false }, now: new Date(NEON_NOW), log: () => {} });
    // One fact per day and line item (the database keeps one): 2 branch-months of $1.50, over September's days; 2
    // CU-hours of $0.222.
    const sept = out.facts.filter((x) => x.date.startsWith("2026-09"));
    assert.equal(sept.length, 30);
    assert.ok(sept.every((x) => x.path[1].id === "extra_branches_month" && x.net === 0.1));
    assert.ok(Math.abs(sept.reduce((t, x) => t + (x.quantity ?? 0), 0) - 1488) < 1e-9);
    assert.deepEqual(out.facts.filter((x) => x.date >= "2026-10-01").map((x) => `${x.date} ${x.path[1].id} ${x.net.toFixed(3)} ${x.quantity}`), ["2026-11-30 compute_unit_seconds 0.444 2"]);
  });

  it("an incremental window inside the daily range makes one daily call and no monthly call", async () => {
    const calls: Call[] = [];
    await neon.fetch!(ctx(N_OPTIONS, { api_key_env: "k" }, fakeVendors(calls, neonUsage), [], "2026-12-10", "2026-12-12", NEON_NOW));
    const g = calls.filter((c) => c.url.includes("/consumption_history/")).map((c) => new URL(c.url).searchParams.get("granularity"));
    assert.deepEqual(g, ["daily"]);
  });
});

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const URL_ = process.env.TEST_DATABASE_URL;

describe("vercel and neon on Postgres: Brex stays the spend, the vendor split is shown, nothing alerts", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("stores raw records, keeps the vendor facts out of every total, rederives them unchanged, and posts nothing", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-11-01 }
connectors:
  vercel: { type: vercel, team_id: team_test, auth: { token_env: TEST_VERCEL } }
  neon: { type: neon, org_id: org-test-123, auth: { api_key_env: TEST_NEON } }
  brex:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants:
      - { match: "^vercel", service: vercel }
      - { match: "^neon", service: neon }
services:
  vercel: { name: Vercel, vendor: vercel, category: hosting, cost_type: card, primary_connector: brex }
  neon: { name: Neon, vendor: neon, category: database, cost_type: card, primary_connector: brex }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const brex = (u: URL): Json | null => {
      if (u.pathname === "/v2/cards") return { items: [{ id: "card_ops", card_name: "Ops tools", status: "ACTIVE" }], next_cursor: null };
      if (u.pathname === "/v2/transactions/card/primary")
        return {
          items: [
            { id: "tx-v", card_id: "card_ops", description: "Vercel", amount: { amount: 86127, currency: "USD" }, posted_at_date: "2026-12-03", type: "PURCHASE", merchant: { raw_descriptor: "VERCEL", mcc: "7372" } },
            { id: "tx-n", card_id: "card_ops", description: "Neon", amount: { amount: 118462, currency: "USD" }, posted_at_date: "2026-12-02", type: "PURCHASE", merchant: { raw_descriptor: "NEON", mcc: "7372" } },
          ],
          next_cursor: null,
        };
      if (u.pathname === "/v2/users" || u.pathname === "/v1/expenses") return { items: [], next_cursor: null };
      return null;
    };
    const outputs = new LogOutputs(() => {});
    const logs: Json[] = [];
    const env = { TEST_VERCEL: "v", TEST_NEON: "n", TEST_BREX: "b", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const s = await collectOnce({ config, db, env, now: new Date(NEON_NOW), fetchImpl: fakeVendors([], neonUsage, brex), log: (m) => logs.push(m), outputs, notion: null });
    assert.deepEqual(Object.fromEntries(s.sources.map((x) => [x.connector, x.state])), { vercel: "ok", neon: "ok", brex: "ok" });

    const raw = await db.query<{ connector: string; kind: string; n: string }>("select connector, kind, count(*) n from raw_record group by 1, 2 order by 1, 2");
    assert.deepEqual(
      raw.rows.filter((r) => r.connector !== "brex").map((r) => `${r.connector} ${r.kind} ${r.n}`),
      // One period_read mark per day of the read (each read with ChargePeriodEnd kept).
      ["neon neon.project 2", "neon neon.usage 4", "vercel vercel.charge 6", "vercel vercel.period_read 42"],
    );

    const services = new Map((await loadServices(db)).map((x) => [x.id, x]));
    const facts = await loadFacts(db, "2026-11-01");
    const sum = (svc: string, counted: boolean) => facts.filter((f) => f.service === svc && countsTowardTotal(f, services.get(svc)) === counted).reduce((a, f) => a + f.net, 0);
    // Counted: the card charges only. The vendor facts are stored, and not counted.
    assert.equal(sum("vercel", true), 861.27);
    assert.equal(sum("neon", true), 1184.62);
    assert.ok(Math.abs(sum("vercel", false) - 134.75) < 1e-6, `vercel split ${sum("vercel", false)}`);
    assert.ok(sum("neon", false) > 0);

    // Rederive from the raw store: the same facts.
    const before = facts.filter((f) => f.connector === "vercel" || f.connector === "neon").map((f) => `${f.connector} ${f.day} ${f.net.toFixed(6)}`).sort();
    await rederive({ config, db, log: () => {}, now: new Date(NEON_NOW) });
    const again = (await loadFacts(db, "2026-11-01")).filter((f) => f.connector === "vercel" || f.connector === "neon").map((f) => `${f.connector} ${f.day} ${f.net.toFixed(6)}`).sort();
    assert.deepEqual(again, before);

    // The vendor facts open no alert and post nothing: only counted spend feeds the checks.
    const alerts = await db.query<{ scope_key: string }>("select scope_key from alert");
    assert.deepEqual(alerts.rows.filter((r) => /vercel|neon/.test(r.scope_key)), []);
    // The service page shows Vercel's split beside the card spend, by project and product category, not counted.
    const now = new Date(NEON_NOW);
    const [read, runs, coverage, profiles] = await Promise.all([readSpend(db, v2WindowStart(isoDay(now))), readRuns(db), readCoverage(db), readServiceProfiles(db)]);
    const c = context(config, { read, alerts: [], events: [], cards: [], fresh: sourceFreshness(config, runs, now), coverage, profiles }, now);
    const page = serviceV2(c, "vercel")!;
    assert.equal(page.period.now, 861.27);
    assert.deepEqual(page.splits.map((x) => [x.source, x.rootKind, x.childKind, x.total, x.lastMonth]), [["vercel", "project", "sku", 102, 32.75]]);
    assert.deepEqual(page.splits[0].roots.map((r) => [r.name, r.mtd, r.lastMonth, r.children.map((ch) => `${ch.name} ${ch.mtd}`)]), [
      ["website", 102, 10.5, ["Build & Deploy 102", "Vercel Delivery Network 0"]],
      ["Team (no project)", 0, 20, ["Subscription Licenses 0"]],
      ["docs", 0, 2.25, ["Vercel Functions 0"]],
    ]);
    const shown = String(serviceV2View(page, { now, timeZone: "America/Los_Angeles", url: new URL("http://x/service?id=vercel") }));
    assert.match(shown, /id="split-vercel"><h2>Vercel breakdown by project and SKU/);
    assert.match(shown, /Not counted: Vercel's spend is its brex charges/);
    // Neon is split too; a service whose spend source is not a card (none here) never is.
    assert.deepEqual(serviceV2(c, "neon")!.splits.map((x) => x.source), ["neon"]);

    // Only the go-live summary (no alert open) and the digest, whose totals are the card charges alone.
    assert.deepEqual(outputs.messages.map((p) => p.text.split(/[.\n]/)[0]), ["*highwater is live*", "*Spend digest* for 2026-12-12"]);
    assert.match(outputs.messages[0].text, /No alerts were open at go-live/);
    assert.match(outputs.messages[1].text, /month to date \$2,046 \(net\)/); // Vercel $861.27 + Neon $1,184.62, by card
  });
});
