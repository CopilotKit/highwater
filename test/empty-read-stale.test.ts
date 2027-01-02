import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { awsCostExplorer, fetchWith, type CeRequest, type CeResponse } from "../src/connectors/aws-cost-explorer/index.ts";
import type { Connector } from "../src/connectors/types.ts";
import { connect, lastRuns, migrate, type Db } from "../src/db.ts";
import { sourceFreshness } from "../src/freshness.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import { addDays } from "../src/time.ts";
import { startWeb } from "../src/web.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * A source whose reads succeed but bring no new day, through the real collector on a real Postgres with a stubbed Cost
 * Explorer. It has booked every day since October and is read daily since December 1; from January 1 on
 * (closed_before), a read asks for January only, and the vendor answers with no rows.
 */
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const PROBLEM = "the source answers, but has no data since Dec 31";

describe("stale source: good reads with no new day", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  /** The newest day the vendor has data for. */
  let vendorHas: string;

  const send = async (req: CeRequest): Promise<CeResponse> => {
    if (req.Metrics.length === 1) return { ResultsByTime: [] };
    const m = { Amount: "10", Unit: "USD" };
    const days: NonNullable<CeResponse["ResultsByTime"]> = [];
    for (let d = req.TimePeriod.Start; d < req.TimePeriod.End && d <= vendorHas; d = addDays(d, 1)) days.push({ TimePeriod: { Start: d }, Groups: [{ Keys: req.GroupBy[1].Key === "USAGE_TYPE" ? ["Compute", "Hours"] : ["acct", "Compute"], Metrics: { UnblendedCost: m, NetUnblendedCost: m } }] });
    return { ResultsByTime: days };
  };
  const stub = { ...awsCostExplorer, fetch: fetchWith(send) } as unknown as Connector;
  const config = (describe: Partial<Connector["describe"]> = {}, enabled = true) => {
    const c = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-10-01 }
connectors:
  cloud: { type: aws-cost-explorer, closed_before: 2027-01-01 }
services:
  aws: { name: AWS, category: cloud, primary_connector: cloud }
`);
    c.connectors[0].connector = { ...stub, describe: { ...stub.describe, ...describe } } as Connector;
    c.connectors[0].enabled = enabled;
    return c;
  };

  const collect = (now: string, c = config(), force = true) =>
    collectOnce({ config: c, db, env: {}, now: new Date(now), fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }), log: () => {}, outputs: new LogOutputs(() => {}), notion: null, force });
  const alert = async () => (await db.query<{ state: string; level: number; text: string }>("select state, level, evidence->>'text' as text from alert where check_name = 'stale_source' order by id desc limit 1")).rows[0];
  const fresh = async (now: string, c = config()) => sourceFreshness(c, await lastRuns(db), new Date(now))[0];
  /** One good read a day at 15:00 UTC, each with the day before as its newest, `late` days later for some. */
  const pastReads = async (from: string, late: Record<string, number> = {}) => {
    for (let d = from; d < "2026-12-31"; d = addDays(d, 1)) {
      await db.query("insert into collector_run (connector, started_at, finished_at, ok, newest_day) values ('cloud', $1, $1, true, $2)", [`${d}T15:00:00Z`, addDays(d, -1 - (late[d] ?? 0))]);
    }
  };

  before(() => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  after(async () => db?.end());
  beforeEach(async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    vendorHas = "2026-12-31";
    await collect("2026-12-31T20:00:00Z");
  });

  it("opens once the lag is past the settling days, gets critical a day later, and closes when data arrives", async () => {
    await pastReads("2026-12-01");
    for (const now of ["2027-01-01T00:10:00Z", "2027-01-02T00:10:00Z", "2027-01-03T23:10:00Z"]) {
      assert.equal((await collect(now)).good, true, now);
      assert.equal(await alert(), undefined, now);
      assert.equal((await fresh(now)).ok, true, now);
    }

    const s = await collect("2027-01-04T00:10:00Z");
    assert.equal(s.sources[0].state, "ok");
    assert.deepEqual(await alert(), { state: "open", level: 1, text: `cloud: ${PROBLEM}` });
    // Like any stale source with an earlier good read: no heartbeat, and the exit code stays 0.
    assert.deepEqual([s.good, s.exitCode], [false, 0]);
    const notDue = await collect("2027-01-04T01:10:00Z", config(), false);
    assert.deepEqual([notDue.sources[0].state, notDue.good, notDue.exitCode], ["skipped", false, 0]);

    const f = await fresh("2027-01-04T01:10:00Z");
    assert.deepEqual([f.ok, f.problem, f.newestDay], [false, PROBLEM, "2026-12-31"]);
    const server = startWeb({ config: config(), db, port: 0, log: () => {}, auth: null, now: () => new Date("2027-01-04T01:10:00Z") });
    try {
      await new Promise((r) => server.once("listening", r));
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`);
      const body = (await res.json()) as { stale: string[]; sources: Record<string, { ok: boolean; problem: string | null }> };
      assert.deepEqual([res.status, body.stale, body.sources.cloud.ok, body.sources.cloud.problem], [503, ["cloud"], false, PROBLEM]);
    } finally {
      server.close();
    }

    await collect("2027-01-05T00:10:00Z");
    assert.equal((await alert()).level, 3);

    vendorHas = "2027-01-04";
    const back = await collect("2027-01-05T06:10:00Z");
    assert.equal((await alert()).state, "closed");
    assert.deepEqual([back.good, (await fresh("2027-01-05T06:10:00Z")).problem], [true, null]);
  });

  it("waits a day longer than the source was ever late before", async () => {
    await pastReads("2026-12-10", { "2026-12-10": 4 }); // its newest day then was 5 days back
    await collect("2027-01-06T00:10:00Z");
    assert.equal(await alert(), undefined);
    await collect("2027-01-07T00:10:00Z");
    assert.equal((await alert()).state, "open");
  });

  describe("no alert, ten days on", () => {
    const silent = async (c = config()) => {
      const s = await collect("2027-01-10T20:00:00Z", c);
      assert.equal(await alert(), undefined);
      assert.equal(s.good, true);
      assert.ok((await fresh("2027-01-10T20:00:00Z", c))?.ok ?? true);
    };

    it("a source that skips days now and then", async () => {
      await pastReads("2026-12-01");
      await db.query("update spend_fact set net_amount = 0, list_amount = 0 where day = '2026-11-15'");
      await silent();
    });

    it("a source read for less than two weeks, whatever history it brought", async () => {
      await pastReads("2026-12-20");
      await silent();
    });

    it("a card or an invoice source, even one that booked every day", async () => {
      await pastReads("2026-12-01");
      await silent(config({ costType: "card" }));
      await silent(config({ costType: "invoice" }));
    });

    it("a disabled source", async () => {
      await pastReads("2026-12-01");
      await silent(config({}, false));
    });
  });
});
