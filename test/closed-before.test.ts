import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ConfigError, parseConfig } from "../src/config/index.ts";
import { awsCostExplorer, fetchWith, type CeRequest, type CeResponse } from "../src/connectors/aws-cost-explorer/index.ts";
import type { Connector } from "../src/connectors/types.ts";
import { connect, migrate, putMarker, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce, type CollectOptions } from "../src/spend/run.ts";
import { addDays } from "../src/time.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * connectors.<id>.closed_before, through the real collector on a real Postgres with a stubbed Cost Explorer: from that
 * day on (UTC), no read asks for or replaces a day before it. Every read answers `price` a day, so a day read again
 * after the price changed shows it.
 */
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const CLOSED = "2027-01-01";

const config = (closed: string | null, connector: Connector) => {
  const c = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-12-01 }
connectors:
  cloud: { type: aws-cost-explorer${closed ? `, closed_before: ${closed}` : ""} }
services:
  aws: { name: AWS, category: cloud, primary_connector: cloud }
`);
  c.connectors[0].connector = connector;
  return c;
};

describe("closed_before: config", () => {
  it("takes a real date; anything else is refused", () => {
    assert.equal(config(CLOSED, awsCostExplorer).connectors[0].closedBefore, CLOSED);
    assert.equal(config(null, awsCostExplorer).connectors[0].closedBefore, null);
    assert.throws(() => config("2027-02-30", awsCostExplorer), (e: unknown) => e instanceof ConfigError && e.issues.some((i) => i.path === "connectors.cloud.closed_before"));
  });

  it("is refused for a source that does not read and store day by day (Railway stores a billing period on its first day)", () => {
    const railway = (closed: string) => parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  rw: { type: railway, workspace_id: 019072d5-0000-0000-0000-000000000001, auth: { token_env: TEST_RAILWAY }${closed} }
services:
  railway: { name: Railway, vendor: railway, category: hosting }
`);
    assert.equal(railway("").connectors[0].closedBefore, null);
    assert.throws(() => railway(", closed_before: 2027-01-01"), (e: unknown) => e instanceof ConfigError && e.issues.some((i) => i.path === "connectors.rw.closed_before" && /not available for "railway".*available for: aws-cost-explorer\)/.test(i.message)));
  });
});

describe("closed_before: collect on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  let price = 10;
  let asked: string[] = [];
  let logs: Record<string, unknown>[] = [];

  const send = async (req: CeRequest): Promise<CeResponse> => {
    const { Start, End } = req.TimePeriod;
    asked.push(Start);
    if (req.Metrics.length === 1) return { ResultsByTime: [] };
    const m = { Amount: String(price), Unit: "USD" };
    const days: NonNullable<CeResponse["ResultsByTime"]> = [];
    for (let d = Start; d < End; d = addDays(d, 1)) days.push({ TimePeriod: { Start: d }, Groups: [{ Keys: req.GroupBy[1].Key === "USAGE_TYPE" ? ["Compute", "Hours"] : ["acct", "Compute"], Metrics: { UnblendedCost: m, NetUnblendedCost: m } }] });
    return { ResultsByTime: days };
  };
  const stub = { ...awsCostExplorer, fetch: fetchWith(send) } as unknown as Connector;

  const collect = async (now: string, closed: string | null = CLOSED, extra: Partial<CollectOptions> = {}, connector: Connector = stub) => {
    asked = [];
    logs = [];
    const s = await collectOnce({ config: config(closed, connector), db, env: {}, now: new Date(now), fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, force: true, ...extra });
    assert.equal(s.sources[0].state, "ok", s.sources[0].reason);
    return s.sources[0];
  };
  /** "<month>: <days> x <price>" for every price stored in a month, facts then raw records. */
  const stored = async () => {
    const facts = await db.query<{ r: string }>("select to_char(day, 'YYYY-MM') || ': ' || count(*) || ' x ' || net_amount::float8 as r from spend_fact group by to_char(day, 'YYYY-MM'), net_amount order by 1");
    const raw = await db.query<{ r: string }>("select to_char(day, 'YYYY-MM') || ': ' || count(*) || ' x ' || (payload #>> '{rows,0,group,Metrics,NetUnblendedCost,Amount}') as r from raw_record where kind = 'aws.usage' group by to_char(day, 'YYYY-MM'), payload #>> '{rows,0,group,Metrics,NetUnblendedCost,Amount}' order by 1");
    assert.deepEqual(raw.rows, facts.rows, "raw records and facts agree");
    return facts.rows.map((x) => x.r).sort(); // not the database's order: it depends on its locale
  };
  const first = () => [...asked].sort()[0];
  const event = (name: string) => logs.filter((l) => l.event === name);

  before(() => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  after(async () => db?.end());
  beforeEach(async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    price = 10;
    await collect("2026-12-31T15:05:00Z");
    price = 20;
  });

  it("the day before: December is still read and updated", async () => {
    await collect("2026-12-31T23:59:00Z");
    assert.equal(first(), "2026-12-01");
    assert.deepEqual(await stored(), ["2026-12: 31 x 20"]);
  });

  it("on the day and 2 days later: December is not asked for and stays, January is collected", async () => {
    await collect("2027-01-01T00:05:00Z");
    assert.equal(first(), CLOSED);
    assert.deepEqual(await stored(), ["2026-12: 31 x 10", "2027-01: 1 x 20"]);
    assert.deepEqual(event("fetch_closed_clipped").map((l) => [l.from, l.closed_before]), [["2026-12-01", CLOSED]]);
    await collect("2027-01-03T21:05:00Z");
    assert.equal(first(), CLOSED);
    assert.deepEqual(await stored(), ["2026-12: 31 x 10", "2027-01: 3 x 20"]);
  });

  it("without the setting: unchanged, December is read again", async () => {
    await collect("2027-01-03T21:05:00Z", null);
    assert.equal(first(), "2026-12-01");
    assert.deepEqual(await stored(), ["2026-12: 31 x 20", "2027-01: 3 x 20"]);
  });

  it("a gap retry in December is dropped, and one across the date keeps its open days", async () => {
    await putMarker(db, "gap-retry#cloud#2026-12-10#2026-12-12#1#2026-12-31T20:00:00.000Z#part a");
    await putMarker(db, "gap-retry#cloud#2026-12-30#2027-01-01#1#2026-12-31T20:00:00.000Z#part b");
    const s = await collect("2027-01-20T21:05:00Z");
    assert.equal(first(), CLOSED);
    assert.deepEqual(await stored(), ["2026-12: 31 x 10", "2027-01: 20 x 20"]);
    assert.equal(s.gaps, undefined, "nothing is shown as missing");
    assert.deepEqual((await db.query("select name from marker where name like 'gap-retry#%'")).rows, []);
    assert.deepEqual(event("gap_retry_closed").map((l) => l.what), ["part a"]);
  });

  it("a first read and --backfill-from start at the date", async () => {
    await db.query("truncate raw_record, raw_fetch, spend_fact_revision, spend_fact");
    await collect("2027-01-03T21:05:00Z");
    assert.equal(first(), CLOSED);
    await collect("2027-01-03T22:05:00Z", CLOSED, { backfillFrom: "2026-12-01" });
    assert.equal(first(), CLOSED);
    assert.deepEqual(await stored(), ["2027-01: 3 x 20"]);
  });

  it("a derive-version rebuild goes over December from the raw store: no vendor call for it, and its amounts stay", async () => {
    const next = { ...stub, describe: { ...stub.describe, deriveVersion: 2 } } as Connector;
    await collect("2027-01-03T21:05:00Z", CLOSED, {}, next);
    assert.deepEqual(event("derive_version_rebuilt").map((l) => l.state), ["ok"]);
    assert.ok(event("derived").some((l) => l.from === "2026-12-01"), "December was rebuilt");
    assert.equal(first(), CLOSED);
    assert.deepEqual(await stored(), ["2026-12: 31 x 10", "2027-01: 3 x 20"]);
  });

  it("--refetch-from may go before the date, and says so", async () => {
    await collect("2027-01-03T21:05:00Z", CLOSED, { only: ["cloud"], refetch: ["cloud"], refetchFrom: "2026-12-30" });
    assert.equal(first(), "2026-12-30");
    assert.deepEqual(await stored(), ["2026-12: 2 x 20", "2026-12: 29 x 10", "2027-01: 3 x 20"]);
    assert.deepEqual(event("refetch_before_closed").map((l) => [l.from, l.closed_before]), [["2026-12-30", CLOSED]]);
  });
});
