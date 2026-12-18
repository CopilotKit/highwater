import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { langsmith, LANGSMITH_KINDS, type LangsmithOptions } from "../src/connectors/langsmith/index.ts";
import { fact } from "../src/connectors/facts.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { connect, finishRun, loadFacts, migrate, startRun, syncRegistry, upsertCardCharges, upsertFacts, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { writeRaw } from "../src/raw-store.ts";
import { collectOnce } from "../src/spend/run.ts";
import type { FetchLike } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * Counts stored before the billed meters were read (records of the earlier version: usage only, no plan, no meters).
 * The derive-version rebuild must not book those months at $0: it keeps their stored facts until the read has stored
 * the months' meters, and the next rebuild books the meters. Fake fixtures.
 */
type Json = unknown;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const URL_ = process.env.TEST_DATABASE_URL;
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const days = (from: string, to: string) => {
    const out: string[] = [];
    for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
    return out;
};
const meter = (name: string, month: string, next: string, value: number) => ({ billable_metric_name: `LangChain Standard Units - ${name}`, start_timestamp: `${month}T00:00:00Z`, end_timestamp: `${next}T00:00:00Z`, value, groups: { "w-prod": value } });
const BILLED: Record<string, Json[]> = {
    "2026-10-01": [meter("Deployment", "2026-10-01", "2026-11-01", 200)],
    "2026-11-01": [meter("Deployment", "2026-11-01", "2026-12-01", 150)],
    "2026-12-01": [meter("Deployment", "2026-12-01", "2027-01-01", 40)],
};

function fake(plan: boolean, failing: string[] = [], started = "2026-10-01", billedCalls: string[] = [], billed: Record<string, Json[]> = BILLED, planMonth = 0): FetchLike {
    return async (url) => {
        const u = new URL(url);
        if (u.pathname === "/api/v1/orgs/current/billing") return ok({ current_plan: plan ? { tier: "plus", started_on: `${started}T00:00:00+00:00` } : null });
        if (u.pathname === "/api/v1/orgs/current/billing/usage") billedCalls.push(u.searchParams.get("starting_on")!.slice(0, 10));
        const m = u.searchParams.get("starting_on")?.slice(0, 10) ?? "";
        // A month before the plan: LangSmith lists the dollar meters with no value (production shape). `planMonth`: the
        // Deployment dollars of a plan month the fixture does not list.
        const none = [{ ...meter("Deployment", m, m, 0), value: null }];
        if (u.pathname === "/api/v1/orgs/current/billing/usage") return failing.includes(m) ? { ok: false, status: 404, json: async () => ({}) } : ok(billed[m] ?? (planMonth && m >= started ? [meter("Deployment", m, m, planMonth)] : none));
        const span = days(u.searchParams.get("start_time")!.slice(0, 10), u.searchParams.get("end_time")!.slice(0, 10)).slice(0, -1);
        const usage = u.searchParams.get("kind") === "langsmith_deployments" ? span.map((d) => ({ time_bucket: `${d}T00:00:00Z`, dimensions: { project_id: "p-a", project_name: "agent-a" }, agent_uptime_seconds: 86_400, nodes_executed: 10 })) : [];
        return ok({ usage });
    };
}

const month = (facts: { connector: string; day: string; net: number }[], m: string) => Math.round(facts.filter((f) => f.connector === "ls" && f.day.startsWith(m)).reduce((t, f) => t + f.net, 0) * 100) / 100;

describe("langsmith on Postgres: the derive-version rebuild never books stored months at $0", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
    let db: Db;
    before(async () => {
        refuseUnlessTestDatabase(URL_!);
        db = connect(URL_!);
        await db.query("drop schema if exists public cascade; create schema public");
        await migrate(db, MIGRATIONS);
    });
    after(async () => db?.end());

    it("months counted before the meters keep their facts, then take the billed meters once they are stored", async () => {
        const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-10-01 }
connectors:
  ls: { type: langsmith, auth: { api_key_env: TEST_LANGSMITH } }
services:
  langsmith: { name: LangSmith, vendor: langsmith, category: ai-tooling }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
        // What the earlier version stored: October and November counts (no plan, no meters) and their facts.
        const options = config.connectors[0].options as LangsmithOptions;
        const log = () => {};
        const read = await langsmith.fetch!({ id: "ls", options, secrets: { api_key_env: "k" }, window: { from: "2026-10-01", to: "2026-11-30", backfill: true }, now: new Date("2026-12-01T20:00:00Z"), fetchImpl: fake(false), log });
        const usage = read.records.filter((r) => r.kind === LANGSMITH_KINDS.usage);
        assert.ok(usage.length > 0);
        await writeRaw(db, "ls", { records: usage, complete: [LANGSMITH_KINDS.usage], covered: { from: "2026-10-01", to: "2026-11-30" }, mode: "initial" });
        const old: FactInput[] = days("2026-10-01", "2026-11-30").map((d) => fact({ service: "langsmith", date: d, path: [{ kind: "account", id: "w-prod", name: "w-prod" }, { kind: "project", id: "p-a", name: "agent-a" }, { kind: "sku", id: "agent_uptime_seconds", name: "Deployment uptime" }], net: 10, quantity: 1440, unit: "minute" }));
        await syncRegistry(db, config);
        await upsertFacts(db, "ls", "metered", old, 2, "2026-12-01");
        assert.equal(month(await loadFacts(db, "2026-10-01"), "2026-10"), 310);

        const env = { TEST_LANGSMITH: "k", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
        const run = (now: string, failing: string[] = [], calls: string[] = []) => collectOnce({ config, db, env, now: new Date(now), fetchImpl: fake(true, failing, "2026-10-01", calls), log: () => {}, outputs: new LogOutputs(() => {}), notion: null, only: ["ls"], force: true });
        // The deploy, while October's meters fail to read: November and December take their meters, October keeps its
        // stored facts (never $0), and its failed read is a gap.
        const first = await run("2026-12-10T20:00:00Z", ["2026-10-01"]);
        let facts = await loadFacts(db, "2026-10-01");
        assert.equal(month(facts, "2026-10"), 310, "October fell to $0 with no meters stored for it");
        assert.deepEqual(first.sources.map((x) => `${x.state} ${x.gaps ?? 0}`), ["ok 1"]);
        assert.equal(month(facts, "2026-11"), 150);
        // The failed month does not hold the read back: the days after it are marked read, and it waits for its retry.
        const cov = await db.query<{ to_day: string }>("select max(to_day)::text as to_day from raw_fetch where connector = 'ls'");
        assert.ok(cov.rows[0].to_day >= "2026-12-01", JSON.stringify(cov.rows));
        const marks = await db.query<{ name: string }>("select name from marker where starts_with(name, 'gap-retry#ls#')");
        assert.deepEqual(marks.rows.map((r) => r.name.split("#").slice(2, 5).join(" ")), ["2026-10-01 2026-10-31 1"]);
        // An hour on, October's retry is not due: its meters are not asked for, and it is still a gap.
        const calls: string[] = [];
        assert.deepEqual((await run("2026-12-10T21:00:00Z", [], calls)).sources.map((x) => `${x.state} ${x.gaps ?? 0}`), ["ok 1"]);
        assert.ok(!calls.includes("2026-10-01"), calls.join(" "));
        // Its retry is due seven hours on: that run reads October's meters; the rebuild, not done while rows waited for meters, books them.
        assert.deepEqual((await run("2026-12-11T03:00:00Z")).sources.map((x) => `${x.state} ${x.gaps ?? 0}`), ["ok 0"]);
        facts = await loadFacts(db, "2026-10-01");
        assert.equal(month(facts, "2026-10"), 200);
        assert.equal(month(facts, "2026-11"), 150);
        assert.equal(month(facts, "2026-12"), 40);
    });

    it("after a deploy, the rebuild waits for the read; plan months take their billed meters, earlier months the card charge", async () => {
        // The 0.11.7 shape: counts stored by the earlier version for Jan to Nov, with their usage-times-price facts; the
        // collector runs hourly and LangSmith is read every six hours. The rebuild used its tries on the hourly runs
        // before the first read and was given up, so the months kept the old estimates. The plan started Apr 1: before
        // it, the billing API has no dollars for a month (a meter with no value, or a partial one, as in March), and the
        // card charge posted the next month (in arrears; a seat fee can come as its own charge) is the month's dollars.
        const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-01-01 }
connectors:
  ls_prod: { type: langsmith, auth: { api_key_env: TEST_LANGSMITH } }
services:
  langsmith: { name: LangSmith, vendor: langsmith, category: ai-tooling }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
        const options = config.connectors[0].options as LangsmithOptions;
        const read = await langsmith.fetch!({ id: "ls_prod", options, secrets: { api_key_env: "k" }, window: { from: "2026-01-01", to: "2026-11-30", backfill: true }, now: new Date("2026-12-01T20:00:00Z"), fetchImpl: fake(false), log: () => {} });
        await writeRaw(db, "ls_prod", { records: read.records.filter((r) => r.kind === LANGSMITH_KINDS.usage), complete: [LANGSMITH_KINDS.usage], covered: { from: "2026-01-01", to: "2026-11-30" }, mode: "initial" });
        const old = days("2026-01-01", "2026-11-30").map((d) => fact({ service: "langsmith", date: d, path: [{ kind: "account", id: "w-prod", name: "w-prod" }, { kind: "project", id: "p-a", name: "agent-a" }, { kind: "sku", id: "agent_uptime_seconds", name: "Deployment uptime" }], net: 10, quantity: 1440, unit: "minute" }));
        await syncRegistry(db, config);
        await upsertFacts(db, "ls_prod", "metered", old, 2, "2026-12-01");
        // The card ledger: February's usage charged Mar 4, March's Apr 2 plus a seat fee Apr 4; nothing for January.
        const charge = (id: string, date: string, amount: number) => ({ externalId: id, service: "langsmith", date, amount, card: null, cardLast4: null, cardholder: null });
        await upsertCardCharges(db, "brex", [charge("c-feb", "2026-03-04", 120), charge("c-mar", "2026-04-02", 110), charge("c-mar-seat", "2026-04-04", 39)]);
        await finishRun(db, await startRun(db, "ls_prod", new Date("2026-12-17T05:00:00Z")), true, 1, 0, "2026-11-30", null);
        const prod = (facts: { connector: string; day: string; net: number }[], m: string) => Math.round(facts.filter((f) => f.connector === "ls_prod" && f.day.startsWith(m)).reduce((t, f) => t + f.net, 0) * 100) / 100;
        const env = { TEST_LANGSMITH: "k", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
        const billed = { ...BILLED, "2026-03-01": [meter("Deployment", "2026-03-01", "2026-04-01", 7)] };
        const run = (now: string) => collectOnce({ config, db, env, now: new Date(now), fetchImpl: fake(true, [], "2026-04-01", [], billed, 100), log: () => {}, outputs: new LogOutputs(() => {}), notion: null, only: ["ls_prod"] });
        // Hourly runs before LangSmith is due: nothing is read, and the rebuild does not use its tries.
        for (const h of ["06", "07", "08"]) assert.deepEqual((await run(`2026-12-17T${h}:00:00Z`)).sources.map((x) => x.state), ["skipped"]);
        // The first read: the billed reads of the six latest plan months with counts (Jun to Nov) and December.
        const first = await run("2026-12-17T11:10:00Z");
        assert.deepEqual(first.sources.map((x) => x.state), ["ok"]);
        let facts = await loadFacts(db, "2026-01-01");
        assert.equal(prod(facts, "2026-10"), 200, "October kept the usage-times-price estimate");
        assert.equal(prod(facts, "2026-11"), 150);
        assert.equal(prod(facts, "2026-12"), 40);
        assert.equal(prod(facts, "2026-07"), 100);
        // Before the plan: the card charge of the next month, not $0, not the partial meter.
        assert.equal(prod(facts, "2026-03"), 149);
        assert.equal(prod(facts, "2026-02"), 120);
        // April and May are not read yet: they keep their stored facts.
        assert.equal(prod(facts, "2026-04"), 300, "a month whose billed read is not stored yet lost its facts");
        // January has neither: a visible gap on the run.
        const gaps = await db.query<{ gaps: string | null }>("select gaps from collector_run where connector = 'ls_prod' order by id desc limit 1");
        assert.match(gaps.rows[0].gaps ?? "", /2026-01-01\.\.2026-01-31/);
        // The next read stores April and May: the rebuild is done.
        assert.deepEqual((await run("2026-12-17T17:10:00Z")).sources.map((x) => x.state), ["ok"]);
        facts = await loadFacts(db, "2026-01-01");
        assert.equal(prod(facts, "2026-04"), 100);
        const counts = await db.query<{ n: string }>("select count(*) as n from spend_fact where connector = 'ls_prod' and day between '2026-01-01' and '2026-01-31' and quantity > 0");
        assert.ok(Number(counts.rows[0].n) > 0, "the counts stay");
        const markers = (await db.query<{ name: string }>("select name from marker where name like 'derive-version%ls_prod%'")).rows.map((r) => r.name);
        assert.deepEqual(markers.filter((n) => n.startsWith("derive-version-failed")), []);
        assert.ok(markers.some((n) => n.startsWith("derive-version#ls_prod#")), markers.join(" "));
    });

    it("reads a closed month's billed meters once: later runs read only the window's months", async () => {
        const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-11-01 }
connectors:
  ls_old: { type: langsmith, auth: { api_key_env: TEST_LANGSMITH } }
services:
  langsmith: { name: LangSmith, vendor: langsmith, category: ai-tooling }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
        const env = { TEST_LANGSMITH: "k", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
        const run = async (now: string) => {
            const calls: string[] = [];
            const r = await collectOnce({ config, db, env, now: new Date(now), fetchImpl: fake(true, [], "2024-01-01", calls), log: () => {}, outputs: new LogOutputs(() => {}), notion: null, only: ["ls_old"], force: true });
            assert.deepEqual(r.sources.map((x) => x.state), ["ok"]);
            return calls;
        };
        // The first run reads each month with counts once (Nov and Dec 2026), not every month of the plan.
        assert.deepEqual(await run("2026-12-10T20:00:00Z"), ["2026-11-01", "2026-12-01"]);
        // The next run reads only December, the window's month.
        assert.deepEqual(await run("2026-12-10T21:00:00Z"), ["2026-12-01"]);
    });

    it("a rebuild that books months from card charges runs after the card source is read in the same run: never $0 for one run", async () => {
        // A database of its own: the tests above store LangSmith card charges.
        await db.query("drop schema if exists public cascade; create schema public");
        await migrate(db, MIGRATIONS);
        // LangSmith is first in the config and Brex second. Months before the plan (Apr 1) take the card charges posted
        // the next month; the deploy's first collect is the first time Brex is read, so they are stored by Brex's turn.
        const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-01-01 }
connectors:
  ls_dep: { type: langsmith, auth: { api_key_env: TEST_LANGSMITH } }
  cards:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants:
      - { match: "^langchain", service: langsmith }
services:
  langsmith: { name: LangSmith, vendor: langsmith, category: ai-tooling }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
        const options = config.connectors[0].options as LangsmithOptions;
        const read = await langsmith.fetch!({ id: "ls_dep", options, secrets: { api_key_env: "k" }, window: { from: "2026-01-01", to: "2026-11-30", backfill: true }, now: new Date("2026-12-01T20:00:00Z"), fetchImpl: fake(false), log: () => {} });
        await writeRaw(db, "ls_dep", { records: read.records.filter((r) => r.kind === LANGSMITH_KINDS.usage), complete: [LANGSMITH_KINDS.usage], covered: { from: "2026-01-01", to: "2026-11-30" }, mode: "initial" });
        const old = days("2026-01-01", "2026-11-30").map((d) => fact({ service: "langsmith", date: d, path: [{ kind: "account", id: "w-prod", name: "w-prod" }, { kind: "project", id: "p-a", name: "agent-a" }, { kind: "sku", id: "agent_uptime_seconds", name: "Deployment uptime" }], net: 10, quantity: 1440, unit: "minute" }));
        await syncRegistry(db, config);
        await upsertFacts(db, "ls_dep", "metered", old, 2, "2026-12-01");
        const tx = (id: string, day: string, cents: number) => ({ id, card_id: "card-ai", description: "LANGCHAIN INC", amount: { amount: cents, currency: "USD" }, posted_at_date: day, type: "PURCHASE", merchant: { raw_descriptor: "LANGCHAIN INC", mcc: "7372" } });
        const txs = [tx("c-feb", "2026-03-04", 12000), tx("c-mar", "2026-04-02", 11000), tx("c-mar-seat", "2026-04-04", 3900)];
        const billed = { ...BILLED, "2026-03-01": [meter("Deployment", "2026-03-01", "2026-04-01", 7)] };
        const ls = fake(true, [], "2026-04-01", [], billed, 100);
        const vendors: FetchLike = async (url, init) => {
            const u = new URL(url);
            if (u.host === "api.brex.com" && u.pathname === "/v2/cards") return ok({ items: [{ id: "card-ai", card_name: "AI tools", status: "ACTIVE", spend_controls: null }], next_cursor: null });
            if (u.host === "api.brex.com") return ok({ items: txs, next_cursor: null });
            return ls(url, init);
        };
        const dep = (facts: { connector: string; day: string; net: number }[], m: string) => Math.round(facts.filter((f) => f.connector === "ls_dep" && f.day.startsWith(m)).reduce((t, f) => t + f.net, 0) * 100) / 100;
        const env = { TEST_LANGSMITH: "k", TEST_BREX: "b", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
        const s = await collectOnce({ config, db, env, now: new Date("2026-12-17T11:10:00Z"), fetchImpl: vendors, log: () => {}, outputs: new LogOutputs(() => {}), notion: null, only: ["ls_dep", "cards"] });
        assert.deepEqual(s.sources.map((x) => `${x.connector} ${x.state}`).sort(), ["cards ok", "ls_dep ok"]);
        const facts = await loadFacts(db, "2026-01-01");
        assert.equal(dep(facts, "2026-02"), 120, "February was booked without its card charge");
        assert.equal(dep(facts, "2026-03"), 149, "March was booked without its card charges");
        const gaps = (await db.query<{ gaps: string | null }>("select gaps from collector_run where connector = 'ls_dep' order by id desc limit 1")).rows[0].gaps ?? "";
        assert.doesNotMatch(gaps, /2026-02-01\.\.2026-02-28/);
    });
});
