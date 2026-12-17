import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { railway, railwayFacts, type RailwayOptions, type RailwayUsage } from "../src/connectors/railway/index.ts";
import type { CollectContext, FactInput } from "../src/connectors/types.ts";
import { connect, loadFacts, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import type { FetchLike } from "../src/types.ts";
import { fixture, refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * Dollars come from what the provider reports, never from usage times a price kept here. Railway: a closed billing
 * period's usage dollars are its invoice's, split over projects, services and environments by usage share; the open
 * period scales to Railway's own current-usage dollars. Invented ids and amounts only.
 */

type Json = Record<string, unknown>;
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const missing = { ok: false, status: 404, json: async () => ({}) };

const BY_PROJECT = [{ measurement: "CPU_USAGE", value: 43_200, tags: { projectId: "p-web" } }];
const WEB_DAY = [
    { measurement: "CPU_USAGE", value: 43_200, tags: { serviceId: "s-api", environmentId: "e-prod" } },
    { measurement: "MEMORY_USAGE_GB", value: 4_320, tags: { serviceId: "s-api", environmentId: "e-prod" } },
    { measurement: "NETWORK_TX_GB", value: 2, tags: { serviceId: "s-pg", environmentId: "e-stg" } },
];

/** A closed period (Nov 13 to Dec 13, $300 billed: the $20 plan and $280 of usage) and the open one (Dec 13 on). */
const CUSTOMER = {
    currentUsage: 50,
    billingPeriod: { start: "2026-12-13T23:09:58.000Z", end: "2027-01-13T23:09:58.000Z" },
    invoices: [
        {
            invoiceId: "in_closed",
            periodStart: "2026-11-13T23:09:58.000Z",
            periodEnd: "2026-12-13T23:09:58.000Z",
            total: 30_000,
            status: "paid",
            spendCommitmentPrepayment: false,
            items: [
                { productId: "prod_plan", priceDollars: 20, quantity: 1 },
                { productId: "prod_mem", priceDollars: 2.3148148e-7, quantity: 1_000_000_000 },
            ],
        },
    ],
};

function railwayFake(): FetchLike {
    return async (url, init) => {
        const body = init?.body ? (JSON.parse(init.body) as Json) : null;
        const q = String(body?.query ?? "");
        const v = (body?.variables ?? {}) as Json;
        if (new URL(url).host !== "backboard.railway.com") return missing;
        if (q.includes("projects(")) return ok(fixture("railway-projects.json"));
        if (q.includes("workspace(")) return ok({ data: { workspace: { customer: CUSTOMER } } });
        if (q.includes("usage(") && JSON.stringify(v.g) === '["PROJECT_ID","SERVICE_ID"]') return ok({ data: { usage: WEB_DAY.map((r) => ({ ...r, tags: { projectId: "p-web", serviceId: r.tags.serviceId } })) } });
        if (q.includes("usage(") && JSON.stringify(v.g) === '["PROJECT_ID"]') return ok({ data: { usage: BY_PROJECT } });
        if (q.includes("usage(") && v.p === "p-web") return ok({ data: { usage: WEB_DAY } });
        return missing;
    };
}

const R: RailwayOptions = { service: "railway", workspace_id: "019072d5-0000-0000-0000-000000000001", prices: {}, invoice_items: { prod_plan: "Pro plan" }, daily_days: 60, backfill_months_per_run: 6, auth: { token_env: "RAILWAY_USAGE_TOKEN" } };

function ctx<O>(options: O, fetchImpl: FetchLike, from: string, to: string, now: string): CollectContext<O> {
    return { id: "x", options, secrets: { token_env: "placeholder-token" }, window: { from, to, backfill: false }, now: new Date(now), fetchImpl, log: () => {} };
}

const usd = (facts: FactInput[], pick: (f: FactInput) => boolean) => Math.round(facts.filter(pick).reduce((t, f) => t + f.net, 0) * 100) / 100;
const usage = (from: string, to: string) => (f: FactInput) => f.basis === "usage" && f.date >= from && f.date < to;

describe("railway dollars come from Railway", () => {
    it("a closed period's usage dollars are its invoice's (total less the flat lines), whatever price is kept here", async () => {
        const list = await railway.collect!(ctx(R, railwayFake(), "2026-11-14", "2026-12-12", "2026-12-16T20:00:00Z"));
        assert.equal(usd(list.facts, usage("2026-11-13", "2026-12-13")), 280);
        // Change the price kept here: the dollars do not move (usage only splits them).
        const cheap = await railway.collect!(ctx({ ...R, prices: { CPU_USAGE: 1 } }, railwayFake(), "2026-11-14", "2026-12-12", "2026-12-16T20:00:00Z"));
        assert.equal(usd(cheap.facts, usage("2026-11-13", "2026-12-13")), 280);
        // The split moves with the price-weighted usage share, the total does not.
        const cpu = (r: typeof list) => usd(r.facts, (f) => f.basis === "usage" && f.path.at(-1)?.id === "CPU_USAGE");
        assert.ok(cpu(cheap) > cpu(list));
        // The plan line is billed whole, spread over its period's days (Nov 13 23:09 to Dec 13 23:09 UTC).
        const end = await railway.collect!(ctx(R, railwayFake(), "2026-11-13", "2026-12-13", "2026-12-16T20:00:00Z"));
        assert.equal(usd(end.facts, (f) => f.path.at(-1)?.id === "prod_plan"), 20);
        assert.ok(usd(end.facts, (f) => f.path.at(-1)?.id === "prod_plan" && f.date === "2026-12-13") < 1);
    });

    it("older usage is read per billing period, so each invoice splits only its own period's usage", async () => {
        // The invoice bills Nov 13 23:09 UTC to Dec 13 23:09 UTC. Read as calendar months, Nov 13-30 went to November's
        // row (dated Nov 1, before the period) and the whole $280 landed on the December row.
        const asked: { s: string; e: string }[] = [];
        const base = railwayFake();
        const fake: FetchLike = async (url, init) => {
            const body = init?.body ? (JSON.parse(init.body) as Json) : null;
            const v = (body?.variables ?? {}) as Json;
            if (String(body?.query ?? "").includes("usage(") && v.p === "p-web") asked.push({ s: String(v.s), e: String(v.e) });
            return base(url, init);
        };
        const out = await railway.collect!(ctx({ ...R, daily_days: 3 }, fake, "2026-11-01", "2026-12-12", "2026-12-16T20:00:00Z"));
        const edge = "2026-11-13T23:09:58.000Z";
        assert.ok(asked.length > 0 && asked.every((q) => !(q.s < edge && q.e > edge)), JSON.stringify(asked));
        // The period's usage is one read (Nov 13 23:09 to Dec 13, the daily reads start there), spread over its days by
        // time: November and December each get their own part, not all of it on Nov 13.
        const nov = usd(out.facts, usage("2026-11-13", "2026-12-01"));
        const dec = usd(out.facts, usage("2026-12-01", "2026-12-13"));
        const ms = (a: string, b: string) => Date.parse(b) - Date.parse(a);
        assert.ok(dec > 0 && Math.abs(nov / dec - ms(edge, "2026-12-01T00:00:00Z") / ms("2026-12-01T00:00:00Z", "2026-12-13T00:00:00Z")) < 0.01, `${nov} ${dec}`);
        assert.ok(usd(out.facts, usage("2026-11-13", "2026-11-14")) < nov / 10);
    });

    it("a day with a period boundary is read in two parts, each booked to the period that bills it", async () => {
        // The closed period ends Dec 13 at 23:09:58 UTC. Usage scales with the time each query covers.
        const asked: { s: string; e: string }[] = [];
        const base = railwayFake();
        const hours = (v: Json) => (Date.parse(String(v.e)) - Date.parse(String(v.s))) / 3_600_000;
        const scaled = (rows: typeof WEB_DAY, v: Json) => rows.map((r) => ({ ...r, value: (r.value * hours(v)) / 24 }));
        const fake: FetchLike = async (url, init) => {
            const body = init?.body ? (JSON.parse(init.body) as Json) : null;
            const v = (body?.variables ?? {}) as Json;
            if (!String(body?.query ?? "").includes("usage(") || JSON.stringify(v.g) === '["PROJECT_ID"]') return base(url, init);
            asked.push({ s: String(v.s), e: String(v.e) });
            const rows = scaled(WEB_DAY, v);
            return ok({ data: { usage: v.p ? rows : rows.map((r) => ({ ...r, tags: { projectId: "p-web", serviceId: r.tags.serviceId } })) } });
        };
        const out = await railway.collect!(ctx(R, fake, "2026-12-13", "2026-12-16", "2026-12-16T20:00:00Z"));
        const edge = "2026-12-13T23:09:58.000Z";
        assert.ok(asked.some((q) => q.e === edge) && asked.some((q) => q.s === edge), JSON.stringify(asked));
        // The open period's $50 goes over its own usage only: Dec 13 after 23:09, then Dec 14-16. Booked by whole days,
        // Dec 13's 23 hours before the boundary took a quarter of it, and the closed period got none of that day.
        const after = 50 * (3 / (3 + (24 * 60 - (23 * 60 + 9 + 58 / 60)) / (24 * 60)));
        assert.ok(Math.abs(usd(out.facts, usage("2026-12-14", "2026-12-17")) - after) < 0.02, String(usd(out.facts, usage("2026-12-14", "2026-12-17"))));
        // The part before the boundary is the closed period's: with no other day of it in this window, its $280.
        assert.ok(Math.abs(usd(out.facts, usage("2026-12-13", "2026-12-14")) - (280 + 50 - after)) < 0.02);
    });

    it("a period with no usage read is spread over its own days, not booked on its last day", () => {
        // The production shape: every usage read of the closed period and of the open one failed (gaps). The closed
        // invoice was booked whole on Dec 13, so November's spend showed in December, and the open period's
        // current-usage dollars were not booked at all.
        const closed = { ...CUSTOMER.invoices[0], total: 150_000 };
        const r = railwayFacts([], [], [closed], [{ periodStart: "2026-12-13T23:09:58.000Z", periodEnd: "2027-01-13T23:09:58.000Z", currentUsage: 200 }], R, "2026-11-07", "2026-12-17", "2026-12-17");
        const span = Date.parse("2026-12-13T23:09:58.000Z") - Date.parse("2026-11-13T23:09:58.000Z");
        const inDecember = 1_480 * ((Date.parse("2026-12-13T23:09:58.000Z") - Date.parse("2026-12-01T00:00:00.000Z")) / span);
        const unsplit = (from: string, to: string) => usd(r.facts, (f) => f.path.at(-1)?.id === "usage-unsplit" && f.date >= from && f.date < to);
        // Each day is whole cents (allocate.split): a month's part is within a few cents, and the parts add up exactly.
        assert.ok(Math.abs(unsplit("2026-12-01", "2027-01-01") - inDecember) < 0.1, String(unsplit("2026-12-01", "2027-01-01")));
        assert.ok(Math.abs(unsplit("2026-11-01", "2026-12-01") - (1_480 - inDecember)) < 0.1);
        assert.equal(unsplit("2026-11-01", "2027-01-01"), 1_480);
        assert.ok(unsplit("2026-12-13", "2026-12-14") < 60);
        // The open period's $200 goes over its days so far (Dec 13 23:09 to the end of today).
        const open = usd(r.facts, (f) => f.path.at(-1)?.id === "usage-current" && f.date >= "2026-12-13");
        assert.equal(open, 200);
        // December: its share of the closed invoice and of its plan line, and the open period so far.
        assert.ok(Math.abs(usd(r.facts, (f) => f.date >= "2026-12-01") - (inDecember + 20 * (inDecember / 1_480) + 200)) < 0.1);
    });

    it("a period read as one span ends its spread at the period's end, not at midnight before it", () => {
        // The closed period runs Nov 13 23:09:58 to Dec 13 23:09:58: read as one span, the row's last day is Dec 12 and
        // the query ran to Dec 13 23:09:58. Dec 13 holds almost a whole day of the period.
        const row: RailwayUsage = { day: "2026-11-13", to: "2026-12-12", at: "2026-11-13T23:09:58.000Z", project_id: "p-web", service_id: "s-web", environment_id: "e-prod", measurement: "MEMORY_USAGE_GB", value: 1_000 };
        const r = railwayFacts([row], [], CUSTOMER.invoices, [], R, "2026-11-01", "2026-12-17", "2026-12-17");
        const span = Date.parse("2026-12-13T23:09:58.000Z") - Date.parse("2026-11-13T23:09:58.000Z");
        const perDay = 280 * (86_400_000 / span);
        const dec13 = 280 * ((Date.parse("2026-12-13T23:09:58.000Z") - Date.parse("2026-12-13T00:00:00.000Z")) / span);
        assert.equal(usd(r.facts, usage("2026-11-13", "2026-12-14")), 280);
        assert.ok(Math.abs(usd(r.facts, usage("2026-12-13", "2026-12-14")) - dec13) < 0.02, String(usd(r.facts, usage("2026-12-13", "2026-12-14"))));
        assert.ok(Math.abs(usd(r.facts, usage("2026-11-20", "2026-11-21")) - perDay) < 0.02, String(usd(r.facts, usage("2026-11-20", "2026-11-21"))));
    });
    
    it("the open period's usage dollars add up to Railway's current-usage dollars", async () => {
        const out = await railway.collect!(ctx(R, railwayFake(), "2026-12-14", "2026-12-16", "2026-12-16T20:00:00Z"));
        assert.equal(usd(out.facts, usage("2026-12-13", "2026-12-17")), 50);
        const cheap = await railway.collect!(ctx({ ...R, prices: { MEMORY_USAGE_GB: 0 } }, railwayFake(), "2026-12-14", "2026-12-16", "2026-12-16T20:00:00Z"));
        assert.equal(usd(cheap.facts, usage("2026-12-13", "2026-12-17")), 50);
    });
});

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const URL_ = process.env.TEST_DATABASE_URL;

describe("railway on Postgres: the invoice trues up the days it bills when it posts", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
    let db: Db;
    before(async () => {
        refuseUnlessTestDatabase(URL_!);
        db = connect(URL_!);
        await db.query("drop schema if exists public cascade; create schema public");
        await migrate(db, MIGRATIONS);
    });
    after(async () => db?.end());

    it("days booked from current usage take the invoice's dollars when it posts, though the read covers only the last days", async () => {
        const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-11-14 }
connectors:
  rw_true: { type: railway, workspace_id: 019072d5-0000-0000-0000-000000000001, daily_days: 7, auth: { token_env: TEST_RAILWAY } }
services:
  railway: { name: Railway, vendor: railway, category: hosting }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
        const open = { currentUsage: 100, billingPeriod: { start: "2026-11-13T23:09:58.000Z", end: "2026-12-13T23:09:58.000Z" }, invoices: [] };
        const posted = { currentUsage: 10, billingPeriod: { start: "2026-12-13T23:09:58.000Z", end: "2027-01-13T23:09:58.000Z" }, invoices: CUSTOMER.invoices };
        const vendor = (customer: unknown): FetchLike => async (url, init) => {
            const body = init?.body ? (JSON.parse(init.body) as Json) : null;
            if (String(body?.query ?? "").includes("workspace(")) return ok({ data: { workspace: { customer } } });
            return railwayFake()(url, init);
        };
        const env = { TEST_RAILWAY: "r", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
        const run = (customer: unknown, now: string) => collectOnce({ config, db, env, now: new Date(now), fetchImpl: vendor(customer), log: () => {}, outputs: new LogOutputs(() => {}), notion: null, only: ["rw_true"], force: true });
        const sum = async (from: string, until: string) => Math.round((await loadFacts(db, "2026-11-01")).filter((f) => f.connector === "rw_true" && f.basis === "usage" && f.day >= from && f.day < until).reduce((t, f) => t + f.net, 0) * 100) / 100;

        assert.deepEqual((await run(open, "2026-12-10T21:00:00Z")).sources.map((x) => x.state), ["ok"]);
        // The period starts Nov 13 (23:09 UTC): its first read is dated on that day.
        assert.equal(await sum("2026-11-13", "2026-12-11"), 100);
        // The period has ended, its invoice has not posted: it keeps its last current-usage figure, not the list rates.
        const between = { currentUsage: 10, billingPeriod: posted.billingPeriod, invoices: [] };
        // Dec 13 is read in two parts at the 23:09 UTC boundary: the part before it is the ended period's, so both
        // periods book on that day.
        assert.deepEqual((await run(between, "2026-12-14T21:00:00Z")).sources.map((x) => x.state), ["ok"]);
        assert.equal(await sum("2026-11-13", "2026-12-15"), 110);
        assert.ok((await sum("2026-11-13", "2026-12-13")) < 100);
        // Six days later the invoice has posted: the read covers the last days only, the derive re-books the period.
        assert.deepEqual((await run(posted, "2026-12-16T21:00:00Z")).sources.map((x) => x.state), ["ok"]);
        assert.equal(await sum("2026-11-13", "2026-12-17"), 290);
        assert.equal(await sum("2026-12-14", "2026-12-17") < 10, true);
    });
});
