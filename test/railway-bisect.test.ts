import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import * as R from "../src/connectors/railway/index.ts";
import type { CollectContext, FactInput, ReadGap } from "../src/connectors/types.ts";
import { connect, lastRuns, loadFacts, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { readClock } from "../src/connectors/read-loop.ts";
import * as Run from "../src/spend/run.ts";
import { collectOnce, gapRetryWaitMs } from "../src/spend/run.ts";
import type { FetchLike } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * Railway sometimes answers one project's usage query with "Problem processing request" (HTTP 200 GraphQL error). A
 * whole month (or billing period) of that project was then one gap, read again every few hours with every other
 * project. The connector now splits the failed span in halves, down to single days, and a single day per measurement,
 * stores every part that reads, and leaves only the parts that still fail as gaps. Invented ids only.
 */

type Json = Record<string, unknown>;
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const PROBLEM = { errors: [{ message: "Problem processing request" }], data: null };
const WS = "019072d5-0000-0000-0000-000000000001";
const OPTIONS = { service: "railway", workspace_id: WS, prices: {}, invoice_items: {}, daily_days: 7, backfill_months_per_run: 6, auth: { token_env: "RAILWAY_USAGE_TOKEN" } } as R.RailwayOptions;
const BAD_DAY = "2026-10-20";
const DAY_MS = 86_400_000;

/** Whole UTC days between two instants: the fake answers each measurement with 1,440 a day. */
const days = (s: string, e: string) => (Date.parse(e) - Date.parse(s)) / DAY_MS;
/** [s, e) holds part of `day`. */
const holds = (s: string, e: string, day: string) => Date.parse(s) < Date.parse(`${day}T00:00:00.000Z`) + DAY_MS && Date.parse(e) > Date.parse(`${day}T00:00:00.000Z`);

/**
 * Two projects. p-hbr's usage query fails whenever its span holds BAD_DAY: for every measurement, or (`measurement`) only
 * when that measurement is asked for. `transient`: only its first query fails. `healthy`: none fails. `bad`: another bad
 * day. `fails`: p-hbr's query fails when it says so (instead of the rules above). `status`: fail with that HTTP status, not
 * the GraphQL processing error. `invoices`: the workspace's invoices.
 */
function fakeRailway(o: { measurement?: string; transient?: boolean; healthy?: boolean; bad?: string; fails?: (s: string, e: string, m: string[]) => boolean; status?: number; invoices?: unknown[] } = {}) {
    const s = { usage: 0, failed: 0, hbr: [] as string[] };
    const fetchImpl: FetchLike = async (_url, init) => {
        const b = init?.body ? (JSON.parse(init.body) as Json) : null;
        const q = String(b?.query ?? "");
        const v = (b?.variables ?? {}) as Json;
        const node = (id: string, name: string) => ({ node: { id, name, services: { edges: [{ node: { id: `s-${id}`, name: "api" } }] }, environments: { edges: [{ node: { id: "e-prod", name: "production" } }] } } });
        if (q.includes("projects(")) return ok({ data: { projects: { pageInfo: { hasNextPage: false }, edges: [node("p-hbr", "harbor"), node("p-web", "website")] } } });
        if (q.includes("workspace(")) return ok({ data: { workspace: { customer: { invoices: o.invoices ?? [], currentUsage: null, billingPeriod: null } } } });
        if (!q.includes("usage(")) return { ok: false, status: 404, json: async () => ({}) };
        s.usage++;
        const m = v.m as string[];
        if (JSON.stringify(v.g) === '["PROJECT_ID"]') return ok({ data: { usage: ["p-hbr", "p-web"].map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p } })) } });
        const span = String(v.s);
        const end = String(v.e);
        if (v.p === "p-hbr") s.hbr.push(`${span}..${end}`);
        const fail = o.fails ? o.fails(span, end, m) : holds(span, end, o.bad ?? BAD_DAY) && (!o.measurement || m.includes(o.measurement)) && (!o.transient || s.failed === 0);
        if (!o.healthy && v.p === "p-hbr" && fail) {
            s.failed++;
            return o.status ? { ok: false, status: o.status, json: async () => ({}) } : ok(PROBLEM);
        }
        return ok({ data: { usage: m.map((x) => ({ measurement: x, value: 1440 * days(span, end), tags: { serviceId: `s-${v.p}`, environmentId: "e-prod" } })) } });
    };
    return { fetchImpl, s };
}

function ctx(fetchImpl: FetchLike, logs: Json[] = [], window = { from: "2026-10-01", to: "2026-10-31" }): CollectContext<R.RailwayOptions> {
    return { id: "rw", options: OPTIONS, secrets: { token_env: "t" }, window: { ...window, backfill: false }, now: new Date("2026-12-17T20:00:00Z"), fetchImpl, log: (m) => logs.push(m), readCache: new Map() };
}

const usageOf = (records: { kind: string; key: string; payload: unknown }[], project: string) =>
    records.filter((r) => r.kind === R.RAILWAY_KINDS.usage && r.key.endsWith(`|${project}`)).flatMap((r) => (r.payload as { rows: R.RailwayUsage[] }).rows);
/** Every day a row covers, by its first and last day. */
const daysOf = (rows: R.RailwayUsage[]) => new Set(rows.flatMap((u) => {
    const out: string[] = [];
    for (let d = u.day; d <= u.to; d = new Date(Date.parse(`${d}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10)) out.push(d);
    return out;
}));
const outGaps = (gaps: ReadGap[] | undefined) => (gaps ?? []).filter((g) => g.what.startsWith("project harbor"));

describe("railway: a span that fails on one day is split until only that day is a gap", () => {
    it("stores every day of the month but the bad one, and the bad day is a single-day gap", async () => {
        const f = fakeRailway();
        const logs: Json[] = [];
        const out = await R.railway.fetch!(ctx(f.fetchImpl, logs));
        assert.deepEqual(outGaps(out.gaps), [{ from: BAD_DAY, to: BAD_DAY, what: "project harbor", error: "railway /graphql/v2 usage failed (HTTP 200): Problem processing request", retry: true, persistentRetryHours: 24 }]);
        const rows = usageOf(out.records, "p-hbr");
        const covered = daysOf(rows);
        assert.equal(covered.has(BAD_DAY), false, "the bad day has no row");
        for (let d = 1; d <= 31; d++) {
            const day = `2026-10-${String(d).padStart(2, "0")}`;
            if (day !== BAD_DAY) assert.ok(covered.has(day), `${day} stored`);
        }
        // 30 good days of each of the 5 measurements, at 1,440 a day.
        for (const m of Object.keys(R.MEASUREMENTS)) assert.equal(rows.filter((u) => u.measurement === m).reduce((t, u) => t + (u.value ?? 0), 0), 30 * 1440, m);
        // Every part is kept in the project-month's one record, so a later good read of the month replaces it whole.
        assert.deepEqual(out.records.filter((r) => r.kind === R.RAILWAY_KINDS.usage).map((r) => r.key).sort(), ["2026-10-01|2026-10-31|p-hbr", "2026-10-01|2026-10-31|p-web"]);
        // The other project is read whole, as before.
        assert.deepEqual(usageOf(out.records, "p-web").map((u) => `${u.day}..${u.to} ${u.value}`), Object.keys(R.MEASUREMENTS).map(() => `2026-10-01..2026-10-31 ${31 * 1440}`));
        assert.ok(logs.some((l) => l.event === "railway_usage_bisect" && l.project === "p-hbr" && l.bad === 1));
        // A month to one day: about 2 queries per halving, then the day per measurement.
        assert.ok(f.s.usage <= 20, `${f.s.usage} usage queries`);
    });

    it("the derived facts leave out only the bad day of the failing project", async () => {
        const out = await R.railway.collect!(ctx(fakeRailway().fetchImpl));
        const harbor = (f: FactInput) => f.path[0]?.name === "harbor";
        const dayList = new Set(out.facts.filter(harbor).map((f) => f.date));
        assert.equal(dayList.has(BAD_DAY), false);
        assert.ok(dayList.has("2026-10-19") && dayList.has("2026-10-21") && dayList.has("2026-10-01") && dayList.has("2026-10-31"));
        assert.ok(out.facts.some((f) => f.path[0]?.name === "website" && f.date === BAD_DAY));
    });

    it("a day that fails for one measurement only keeps the day's other measurements", async () => {
        const out = await R.railway.fetch!(ctx(fakeRailway({ measurement: "DISK_USAGE_GB" }).fetchImpl));
        assert.deepEqual(outGaps(out.gaps).map((g) => `${g.from}..${g.to} ${g.what}`), [`${BAD_DAY}..${BAD_DAY} project harbor (Volume storage)`]);
        const rows = usageOf(out.records, "p-hbr");
        assert.equal(rows.filter((u) => u.measurement === "DISK_USAGE_GB").reduce((t, u) => t + (u.value ?? 0), 0), 30 * 1440);
        assert.equal(rows.filter((u) => u.measurement === "CPU_USAGE").reduce((t, u) => t + (u.value ?? 0), 0), 31 * 1440);
    });

    it("a failure that does not come back leaves no gap, and the month is stored as one read of it would be", async () => {
        const out = await R.railway.fetch!(ctx(fakeRailway({ transient: true }).fetchImpl));
        assert.deepEqual(outGaps(out.gaps), []);
        assert.deepEqual(usageOf(out.records, "p-hbr").map((u) => `${u.day}..${u.to} ${u.measurement} ${u.value}`).sort(), Object.keys(R.MEASUREMENTS).map((m) => `2026-10-01..2026-10-31 ${m} ${31 * 1440}`).sort());
    });

    it("a retried day is read with its whole period, so its record is the period's", () => {
        const bounds = ["2026-10-13T23:09:58.000Z", "2026-11-13T23:09:58.000Z", "2026-12-13T23:09:58.000Z"];
        assert.deepEqual(R.railwaySpanPlan(BAD_DAY, BAD_DAY, "2026-12-17", 7, bounds).spans, [{ from: "2026-10-13", to: "2026-11-12", month: true, s: bounds[0], e: bounds[1] }]);
        assert.deepEqual(R.railwaySpanPlan(BAD_DAY, BAD_DAY, "2026-12-17", 7).spans, [{ from: "2026-10-01", to: "2026-10-31", month: true }]);
    });

    it("a period's last day read on its own is spread to the period's end, as a whole read of the period is", async () => {
        // Billing period Oct 13 23:09:58 -> Nov 13 23:09:58 UTC. A bad Nov 11 leaves Nov 12 as its own part, queried up to
        // the period's end (Nov 13 23:09:58): its usage runs into Nov 13, so Nov 13 holds its share.
        const P0 = "2026-10-13T23:09:58.000Z";
        const P1 = "2026-11-13T23:09:58.000Z";
        const invoices = [{ invoiceId: "inv-oct", periodStart: P0, periodEnd: P1, total: 100_000, status: "paid", spendCommitmentPrepayment: false, items: [] }];
        const f = fakeRailway({ bad: "2026-11-11", invoices });
        const c = ctx(f.fetchImpl, [], { from: "2026-10-13", to: "2026-11-12" });
        const read = await R.railway.fetch!(c);
        const out = R.deriveRailway(read.records, { ...c, window: { from: "2026-10-13", to: "2026-11-14", backfill: false } });
        const harbor = out.facts.filter((x) => x.path[0]?.name === "harbor");
        const on = (day: string) => Math.round(harbor.filter((x) => x.date === day && x.path.at(-1)?.id === "CPU_USAGE").reduce((t, x) => t + (x.quantity ?? 0), 0));
        assert.equal(on("2026-11-11"), 0, "the bad day");
        // Nov 12 00:00 -> Nov 13 23:09:58 is 47.17 hours of 1,440 vCPU-minutes a day: 1,440 on Nov 12, 1,390 on Nov 13.
        assert.equal(on("2026-11-12"), 1440);
        assert.equal(on("2026-11-13"), 1390);
        // A whole read of the same period (website) is spread the same way.
        assert.ok(out.facts.some((x) => x.path[0]?.name === "website" && x.date === "2026-11-13"));
    });

    it("an unreadable day is retried after 6 hours, and only after it failed again a day later, then less often", () => {
        const gapRetryWait = (Run as { gapRetryWait?: (tries: number, g: { retryAfterHours?: number; persistentRetryHours?: number }) => number }).gapRetryWait;
        assert.equal(typeof gapRetryWait, "function", "spend/run.ts exports gapRetryWait");
        if (!gapRetryWait) return;
        const piece = { persistentRetryHours: 24 };
        assert.equal(gapRetryWait(1, piece), 6 * 3_600_000);
        assert.equal(gapRetryWait(2, piece), DAY_MS);
        assert.equal(gapRetryWait(3, piece), 2 * DAY_MS);
        assert.equal(gapRetryWait(9, piece), 7 * DAY_MS);
        assert.equal(gapRetryWait(1, {}), 6 * 3_600_000);
        assert.equal(gapRetryWait(5, { retryAfterHours: 0 }), 0);
        assert.equal(gapRetryWaitMs(1), 6 * 3_600_000);
    });

    it("a transient failure (HTTP 503) is not split and is read again at the next run", async () => {
        const f = fakeRailway({ status: 503 });
        const logs: Json[] = [];
        const out = await R.railway.fetch!(ctx(f.fetchImpl, logs));
        assert.deepEqual(outGaps(out.gaps), [{ from: "2026-10-01", to: "2026-10-31", what: "project harbor", error: "railway /graphql/v2 usage failed (HTTP 503)", retry: true, retryAfterHours: 0 }]);
        assert.ok(!logs.some((l) => l.event === "railway_usage_bisect"), "not split");
        // p-hbr is asked only for its whole month (the HTTP client retries a 5xx itself).
        assert.ok(f.s.hbr.length > 0 && f.s.hbr.every((x) => x === "2026-10-01T00:00:00.000Z..2026-11-01T00:00:00.000Z"), JSON.stringify(f.s.hbr));
        assert.deepEqual(usageOf(out.records, "p-hbr"), []);
    });

    it("parts the split could not query (its time is used) are read again at the next run, not a day later", async () => {
        const f = fakeRailway();
        // The read's clock is its usage queries so far: time is up after the 4th (workspace, month, first half, second half).
        const saved = readClock.now;
        readClock.now = () => f.s.usage;
        try {
            const c = { ...ctx(f.fetchImpl), deadline: 4 };
            const out = await R.railway.fetch!(c);
            assert.deepEqual(outGaps(out.gaps).map((g) => ({ from: g.from, to: g.to, retryAfterHours: g.retryAfterHours, persistentRetryHours: g.persistentRetryHours })), [{ from: "2026-10-17", to: "2026-10-31", retryAfterHours: 0, persistentRetryHours: undefined }]);
            // The first half was read and stored.
            assert.equal(usageOf(out.records, "p-hbr").filter((u) => u.measurement === "CPU_USAGE").reduce((t, u) => t + (u.value ?? 0), 0), 16 * 1440);
        } finally {
            readClock.now = saved;
        }
    });
});

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

describe("railway on Postgres: a bad day is a one-day gap, retried a day later with its whole month", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
    let db: Db;
    before(async () => {
        refuseUnlessTestDatabase(URL_!);
        db = connect(URL_!);
        await db.query("drop schema if exists public cascade; create schema public");
        await migrate(db, MIGRATIONS);
    });
    after(async () => db?.end());

    it("stores the month but the bad day, shows only that day as a gap, and a clean retry stores the month once", async () => {
        const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-10-01 }
connectors:
  rw_bis: { type: railway, workspace_id: ${WS}, daily_days: 7, auth: { token_env: TEST_RAILWAY } }
services:
  railway: { name: Railway, vendor: railway, category: hosting }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
        const env = { TEST_RAILWAY: "r", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
        const logs: Json[] = [];
        const run = (fetchImpl: FetchLike, now: string) => collectOnce({ config, db, env, now: new Date(now), fetchImpl, log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, only: ["rw_bis"], force: true });
        // Both projects use the same every day, at the published rates (no invoice): one project-day is `perDay`.
        const perDay = 1440 * (20 / 43_200 + 10 / 43_200 + 0.05 + 0.15 / 43_200 + 0.15 / 43_200);
        const october = async () => Math.round((await loadFacts(db, "2026-10-01")).filter((f) => f.connector === "rw_bis" && f.day <= "2026-10-31").reduce((t, f) => t + f.net, 0) * 100) / 100;
        const outRecords = async () => (await db.query<{ key: string }>("select key from raw_record where connector = 'rw_bis' and kind = 'railway.usage' and key like '%|p-hbr' and day <= '2026-10-31'")).rows.map((r) => r.key);

        const first = await run(fakeRailway().fetchImpl, "2026-12-12T21:00:00Z");
        assert.deepEqual(first.sources.map((x) => `${x.connector} ${x.state} ${x.gaps ?? 0}`), ["rw_bis ok 1"]);
        assert.match((await lastRuns(db)).get("rw_bis")?.gaps ?? "", /^project harbor 2026-10-20\.\.2026-10-20: .*Problem processing request$/);
        // The first failure is retried after 6 hours, like any retry gap.
        assert.ok(logs.some((l) => l.event === "gap_retry_scheduled" && l.from === BAD_DAY && l.to === BAD_DAY && l.tries === 1 && l.next === "2026-12-13T03:00:00.000Z"));
        assert.ok(Math.abs((await october()) - 61 * perDay) < 0.5, `October ${await october()} vs ${61 * perDay}`);
        assert.deepEqual(await outRecords(), ["2026-10-01|2026-10-31|p-hbr"]);

        // Four hours on, the retry is not due: still a one-day gap, and October is not read again.
        let asked = logs.length;
        const second = await run(fakeRailway().fetchImpl, "2026-12-13T01:00:00Z");
        assert.deepEqual(second.sources.map((x) => `${x.connector} ${x.state} ${x.gaps ?? 0}`), ["rw_bis ok 1"]);
        assert.match((await lastRuns(db)).get("rw_bis")?.gaps ?? "", /project harbor 2026-10-20\.\.2026-10-20: failed 1 time\(s\)/);
        assert.ok(!logs.slice(asked).some((l) => l.event === "railway_cost_read" && l.from === "2026-10-01"));

        // Seven hours on it is due, and fails again: a second run, so now it waits a day.
        const again = await run(fakeRailway().fetchImpl, "2026-12-13T04:00:00Z");
        assert.deepEqual(again.sources.map((x) => `${x.connector} ${x.state} ${x.gaps ?? 0}`), ["rw_bis ok 1"]);
        assert.ok(logs.some((l) => l.event === "gap_retry_scheduled" && l.from === BAD_DAY && l.tries === 2 && l.next === "2026-12-14T04:00:00.000Z"));
        asked = logs.length;
        await run(fakeRailway().fetchImpl, "2026-12-13T22:00:00Z");
        assert.ok(!logs.slice(asked).some((l) => l.event === "railway_cost_read" && l.from === "2026-10-01"), "not due before a day");

        // A day after the second failure it is due: the whole of October is read again (one record per project-month), cleanly.
        const third = await run(fakeRailway({ healthy: true }).fetchImpl, "2026-12-14T05:00:00Z");
        assert.deepEqual(third.sources.map((x) => `${x.connector} ${x.state} ${x.gaps ?? 0}`), ["rw_bis ok 0"]);
        assert.ok(logs.some((l) => l.event === "railway_cost_read" && l.from === "2026-10-01" && l.to === "2026-10-31"));
        assert.deepEqual(await outRecords(), ["2026-10-01|2026-10-31|p-hbr"]);
        assert.ok(Math.abs((await october()) - 62 * perDay) < 0.5, `October ${await october()} vs ${62 * perDay}`);
    });

    it("a part read on a later run is merged with the parts stored before, by day and measurement: no read is dropped, every missing piece is a gap", async () => {
        const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-10-01 }
connectors:
  rw_mrg: { type: railway, workspace_id: ${WS}, daily_days: 7, auth: { token_env: TEST_RAILWAY } }
services:
  railway: { name: Railway, vendor: railway, category: hosting }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
        const env = { TEST_RAILWAY: "r", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
        const run = (fetchImpl: FetchLike, now: string) => collectOnce({ config, db, env, now: new Date(now), fetchImpl, log: () => {}, outputs: new LogOutputs(() => {}), notion: null, only: ["rw_mrg"], force: true });
        /** p-hbr fails (Railway could not process it) on `day` for measurement `m`. */
        const failsOn = (day: string, m: string) => fakeRailway({ fails: (s, e, ms) => holds(s, e, day) && ms.includes(m) }).fetchImpl;
        const stored = async () => {
            const r = await db.query<{ payload: { rows: R.RailwayUsage[] } }>("select payload from raw_record where connector = 'rw_mrg' and kind = 'railway.usage' and key = '2026-10-01|2026-10-31|p-hbr'");
            const rows = r.rows.flatMap((x) => x.payload.rows);
            const sum = (m: string) => rows.filter((u) => u.measurement === m).reduce((t, u) => t + (u.value ?? 0), 0) / 1440;
            return { records: r.rows.length, cpu: sum("CPU_USAGE"), memory: sum("MEMORY_USAGE_GB"), disk: sum("DISK_USAGE_GB") };
        };

        // Run 1: Oct 5's vCPU fails. Every other day and measurement is stored; Oct 5's vCPU is a gap.
        await run(failsOn("2026-10-05", "CPU_USAGE"), "2026-12-12T21:00:00Z");
        assert.deepEqual(await stored(), { records: 1, cpu: 30, memory: 31, disk: 31 });
        assert.equal((await lastRuns(db)).get("rw_mrg")?.gaps, "project harbor (vCPU) 2026-10-05..2026-10-05: railway /graphql/v2 usage failed (HTTP 200): Problem processing request");

        // Run 2, when that retry is due: Oct 5's vCPU reads now, but Oct 20's memory fails. Both reads are kept: vCPU
        // is whole again, memory misses Oct 20 only, and Oct 20's memory is the only gap.
        await run(failsOn("2026-10-20", "MEMORY_USAGE_GB"), "2026-12-13T04:00:00Z");
        assert.deepEqual(await stored(), { records: 1, cpu: 31, memory: 30, disk: 31 });
        assert.equal((await lastRuns(db)).get("rw_mrg")?.gaps, "project harbor (Memory) 2026-10-20..2026-10-20: railway /graphql/v2 usage failed (HTTP 200): Problem processing request");

        // Run 3, when that retry is due, reads cleanly: the month is whole and there is no gap.
        await run(fakeRailway({ healthy: true }).fetchImpl, "2026-12-13T11:00:00Z");
        assert.deepEqual(await stored(), { records: 1, cpu: 31, memory: 31, disk: 31 });
        assert.equal((await lastRuns(db)).get("rw_mrg")?.gaps ?? null, null);
    });
});
