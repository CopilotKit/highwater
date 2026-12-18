import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import * as ReadLoop from "../src/connectors/read-loop.ts";
import { vercel, vercelFacts, type VercelCharge, type VercelOptions } from "../src/connectors/vercel/index.ts";
import { railwayTiming } from "../src/connectors/railway/index.ts";
import { connect, migrate, syncRegistry, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { writeRaw } from "../src/raw-store.ts";
import { deriveAndStore, derivePlan, storeDerived } from "../src/spend/derive.ts";
import { collectOnce } from "../src/spend/run.ts";
import { addDays } from "../src/time.ts";
import type { FetchLike } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * A derive-version rebuild (deriveVersion went up) under the connector's time budget. In production 0.11.9's hourly
 * collect took 15m57s, 10.2 minutes of it Vercel rebuilding its stored history, and the deploy check wants collect_done
 * within 15 minutes. This fake Vercel stores a year of charges (5 projects, 2 products a day, and a month of seats from
 * the 2nd); the earlier version booked each month of seats on its first day. Writing a fact costs 200 ms on a virtual
 * clock (the read loop's), so the whole rebuild is about 13 minutes. Fake fixtures only.
 */
type Json = Record<string, unknown>;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const URL_ = process.env.TEST_DATABASE_URL;
const FACT_WRITE_MS = 200;
const PROJECTS = ["prj_a", "prj_b", "prj_c", "prj_d", "prj_e"];
const PRODUCTS = [
    { sku: "sku_fdt", name: "Fast Data Transfer", category: "Vercel Delivery Network" },
    { sku: "sku_cpu", name: "Fluid Active CPU", category: "Vercel Functions" },
];
const SEATS = 300;

const at = (day: string) => `${day}T08:00:00.000Z`;
/** The charge rows of one day: usage per project and product (one day), and on the 2nd the month's seats. */
function rowsOf(day: string, periodEnd: boolean, factor = 1): VercelCharge[] {
    const n = Number(day.slice(8, 10));
    const rows: VercelCharge[] = [];
    PROJECTS.forEach((p, i) =>
        PRODUCTS.forEach((x, j) => {
            const cost = Math.round((1 + i + j * 0.5 + (n % 7) * 0.25) * factor * 100) / 100;
            rows.push({ BilledCost: cost, EffectiveCost: cost, BillingCurrency: "USD", ChargeCategory: "Usage", ChargePeriodStart: at(day), ...(periodEnd ? { ChargePeriodEnd: at(addDays(day, 1)) } : {}), ServiceName: x.name, x_ServiceCategory: x.category, SkuId: x.sku, Tags: { ProjectId: p, ProjectName: p } });
        }),
    );
    if (n === 2) {
        const next = `${day.slice(0, 5)}${String(Number(day.slice(5, 7)) + 1).padStart(2, "0")}-02`;
        const end = day.slice(5, 7) === "12" ? `${Number(day.slice(0, 4)) + 1}-01-02` : next;
        rows.push({ BilledCost: SEATS, EffectiveCost: SEATS, BillingCurrency: "USD", ChargeCategory: "Purchase", ChargePeriodStart: at(day), ...(periodEnd ? { ChargePeriodEnd: at(end) } : {}), ServiceName: "Pro Seats", x_ServiceCategory: "Subscription Licenses", SkuId: "sku_seat", Tags: null });
    }
    return rows;
}
const daysOf = (from: string, to: string) => {
    const out: string[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
    return out;
};

/** The billing charges API: JSONL rows of each Pacific day in [from, to) (to is noon UTC after the last day). */
function fakeVercel(periodEnd: boolean, factor = 1): FetchLike {
    return async (url) => {
        const u = new URL(url);
        if (u.pathname !== "/v1/billing/charges") return { ok: false, status: 404, json: async () => ({}) };
        const from = u.searchParams.get("from")!.slice(0, 10);
        const to = addDays(u.searchParams.get("to")!.slice(0, 10), -1);
        const text = daysOf(from, to).flatMap((d) => rowsOf(d, periodEnd, factor)).map((r) => JSON.stringify(r)).join("\n");
        return { ok: true, status: 200, json: async () => ({}), text: async () => text };
    };
}

describe("a derive-version rebuild under the connector's time budget (fake Vercel on Postgres)", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
    let db: Db;
    before(async () => {
        refuseUnlessTestDatabase(URL_!);
        db = connect(URL_!);
    });
    after(async () => db?.end());

    const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
connectors:
  vc: { type: vercel, team_id: team_test, auth: { token_env: TEST_VERCEL } }
services:
  vercel: { name: Vercel, vendor: vercel, category: hosting }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
    const env = { TEST_VERCEL: "v", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
    const options = config.connectors[0].options as VercelOptions;

    /** What the earlier version stored: charges Jan 1 to Dec 9 read without their period end, seats booked on the 2nd; then the same days read again with it. */
    async function seed(oldFactor = 1) {
        await db.query("drop schema if exists public cascade; create schema public");
        await migrate(db, MIGRATIONS);
        await syncRegistry(db, config);
        const log = () => {};
        const window = { from: "2026-01-01", to: "2026-12-09", backfill: true };
        const old = await vercel.fetch!({ id: "vc", options, secrets: { token_env: "v" }, window, now: new Date("2026-12-10T20:00:00Z"), fetchImpl: fakeVercel(false, oldFactor), log });
        await writeRaw(db, "vc", { records: old.records, complete: old.complete, covered: { from: window.from, to: window.to }, mode: "initial" });
        await deriveAndStore({ config, db, now: new Date("2026-12-10T20:00:00Z"), log }, config.connectors[0], { from: window.from, to: window.to });
        if (oldFactor === 1) assert.equal(await dayNet("2026-11-02"), Math.round((SEATS + usageNet("2026-11-02")) * 100) / 100, "the earlier version books November's seats on Nov 2");
        const now = await vercel.fetch!({ id: "vc", options, secrets: { token_env: "v" }, window, now: new Date("2026-12-10T20:00:00Z"), fetchImpl: fakeVercel(true), log });
        await writeRaw(db, "vc", { records: now.records, complete: now.complete, covered: { from: window.from, to: window.to }, mode: "initial" });
    }
    const usageNet = (day: string) => rowsOf(day, true).filter((r) => r.SkuId !== "sku_seat").reduce((t, r) => t + Number(r.BilledCost), 0);
    const dayNet = async (day: string) => Math.round(Number((await db.query<{ n: number }>("select coalesce(sum(net_amount), 0)::float8 n from spend_fact where connector = 'vc' and day = $1", [day])).rows[0].n) * 100) / 100;
    const total = async () => Math.round(Number((await db.query<{ n: number }>("select coalesce(sum(net_amount), 0)::float8 n from spend_fact where connector = 'vc'")).rows[0].n) * 100) / 100;
    const done = async () => (await db.query("select 1 from marker where name = 'derive-version#vc#1'")).rows.length > 0;
    /** What the new derive books for Jan 1 through `today`: usage, every closed month of seats spread over its days, the open one through today. */
    const expected = (today: string) => Math.round(vercelFacts(daysOf("2026-01-01", today).flatMap((d) => rowsOf(d, true)), "vercel", "2026-01-01", today).facts.reduce((t, f) => t + f.net, 0) * 100) / 100;

    /** A collect on the virtual clock: each fact written costs FACT_WRITE_MS. */
    function runner(clock: { t: number }, logs: Json[], extra: { collectBudgetMs?: number; readBudgetMs?: number; db?: Db } = {}) {
        return async (now: string) => {
            const t0 = clock.t;
            const log = (m: Json) => {
                logs.push(m);
                if (m.event === "facts_written") clock.t += Number(m.rows ?? 0) * FACT_WRITE_MS;
            };
            const s = await collectOnce({ config, db, env, now: new Date(now), fetchImpl: fakeVercel(true), log, outputs: new LogOutputs(() => {}), notion: null, only: ["vc"], ...extra });
            return { s, ms: clock.t - t0 };
        };
    }

    it("stays within the budget each run, finishes over the next runs, and the total is the new derive's after every run", async () => {
        await seed();
        const readClock = (ReadLoop as { readClock: { now: () => number } }).readClock;
        const saved = { ...readClock };
        const clock = { t: 1_000_000_000 };
        Object.assign(readClock, { now: () => clock.t });
        try {
            const logs: Json[] = [];
            const run = runner(clock, logs);
            const want = expected("2026-12-12");
            const first = await run("2026-12-12T12:00:00Z");
            assert.deepEqual(first.s.sources.map((x) => `${x.connector} ${x.state}`), ["vc ok"]);
            assert.ok(first.ms <= 4 * 60_000, `the first collect took ${(first.ms / 60_000).toFixed(1)} minutes (read and rebuild)`);
            assert.equal(await total(), want, "after the first run");
            let runs = 1;
            for (let h = 13; h <= 22 && !(await done()); h++, runs++) {
                const r = await run(`2026-12-12T${h}:00:00Z`);
                assert.ok(r.ms <= 4 * 60_000, `run ${runs + 1} took ${(r.ms / 60_000).toFixed(1)} minutes`);
                assert.equal(await total(), want, `after run ${runs + 1}`);
            }
            assert.ok(await done(), "the rebuild finished");
            assert.ok(runs > 1, "the rebuild took more than one run");
            // Every closed month of seats is spread over its days: Nov 2 holds a day's part, not the month.
            assert.ok((await dayNet("2026-11-02")) < usageNet("2026-11-02") + SEATS / 20, `Nov 2 holds ${await dayNet("2026-11-02")}`);
            assert.ok(logs.some((l) => l.event === "derive_version_rebuild_progress"), "a run stopped at the budget and said how far it got");
        } finally {
            Object.assign(readClock, saved);
        }
    });

it("the whole collect has its own budget: past it, a pass the read started takes only its first step", async () => {
    await seed();
    const readClock = (ReadLoop as { readClock: { now: () => number } }).readClock;
    const saved = { ...readClock };
    const clock = { t: 1_000_000_000 };
    Object.assign(readClock, { now: () => clock.t });
    try {
        const logs: Json[] = [];
        // A collect budget shorter than the read: the read's facts use it up. The pass takes the step that books the
        // days the read cut (so the total is right), and goes on at the next collect.
        const run = runner(clock, logs, { collectBudgetMs: 5_000 });
        const r = await run("2026-12-12T12:00:00Z");
        assert.deepEqual(r.s.sources.map((x) => `${x.connector} ${x.state}`), ["vc ok"]);
        const progress = logs.filter((l) => l.event === "derive_version_rebuild_progress" && l.connector === "vc");
        assert.deepEqual(progress.map((l) => l.steps), [1]);
        assert.ok(!logs.some((l) => l.event === "derive_version_rebuild_failed"));
        assert.equal(await done(), false);
        assert.equal(await total(), expected("2026-12-12"));
    } finally {
        Object.assign(readClock, saved);
    }
});
    /** Run `fn` with the read loop and Railway on a virtual clock. */
    async function withClock(fn: (clock: { t: number }) => Promise<void>) {
        const readClock = (ReadLoop as { readClock: { now: () => number } }).readClock;
        const saved = { ...readClock };
        const savedRailway = { ...railwayTiming };
        const clock = { t: 1_000_000_000 };
        Object.assign(readClock, { now: () => clock.t });
        Object.assign(railwayTiming, { now: () => clock.t, sleep: async (ms: number) => void (clock.t += ms) });
        try {
            await fn(clock);
        } finally {
            Object.assign(readClock, saved);
            Object.assign(railwayTiming, savedRailway);
        }
    }

    it("a rebuild whose derive changes the dollars (no day where the totals agree) still goes in bounded steps within the budget", async () => {
        // The earlier version stored half of each charge: the stored and the new totals never agree on any day.
        await seed(0.5);
        await withClock(async (clock) => {
            const logs: Json[] = [];
            const run = runner(clock, logs);
            const first = await run("2026-12-12T12:00:00Z");
            assert.deepEqual(first.s.sources.map((x) => `${x.connector} ${x.state}`), ["vc ok"]);
            assert.ok(first.ms <= 4 * 60_000, `the first collect took ${(first.ms / 60_000).toFixed(1)} minutes (read and rebuild)`);
            let runs = 1;
            for (let h = 13; h <= 23 && !(await done()); h++, runs++) {
                const r = await run(`2026-12-12T${h}:00:00Z`);
                assert.ok(r.ms <= 4 * 60_000, `run ${runs + 1} took ${(r.ms / 60_000).toFixed(1)} minutes`);
            }
            assert.ok(await done(), "the rebuild finished");
            assert.equal(await total(), expected("2026-12-12"));
        });
    });

    it("a crash while the rebuild records how far it got keeps the last step's progress", async () => {
        await seed();
        await withClock(async (clock) => {
            const logs: Json[] = [];
            // The first run stops at the budget; in the next, the first write of the progress marker crashes (the connection
            // drops): the progress of the run before must stay.
            await runner(clock, logs)("2026-12-12T12:00:00Z");
            assert.equal((await db.query("select 1 from marker where starts_with(name, 'derive-version-progress#vc#1#')")).rows.length, 1);
            let writes = 0;
            const crashing = new Proxy(db, {
                get(t, p) {
                    if (p === "query")
                        return async (text: unknown, params?: unknown[]) => {
                            if (/insert into marker/.test(String(text)) && (params ?? []).some((x) => String(x).startsWith("derive-version-progress#")) && ++writes === 1) throw new Error("connection terminated");
                            return (t.query as (a: unknown, b?: unknown[]) => Promise<unknown>)(text, params);
                        };
                    const v = Reflect.get(t, p);
                    return typeof v === "function" ? v.bind(t) : v;
                },
            });
            await runner(clock, logs, { db: crashing })("2026-12-12T13:00:00Z");
            assert.ok(logs.some((l) => l.event === "derive_version_rebuild_failed"), "the crash was not a failed try");
            const names = (await db.query<{ name: string }>("select name from marker where starts_with(name, 'derive-version-progress#vc#1#')")).rows.map((r) => r.name);
            assert.equal(names.length, 1, `the progress of the run before was lost: ${JSON.stringify(names)}`);
        });
    });

    it("a connector after one that is always due is not starved: it is read, and its rebuild goes on", async () => {
        await seed();
        const both = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-06-01 }
connectors:
  rw_slow: { type: railway, workspace_id: 019072d5-0000-0000-0000-000000000001, daily_days: 7, auth: { token_env: TEST_RAILWAY } }
  vc: { type: vercel, team_id: team_test, auth: { token_env: TEST_VERCEL } }
services:
  railway: { name: Railway, vendor: railway, category: hosting }
  vercel: { name: Vercel, vendor: vercel, category: hosting }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
        // Railway reads from June, a month of 5 projects in 2 minutes: it stops at its read budget each run, so it is
        // due at every collect, and one month is more than the collect's 2-minute budget here.
        const projects = ["p-a", "p-b", "p-c", "p-d", "p-e"];
        const node = (id: string) => ({ node: { id, name: id, services: { edges: [{ node: { id: `s-${id}`, name: "api" } }] }, environments: { edges: [{ node: { id: "e-prod", name: "production" } }] } } });
        await withClock(async (clock) => {
            const okJ = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
            const vc = fakeVercel(true);
            const vendor: FetchLike = async (url, init) => {
                if (new URL(url).host === "api.vercel.com") return vc(url, init);
                const b = init?.body ? (JSON.parse(init.body) as Json) : null;
                const q = String(b?.query ?? "");
                const v = (b?.variables ?? {}) as Json;
                if (q.includes("projects(")) return okJ({ data: { projects: { pageInfo: { hasNextPage: false }, edges: projects.map(node) } } });
                if (q.includes("workspace(")) return okJ({ data: { workspace: { customer: { invoices: [] } } } });
                if (!q.includes("usage(")) return { ok: false, status: 404, json: async () => ({}) };
                clock.t += 20_000;
                if (JSON.stringify(v.g) === '["PROJECT_ID","SERVICE_ID"]') return okJ({ data: { usage: projects.map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p, serviceId: `s-${p}` } })) } });
                if (JSON.stringify(v.g) === '["PROJECT_ID"]') return okJ({ data: { usage: projects.map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p } })) } });
                return okJ({ data: { usage: [{ measurement: "CPU_USAGE", value: 1440, tags: { serviceId: `s-${v.p}`, environmentId: "e-prod" } }] } });
            };
            const logs: Json[] = [];
            const log = (m: Json) => {
                logs.push(m);
                if (m.event === "facts_written") clock.t += Number(m.rows ?? 0) * FACT_WRITE_MS;
            };
            const states: string[][] = [];
            for (const h of ["12", "13", "14"]) {
                const s = await collectOnce({ config: both, db, env: { ...env, TEST_RAILWAY: "r" }, now: new Date(`2026-12-12T${h}:00:00Z`), fetchImpl: vendor, log, outputs: new LogOutputs(() => {}), notion: null, collectBudgetMs: 2 * 60_000 });
                states.push(s.sources.map((x) => `${x.connector} ${x.state}`));
            }
            const vcRead = states.map((s) => s.includes("vc ok"));
            assert.ok(vcRead[0] || vcRead[1], `vc was not read in two runs in a row: ${JSON.stringify(states)}`);
            const progress = (await db.query("select 1 from marker where starts_with(name, 'derive-version-progress#vc#1#') or name = 'derive-version#vc#1'")).rows.length;
            assert.ok(progress > 0, "vc's rebuild made no progress in three runs");
        });
    });

    it("a read during a rebuild books no new-derive days below where the rebuild got to", async () => {
        await seed();
        // A pass that rebuilt Dec 2 on (Dec 1 ends November's seats, so the totals agree there) and stopped.
        const d = { config, db, now: new Date("2026-12-10T20:00:00Z"), log: () => {} };
        const p = await derivePlan(d, config.connectors[0], { from: "2026-01-01", to: "2026-12-09" });
        await storeDerived(d, config.connectors[0], p, { from: "2026-12-02", to: "2026-12-09" });
        await db.query("insert into marker (name) values ('derive-version-progress#vc#1#2026-12-02#0#0')");
        assert.equal(await total(), expected("2026-12-09"));
        await withClock(async (clock) => {
            // The read derives from Nov 10 (Vercel rebooks its last 32 days); the collect's budget is used before the rebuild goes on.
            const r = await runner(clock, [], { collectBudgetMs: 5_000 })("2026-12-12T12:00:00Z");
            assert.deepEqual(r.s.sources.map((x) => `${x.connector} ${x.state}`), ["vc ok"]);
            assert.equal(await total(), expected("2026-12-12"), "November's seats are booked twice");
        });
    });
});
