/**
 * The MCP's non-admin loader (src/mcp/read.ts) on real Postgres as the real highwater_ro login (spec section 9 rule 1,
 * section 12 "Admin fields never leak", Ctx part): with every admin-only column seeded with a sentinel, the Ctx it builds
 * and its extra reads hold none of them, no excluded connector, and the same allowlisted values the dashboard shows.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { readAlerts, readCards, readCoverage, readPaymentEvents, readRuns, readServiceProfiles, readSpend } from "../src/dashboard/queries.ts";
import { RECENT_DAYS } from "../src/dashboard/model.ts";
import { context, DEFAULT_VIEW, overviewV2, v2WindowStart, type Ctx } from "../src/dashboard/v2/model.ts";
import type { Db } from "../src/db.ts";
import { sourceFreshness } from "../src/freshness.ts";
import { asOf, loadCtx, mcpReadPool, readCardTransactionsPublic, readMcpAlerts, readProvisionalMonths } from "../src/mcp/read.ts";
import { EXCLUDED_SUFFIX } from "../src/spend/exclusions.ts";
import { arrearsConnectors } from "../src/spend/uncovered.ts";
import { addDays, DAY_MS, isoDay } from "../src/time.ts";
import { dashConfig, seedDashboard, type Seeded } from "./dashboard-seed.ts";
import { freshMcpDb, type McpDb } from "./mcp-db.ts";
import { findSentinels, seedSentinels, SENTINEL_PATTERN, SPEND_ALERT_PLAIN, UNSEEN_PLAIN } from "./mcp-sentinels.ts";

const URL_ = process.env.TEST_DATABASE_URL;
const cents = (n: number) => Math.round(n * 100) / 100;

describe("mcp/read.ts non-admin loader on Postgres as highwater_ro", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  const config = dashConfig();
  const now = new Date("2026-12-23T18:00:00.000Z");
  const today = isoDay(now);
  let t: McpDb;
  let ro: Db;
  let seeded: Seeded;
  let dash: Ctx;

  before(async () => {
    t = await freshMcpDb(URL_!);
    seeded = await seedDashboard(t.owner, config, today, now);
    await seedSentinels(t.owner, config, today, now);
    ro = mcpReadPool(t.urls.ro, () => {});
    // The dashboard's own Ctx for the same clock and month, read as highwater_ro the way v2/index.ts load does.
    const [read, alerts, events, cards, runs, coverage, profiles] = await Promise.all([
      readSpend(ro, v2WindowStart(today, undefined, 1), arrearsConnectors(config)),
      readAlerts(ro, addDays(today, -RECENT_DAYS)),
      readPaymentEvents(ro, new Date(now.getTime() - RECENT_DAYS * DAY_MS)),
      readCards(ro),
      readRuns(ro),
      readCoverage(ro),
      readServiceProfiles(ro),
    ]);
    dash = context(config, { read, alerts, events, cards, fresh: sourceFreshness(config, runs, now), coverage, profiles }, now, null, DEFAULT_VIEW);
  });
  after(async () => {
    await ro?.end();
    await t?.close();
  });

  it("the seed works: the dashboard's own reads hold the excluded-spend and alert sentinels and an excluded connector", () => {
    const found = findSentinels(dash);
    assert.ok(found.some((s) => s.startsWith(SENTINEL_PATTERN)), "the excluded pattern is in the dashboard Ctx");
    assert.ok(found.some((s) => s.startsWith("SENTINEL-alert-")), "an alert sentinel is in the dashboard Ctx");
    assert.ok(dash.read.facts.some((f) => f.connector.endsWith(EXCLUDED_SUFFIX)));
    assert.ok([...dash.coverage.keys()].some((k) => k.endsWith(EXCLUDED_SUFFIX)));
  });

  it("loadCtx: the serialized Ctx holds no sentinel, no excluded fact connector and no excluded coverage key", async () => {
    const { c, rows } = await loadCtx(config, ro, now, null, DEFAULT_VIEW);
    assert.deepEqual(findSentinels(c), []);
    assert.deepEqual(c.read.facts.filter((f) => f.connector.endsWith(EXCLUDED_SUFFIX)).map((f) => f.connector), []);
    assert.deepEqual([...c.coverage.keys()].filter((k) => k.endsWith(EXCLUDED_SUFFIX)), []);
    assert.deepEqual(c.events, []);
    assert.deepEqual(c.cards, []);
    assert.ok(rows > 0);
  });

  it("loadCtx: overview totals and every service line equal the dashboard's (the filters change no allowlisted field)", async () => {
    const { c } = await loadCtx(config, ro, now, null, DEFAULT_VIEW);
    const mine = overviewV2(c, null);
    const theirs = overviewV2(dash, null);
    assert.ok(theirs.services.length > 0 && theirs.kpi.period.now > 0, "the fixture has spend");
    assert.deepEqual(mine.kpi, theirs.kpi);
    assert.deepEqual(mine.months, theirs.months);
    assert.deepEqual(mine.weeks, theirs.weeks);
    assert.deepEqual(mine.movers, theirs.movers);
    assert.deepEqual(mine.services, theirs.services);
  });

  it("loadCtx: a past month (YYYY-MM) is the same month the dashboard shows for ?month=", async () => {
    const { c } = await loadCtx(config, ro, now, "2026-11", DEFAULT_VIEW);
    assert.equal(c.cal.m0, "2026-11-01");
    assert.equal(c.cal.partial, false);
  });

  it("readMcpAlerts: no payment or card-limit rows; unseen rows keep only vendor, paidFor, total and since; other rows only text", async () => {
    const rows = await readMcpAlerts(ro, addDays(today, -RECENT_DAYS));
    assert.deepEqual(findSentinels(rows), []);
    assert.deepEqual(rows.filter((r) => r.check === "payment_failed" || r.check === "card_limit"), []);
    const unseen = rows.find((r) => r.check === "unseen_account");
    assert.ok(unseen);
    assert.deepEqual(unseen.evidence, { vendor: UNSEEN_PLAIN.vendor, paidFor: UNSEEN_PLAIN.paidFor, total: UNSEEN_PLAIN.total, since: addDays(today, -6) });
    assert.equal(unseen.scopeLabel, UNSEEN_PLAIN.vendor);
    assert.equal(unseen.alertKey, `unseen:${unseen.id}`);
    assert.equal(unseen.scopeKey, `unseen:${unseen.id}`);
    const spend = rows.find((r) => r.alertKey === SPEND_ALERT_PLAIN.alertKey);
    assert.ok(spend);
    assert.deepEqual(spend.evidence, { text: SPEND_ALERT_PLAIN.text });
    assert.equal(spend.scopeLabel, SPEND_ALERT_PLAIN.scopeLabel);
    for (const r of rows.filter((x) => x.check !== "unseen_account")) assert.deepEqual(Object.keys(r.evidence).filter((k) => k !== "text"), [], `${r.alertKey}: evidence is text only`);
  });

  it("readCardTransactionsPublic: day, service and amount only, filtered and limited", async () => {
    const all = await readCardTransactionsPublic(ro, addDays(today, -1), today, { limit: 10 });
    assert.deepEqual(findSentinels(all), []);
    assert.deepEqual(all, [{ day: today, service: "hosting", amount: 450 }]);
    assert.deepEqual(await readCardTransactionsPublic(ro, addDays(today, -1), today, { service: "ci-runner", limit: 10 }), []);
    assert.deepEqual(await readCardTransactionsPublic(ro, addDays(today, -1), today, { amountMin: 451, limit: 10 }), []);
    assert.deepEqual(await readCardTransactionsPublic(ro, addDays(today, -1), today, { amountMax: 449, limit: 10 }), []);
    assert.deepEqual(await readCardTransactionsPublic(ro, addDays(today, -1), today, { limit: 0 }), []);
  });

  it("readProvisionalMonths: months with a provisional counted fact", async () => {
    assert.deepEqual([...(await readProvisionalMonths(ro, "ci-runner", "2026-10-01", today))], ["2026-12"]);
    assert.deepEqual([...(await readProvisionalMonths(ro, "ci-runner", "2026-10-01", "2026-11-30"))], []);
  });

  it("asOf: the newest good collector run in the org time zone with its abbreviation; fresh only when every source is", async () => {
    const runs = await readRuns(ro);
    const fresh = sourceFreshness(config, runs, now);
    const a = asOf(runs, config.org.time_zone, fresh);
    // Newest good run: ci, 1 hour before now (10:00 AM PST -> 9:00 AM PST).
    assert.equal(a.as_of, "Dec 23, 9:00 AM PST");
    assert.equal(a.fresh, false, "the card source is stale in the fixture");
    assert.equal(asOf(runs, config.org.time_zone, fresh.filter((f) => f.ok)).fresh, true);
    assert.deepEqual(asOf(new Map(), config.org.time_zone, []), { as_of: null, fresh: false });
  });

  it("mcpReadPool sets the 5 s statement timeout", async () => {
    assert.equal((await ro.query<{ statement_timeout: string }>("show statement_timeout")).rows[0].statement_timeout, "5s");
  });
});
