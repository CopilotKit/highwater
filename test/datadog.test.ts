import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { datadog, type DatadogOptions } from "../src/connectors/datadog/index.ts";
import type { CollectContext } from "../src/connectors/types.ts";
import { connect, loadFacts, loadServices, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import { countsTowardTotal } from "../src/spend/series.ts";
import type { FetchLike } from "../src/types.ts";
import { fixture, refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The Datadog usage connector, against synthetic fixtures shaped like the Usage Metering API's responses
 * (GET /api/v2/usage/estimated_cost with start_date: month-to-date running totals per day; GET
 * /api/v2/usage/historical_cost: one final row per month). Cost per product and charge type.
 */

type Json = Record<string, unknown>;
interface Call {
  url: string;
  headers: Record<string, string>;
}

function fakeDatadog(calls: Call[], extra?: (u: URL) => Json | null): FetchLike {
  return async (url, init) => {
    const u = new URL(url);
    calls.push({ url, headers: init?.headers ?? {} });
    let body: Json | null = extra?.(u) ?? null;
    if (!body && u.pathname === "/api/v2/usage/estimated_cost") body = fixture("datadog-estimated-daily.json") as Json;
    if (!body && u.pathname === "/api/v2/usage/historical_cost") body = fixture("datadog-historical.json") as Json;
    return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
  };
}

const OPTIONS: DatadogOptions = { service: "datadog", site: "datadoghq.com", tax_rate: 0, auth: { api_key_env: "DD_API_KEY", app_key_env: "DD_APP_KEY" } };

function ctx(fetchImpl: FetchLike, logs: Json[], from: string, to = "2026-12-12", options: Partial<DatadogOptions> = {}): CollectContext<DatadogOptions> {
  return { id: "datadog", options: { ...OPTIONS, ...options }, secrets: { api_key_env: "dd-api-placeholder", app_key_env: "dd-app-placeholder" }, window: { from, to, backfill: false }, now: new Date("2026-12-12T21:00:00Z"), fetchImpl, log: (m) => logs.push(m) };
}

const line = (f: { date: string; kind: string; basis: string; path: { kind: string; name: string }[]; net: number }) => `${f.date} ${f.kind}/${f.basis} ${f.path.map((p) => `${p.kind}:${p.name}`).join(" > ")} ${f.net.toFixed(2)}`;

describe("datadog usage connector", () => {
  it("reads cost per product: final months from historical cost, the last two months day by day from estimated cost", async () => {
    const calls: Call[] = [];
    const logs: Json[] = [];
    assert.ok(datadog, "datadog connector exists");
    const out = await datadog.collect!(ctx(fakeDatadog(calls), logs, "2026-10-01"));

    const hist = calls.filter((c) => c.url.includes("/historical_cost"));
    assert.equal(hist.length, 1);
    const hq = new URL(hist[0].url).searchParams;
    assert.equal(hq.get("start_month"), "2026-10");
    // end_month is exclusive: one month, October.
    assert.equal(hq.get("end_month"), "2026-11");
    const est = calls.filter((c) => c.url.includes("/estimated_cost"));
    assert.equal(est.length, 1);
    const eq = new URL(est[0].url).searchParams;
    assert.equal(eq.get("start_date"), "2026-11-01");
    assert.equal(eq.get("end_date"), "2026-12-13");
    assert.equal(eq.get("cost_aggregation"), "cumulative");
    assert.equal(new URL(est[0].url).host, "api.datadoghq.com");
    assert.equal(est[0].headers["DD-API-KEY"], "dd-api-placeholder");
    assert.equal(est[0].headers["DD-APPLICATION-KEY"], "dd-app-placeholder");

    // October's final cost is spread over its 31 days (each charge in whole cents that add up to it); November's two
    // rows (the 1st and the 30th) spread the rise between them over Nov 2 to Nov 30; December is day by day.
    const day = (d: string) => out.facts.filter((f) => f.date === d).map(line).sort();
    assert.deepEqual(day("2026-10-01"), [
      "2026-10-01 usage/invoice sku:APM hosts > other:On demand 6.97",
      "2026-10-01 usage/invoice sku:Infrastructure hosts > other:On demand 14.52",
      "2026-10-01 usage/invoice sku:Logs indexed (15 days) > other:On demand 1.75",
      "2026-10-01 usage/invoice sku:Logs ingested > other:On demand 0.31",
      "2026-10-01 usage/invoice sku:Synthetics API tests > other:On demand 4.68",
    ]);
    assert.equal(new Set(out.facts.filter((f) => f.date.startsWith("2026-10")).map((f) => f.date)).size, 31);
    assert.deepEqual(day("2026-11-01"), [
      "2026-11-01 usage/usage sku:Infrastructure hosts > other:On demand 15.00",
      "2026-11-01 usage/usage sku:Logs indexed (15 days) > other:On demand 5.00",
      "2026-11-01 usage/usage sku:Synthetics API tests > other:On demand 20.00",
    ]);
    assert.deepEqual(day("2026-11-30"), [
      "2026-11-30 usage/usage sku:Infrastructure hosts > other:On demand 15.00",
      "2026-11-30 usage/usage sku:Logs indexed (15 days) > other:On demand 5.00",
      "2026-11-30 usage/usage sku:Synthetics API tests > other:On demand 13.10",
    ]);
    assert.deepEqual(out.facts.filter((f) => f.date >= "2026-12-01").map(line).sort(), [
      "2026-12-01 usage/usage sku:APM hosts > other:On demand 9.00",
      "2026-12-01 usage/usage sku:Infrastructure hosts > other:On demand 18.00",
      "2026-12-01 usage/usage sku:Synthetics API tests > other:On demand 15.00",
      "2026-12-02 usage/usage sku:APM hosts > other:On demand 9.00",
      "2026-12-02 usage/usage sku:Bits AI credits > other:On demand 0.50",
      "2026-12-02 usage/usage sku:Infrastructure hosts > other:On demand 20.00",
      "2026-12-02 usage/usage sku:Synthetics API tests > other:On demand 19.00",
    ]);
    // Month totals equal Datadog's own month totals (October final 874.60, November 1,000, December to date 90.50).
    const month = (m: string) => out.facts.filter((f) => f.date.startsWith(m)).reduce((a, f) => a + f.net, 0);
    assert.ok(Math.abs(month("2026-10") - 874.6) < 1e-9);
    assert.ok(Math.abs(month("2026-11") - 1000) < 1e-9);
    assert.ok(Math.abs(month("2026-12") - 90.5) < 1e-9);
    assert.equal(out.unreadable, 0);

    const reads = logs.filter((l) => l.event === "datadog_cost_read");
    assert.deepEqual(reads.map((l) => l.endpoint).sort(), ["estimated_cost", "historical_cost"]);
    assert.ok(reads.every((l) => typeof l.ms === "number" && typeof l.rows === "number"));
    assert.ok(!JSON.stringify(logs).includes("placeholder"));
  });

  it("reads only the window's months and stores only the window's days", async () => {
    const calls: Call[] = [];
    const out = await datadog.collect!(ctx(fakeDatadog(calls), [], "2026-12-02"));
    assert.equal(calls.filter((c) => c.url.includes("/historical_cost")).length, 0);
    assert.equal(new URL(calls[0].url).searchParams.get("start_date"), "2026-12-01");
    assert.deepEqual([...new Set(out.facts.map((f) => f.date))], ["2026-12-02"]);
  });

  it("adds sales tax per day when a tax rate is set, so totals match the card charges", async () => {
    const out = await datadog.collect!(ctx(fakeDatadog([]), [], "2026-10-01", "2026-12-12", { tax_rate: 0.105 }));
    const tax = out.facts.filter((f) => f.kind === "tax");
    // A tax line on every day with cost: October's 31, Nov 1 to Nov 30, Dec 1 and 2. October's adds up to 10.5% of it.
    const oct = tax.filter((f) => f.date.startsWith("2026-10"));
    assert.ok(Math.abs(oct.reduce((t, f) => t + f.net, 0) - 91.833) < 1e-6);
    assert.equal(oct[0].path.length, 1);
    assert.equal(oct[0].path[0].name, "Sales tax");
    assert.equal(tax.length, 31 + 30 + 2);
  });

  it("counts a charge with no cost as unreadable, never as $0", async () => {
    const broken = (u: URL): Json | null =>
      u.pathname === "/api/v2/usage/estimated_cost"
        ? { data: [{ type: "cost_by_org", id: "x", attributes: { date: "2026-12-01T00:00:00Z", charges: [{ product_name: "infra_host", charge_type: "on_demand", cost: null }] } }] }
        : null;
    const out = await datadog.collect!(ctx(fakeDatadog([], broken), [], "2026-12-01"));
    assert.equal(out.unreadable, 1);
    assert.equal(out.facts.length, 0);
  });

  it("treats a body without a data list as a changed API", async () => {
    const odd = (u: URL): Json | null => (u.pathname === "/api/v2/usage/estimated_cost" ? { errors: ["nope"] } : null);
    await assert.rejects(datadog.collect!(ctx(fakeDatadog([], odd), [], "2026-12-01")), /unexpected response shape/);
  });
});

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

describe("datadog and brex on Postgres: the invoice charge is payment only", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("counts Datadog's product cost plus tax once; the card charge for the invoice is not added", async () => {
    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-10-01 }
connectors:
  datadog: { type: datadog, tax_rate: 0.105, auth: { api_key_env: TEST_DD_API, app_key_env: TEST_DD_APP } }
  brex:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants:
      - { match: "^datadog", service: datadog }
services:
  datadog: { name: Datadog, category: observability, cost_type: metered, primary_connector: datadog, check_kinds: [sku] }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const brex = (u: URL): Json | null => {
      if (u.pathname === "/v2/cards") return { items: [{ id: "card_ops", card_name: "Ops tools", status: "ACTIVE" }], next_cursor: null };
      if (u.pathname === "/v2/transactions/card/primary")
        return { items: [{ id: "tx1", card_id: "card_ops", description: "Datadog", amount: { amount: 96643, currency: "USD" }, posted_at_date: "2026-11-11", type: "PURCHASE", merchant: { raw_descriptor: "DATADOG, INC.", mcc: "7372" } }], next_cursor: null };
      return null;
    };
    const logs: Json[] = [];
    const env = { TEST_DD_API: "dd-api-placeholder", TEST_DD_APP: "dd-app-placeholder", TEST_BREX: "placeholder", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const s = await collectOnce({ config, db, env, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: fakeDatadog([], brex), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null });
    assert.deepEqual(Object.fromEntries(s.sources.map((x) => [x.connector, x.state])), { datadog: "ok", brex: "ok" });

    const services = new Map((await loadServices(db)).map((x) => [x.id, x]));
    const facts = await loadFacts(db, "2026-10-01");
    const sum = (m: string, counted: boolean) => facts.filter((f) => f.service === "datadog" && f.day.startsWith(m) && countsTowardTotal(f, services.get("datadog")) === counted).reduce((a, f) => a + f.net, 0);
    // October: 874.60 of products + 10.5% tax = 966.43, matching the $966.43 card charge, which is not added.
    assert.ok(Math.abs(sum("2026-10", true) - 966.433) < 0.001, `october ${sum("2026-10", true)}`);
    assert.equal(sum("2026-11", false), 966.43);
    const src = logs.find((l) => l.event === "spend_source" && l.connector === "brex")!;
    assert.deepEqual(src.payment_only, { datadog: 1 });
  });
});

describe("datadog derive from the raw store", () => {
  const o: DatadogOptions = { service: "datadog", site: "datadoghq.com", tax_rate: 0, auth: { api_key_env: "A", app_key_env: "B" } };
  const row = (date: string, cost: number) => ({ type: "cost_by_org", attributes: { date, charges: [{ product_name: "infra_host", charge_type: "on_demand", cost }] } });
  const ctx = { id: "dd", options: o, window: { from: "2026-09-01", to: "2026-10-31", backfill: false }, now: new Date("2026-12-12T00:00:00Z"), log: () => {} };

  it("a month stored day by day stays day by day after it ages out of the estimated range; a month with only its final row is one invoice over its days", () => {
    const records = [
      { kind: "datadog.historical", key: "2026-09-01", day: "2026-09-01", payload: row("2026-09-01T00:00:00Z", 300) },
      { kind: "datadog.historical", key: "2026-10-01", day: "2026-10-01", payload: row("2026-10-01T00:00:00Z", 999) },
      { kind: "datadog.estimated", key: "2026-10-01", day: "2026-10-01", payload: row("2026-10-01T00:00:00Z", 10) },
      { kind: "datadog.estimated", key: "2026-10-02", day: "2026-10-02", payload: row("2026-10-02T00:00:00Z", 25) },
    ];
    const out = datadog.derive!(records, ctx);
    const sept = out.facts.filter((f) => f.date.startsWith("2026-09"));
    assert.equal(sept.length, 30);
    assert.ok(sept.every((f) => f.basis === "invoice" && f.net === 10));
    assert.deepEqual(out.facts.filter((f) => f.date >= "2026-10-01").map((f) => [f.date, f.basis, f.net]), [["2026-10-01", "usage", 10], ["2026-10-02", "usage", 15]]);
  });
});
