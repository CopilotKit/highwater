import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { connect, migrate, syncRegistry, upsertFacts, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";

import type { FetchLike } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * Stored spend is never erased by a read that was not complete: a changed response shape, rows the
 * connector could not read, or facts refused before writing. Runs when TEST_DATABASE_URL is set.
 */
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const CONFIG = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-12-09 }
connectors:
  depot: { type: depot, auth: { token_env: TEST_DEPOT }, price_per_minute: { default: 1 } }
  gh: { type: github, orgs: [example-org], auth: { token_env: TEST_GH }, products: { actions: ci-runner } }
services:
  depot: { name: Depot, category: ci, primary_connector: depot }
  ci-runner: { name: CI runner, category: ci, primary_connector: gh }
`);
const env = { TEST_DEPOT: "placeholder", TEST_GH: "placeholder" };
const NOW = new Date("2026-12-12T21:00:00Z");
const DAYS = ["2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12"];

function depotFact(day: string, net: number): FactInput {
  return { service: "depot", date: day, kind: "usage", basis: "usage", path: [{ kind: "org", id: "depot", name: "depot" }, { kind: "sku", id: "ubuntu", name: "ubuntu" }], list: net, discount: 0, net, currency: "USD", quantity: net, unit: "Minutes" };
}

function ghFact(day: string, net: number): FactInput {
  return { service: "ci-runner", date: day, kind: "usage", basis: "usage", path: [{ kind: "org", id: "example-org", name: "example-org" }, { kind: "repo", id: "web", name: "web" }, { kind: "sku", id: "linux", name: "linux" }], list: net, discount: 0, net, currency: "USD", quantity: 1, unit: "Minutes" };
}

/** Vendor APIs in memory: `depot(day)` and `github()` give each response body. */
function vendors(depot: (day: string, url: string) => unknown, github: () => unknown): FetchLike {
  return async (url, init) => {
    if (url.includes("depot.dev")) {
      const day = (JSON.parse(init!.body!) as { timeRange: { startAt: string } }).timeRange.startAt.slice(0, 10);
      return { ok: true, status: 200, json: async () => depot(day, url) };
    }
    return { ok: true, status: 200, json: async () => github() };
  };
}

describe("stored spend on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  beforeEach(async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await syncRegistry(db, CONFIG);
    await upsertFacts(db, "depot", "metered", DAYS.map((d) => depotFact(d, 50)), 2, "2026-12-12");
    await upsertFacts(db, "gh", "metered", DAYS.map((d) => ghFact(d, 80)), 2, "2026-12-12");
  });
  after(async () => db?.end());

  const stored = async (connector: string) => (await db.query<{ s: number }>("select coalesce(sum(net_amount), 0)::float8 as s from spend_fact where connector = $1", [connector])).rows[0].s;
  const run = (fetchImpl: FetchLike, only: string[], e: Record<string, string> = env) =>
    collectOnce({ config: CONFIG, db, env: e, now: NOW, fetchImpl, log: () => {}, outputs: new LogOutputs(() => {}), notion: null, only });

  it("a Depot response without its runner list fails the read and keeps stored facts", async () => {
    const res = await run(vendors(() => ({ usage: [{ runner: "ubuntu", minutes: 5 }] }), () => ({})), ["depot"]);
    assert.equal(res.sources[0].state, "failed");
    assert.equal(await stored("depot"), 200);
  });

  it("an empty Depot day ({}) is a complete read of no usage", async () => {
    const res = await run(vendors(() => ({}), () => ({})), ["depot"]);
    assert.equal(res.sources[0].state, "ok");
    assert.equal(await stored("depot"), 0);
  });

  it("a Depot job whose billable seconds are not a number keeps stored facts (the read is not complete)", async () => {
    const res = await run(vendors((d, url) => (d === "2026-12-10" && url.endsWith("/ListGithubActionsUsageByJob") ? { jobs: [{ repository: "r", jobName: "j", billableSeconds: "weird" }] } : {}), () => ({})), ["depot"]);
    assert.equal(res.sources[0].state, "ok");
    assert.equal(await stored("depot"), 200);
  });

  it("a GitHub response without usageItems but with other fields fails the read and keeps stored facts", async () => {
    const res = await run(vendors(() => ({}), () => ({ usage_items: [] })), ["gh"]);
    assert.equal(res.sources[0].state, "failed");
    assert.equal(await stored("gh"), 320);
  });

  it("a GitHub line whose amounts cannot be read is not stored as $0", async () => {
    const line = { date: "2026-12-11T00:00:00Z", product: "actions", sku: "linux", quantity: 1, unitType: "Minutes", grossAmount: "n/a", discountAmount: 0, netAmount: "n/a", repositoryName: "web" };
    await run(vendors(() => ({}), () => ({ usageItems: [line] })), ["gh"]);
    assert.equal(await stored("gh"), 320);
  });

  it("facts refused before writing make the read incomplete: nothing stored is zeroed", async () => {
    const bad = { ...depotFact("2026-12-11", 9), path: [] };
    const r = await upsertFacts(db, "depot", "metered", [bad], 2, "2026-12-12", { window: { from: "2026-12-09", to: "2026-12-12" } });
    assert.equal(r.rejected, 1);
    assert.equal(r.removed, 0);
    assert.equal(await stored("depot"), 200);
  });

  it("a source whose env var is not set makes the run not good at once (the heartbeat does not ping)", async () => {
    await goodRead("gh", 1);
    const res = await run(vendors(() => ({}), () => ({})), ["depot", "gh"], { TEST_DEPOT: "placeholder" });
    assert.deepEqual(res.sources.map((s) => s.state), ["ok", "failed"]);
    assert.equal(res.good, false);
  });

  /** A good read of `connector` that started `hoursAgo`. */
  const goodRead = (connector: string, hoursAgo: number) =>
    db.query("insert into collector_run (connector, started_at, finished_at, ok) values ($1, $2, $2, true)", [connector, new Date(NOW.getTime() - hoursAgo * 3_600_000)]);
  /** Depot answers, GitHub's API fails. */
  const githubDown: FetchLike = async (url, init) => (url.includes("depot.dev") ? vendors(() => ({}), () => ({}))(url, init) : { ok: false, status: 400, json: async () => ({}) });

  it("a vendor failure within the stale limit is reported and the run stays good", async () => {
    await goodRead("gh", 1);
    const res = await run(githubDown, ["depot", "gh"]);
    const gh = res.sources.find((s) => s.connector === "gh")!;
    assert.equal(gh.state, "failed");
    assert.match(gh.reason!, /HTTP 400/);
    assert.equal(res.good, true);
  });

  it("a vendor failure past the stale limit makes the run not good, from the run that opens the stale-source alert", async () => {
    await goodRead("gh", 2);
    const res = await run(githubDown, ["depot", "gh"]);
    assert.equal(res.good, false);
    assert.equal((await db.query("select 1 from alert where check_name = 'stale_source' and scope_key = 'source:gh'")).rows.length, 1);
  });

  it("a vendor failure of a source that never had a good read makes the run not good at once", async () => {
    const res = await run(githubDown, ["depot", "gh"]);
    assert.deepEqual(res.sources.map((s) => s.state).sort(), ["failed", "ok"]);
    assert.equal(res.good, false);
  });

  it("a storage failure in a source's read makes the run not good at once, within the stale limit too", async () => {
    await goodRead("gh", 1);
    await db.query("alter table raw_record add constraint refuse_gh check (connector <> 'gh')");
    const line = { date: "2026-12-11T00:00:00Z", product: "actions", sku: "linux", quantity: 1, unitType: "Minutes", grossAmount: 1, discountAmount: 0, netAmount: 1, repositoryName: "web" };
    const res = await run(vendors(() => ({}), () => ({ usageItems: [line] })), ["depot", "gh"]);
    assert.equal(res.sources.find((s) => s.connector === "gh")!.state, "failed");
    assert.equal(res.good, false);
  });

  it("an idle pooled connection that drops is logged, not an uncaught error", async () => {
    const logs: Record<string, unknown>[] = [];
    const pool = connect(URL_!, (m) => logs.push(m));
    const pid = (await pool.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
    await db.query("select pg_terminate_backend($1)", [pid]);
    for (let i = 0; i < 50 && !logs.length; i++) await new Promise((r) => setTimeout(r, 20));
    await pool.end();
    assert.equal(logs[0]?.event, "db_pool_error", JSON.stringify(logs));
  });
});

