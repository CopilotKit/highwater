import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { langsmith, type LangsmithOptions } from "../src/connectors/langsmith/index.ts";
import { posthog, type PosthogOptions } from "../src/connectors/posthog/index.ts";
import type { CollectContext } from "../src/connectors/types.ts";
import { connect, loadFacts, loadServices, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { rederive } from "../src/spend/derive.ts";
import { collectOnce } from "../src/spend/run.ts";
import { countsTowardTotal } from "../src/spend/series.ts";
import type { FetchLike } from "../src/types.ts";
import { FIXTURES, refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The PostHog (organization billing API: dollars per day, product and project) and LangSmith (granular usage: trace and
 * deployment counts per day and project, priced at plan rates) connectors, against synthetic fixtures shaped like the
 * APIs' responses. PostHog is the posthog service's spend source (its billing periods equal the card charges);
 * LangSmith is a breakdown only, Brex stays its spend.
 */

type Json = Record<string, unknown>;
interface Call {
    url: string;
    headers: Record<string, string>;
}

const PH_SPEND = JSON.parse(readFileSync(join(FIXTURES, "posthog-spend-timeseries.json"), "utf8")) as Json;
const LS_USAGE = JSON.parse(readFileSync(join(FIXTURES, "langsmith-granular-usage.json"), "utf8")) as Record<string, Json>;
const ORG = "019072d5-0000-0000-0000-000000000001";

function fakeVendors(calls: Call[], extra?: (u: URL) => Json | null): FetchLike {
    return async (url, init) => {
        const u = new URL(url);
        calls.push({ url, headers: init?.headers ?? {} });
        let body: Json | null = extra?.(u) ?? null;
        if (!body && u.host === "eu.posthog.com" && u.pathname === `/api/organizations/${ORG}/billing/spend/timeseries/`) body = PH_SPEND;
        if (!body && u.host === "api.smith.langchain.com" && u.pathname === "/api/v1/orgs/current/billing/granular-usage") {
            const kind = u.searchParams.get("kind");
            body = kind === "langsmith_deployments" ? LS_USAGE.deployments : LS_USAGE[u.searchParams.get("trace_tier") ?? ""] ?? null;
        }
        return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
    };
}

const PH_OPTIONS: PosthogOptions = { service: "posthog", org_id: ORG, host: "https://eu.posthog.com", auth: { api_key_env: "POSTHOG_BILLING_KEY" } };
const LS_OPTIONS: LangsmithOptions = { service: "langsmith", host: "https://api.smith.langchain.com", prices: {}, included: {}, scale: 1, auth: { api_key_env: "LANGSMITH_API_KEY" } };

function ctx<O>(options: O, secrets: Record<string, string>, fetchImpl: FetchLike, logs: Json[], from: string, to: string, now: string): CollectContext<O> {
    return { id: "x", options, secrets, window: { from, to, backfill: false }, now: new Date(now), fetchImpl, log: (m) => logs.push(m) };
}

const line = (f: { date: string; path: { kind: string; name: string }[]; net: number; quantity: number | null; unit: string | null }) =>
    `${f.date} ${f.path.map((p) => `${p.kind}:${p.name}`).join(" > ")} net ${f.net.toFixed(3)} qty ${f.quantity ?? "-"} ${f.unit ?? "-"}`;

describe("posthog billing connector", () => {
    it("reads spend per day by product and project, and books each nonzero day at project > product", async () => {
        const calls: Call[] = [];
        const logs: Json[] = [];
        const out = await posthog.collect!(ctx(PH_OPTIONS, { api_key_env: "ph-placeholder" }, fakeVendors(calls), logs, "2026-11-01", "2026-11-03", "2026-11-04T20:00:00Z"));
        assert.equal(calls.length, 1);
        const q = new URL(calls[0].url).searchParams;
        assert.deepEqual([q.get("start_date"), q.get("end_date"), q.get("breakdowns")], ["2026-11-01", "2026-11-03", '["type","team"]']);
        assert.equal(calls[0].headers.Authorization, "Bearer ph-placeholder");
        assert.deepEqual(out.facts.map(line).sort(), [
            "2026-11-01 project:Production > sku:Identified events net 30.970 qty - -",
            "2026-11-01 project:Production > sku:Product analytics net 120.500 qty - -",
            "2026-11-01 project:Production > sku:Session replay net 4.000 qty - -",
            "2026-11-02 project:Production > sku:Identified events net 53.230 qty - -",
            "2026-11-02 project:Production > sku:Product analytics net 98.250 qty - -",
            "2026-11-03 project:Production > sku:Identified events net 10.000 qty - -",
            "2026-11-03 project:Production > sku:Session replay net 6.500 qty - -",
        ].sort());
        // A day that is not a day, and an amount that is not a number, are counted, never read as $0.
        assert.equal(out.unreadable, 2);
        assert.ok(logs.some((l) => l.event === "posthog_cost_read" && l.series === 5));
        assert.ok(logs.some((l) => l.event === "posthog_derived" && l.facts === 7 && l.net === 323.45));
    });

    it("splits a window longer than the API's one-year cap into month-long requests", async () => {
        const calls: Call[] = [];
        await posthog.fetch!(ctx(PH_OPTIONS, { api_key_env: "k" }, fakeVendors(calls), [], "2025-11-01", "2026-12-12", "2026-12-12T20:00:00Z"));
        assert.ok(calls.length >= 13);
        assert.equal(new URL(calls[0].url).searchParams.get("start_date"), "2025-11-01");
        assert.equal(new URL(calls.at(-1)!.url).searchParams.get("end_date"), "2026-12-12");
    });

    it("a body without results is a changed API, not an empty month", async () => {
        const broken = fakeVendors([], (u) => (u.host === "eu.posthog.com" ? { detail: "nope" } : null));
        await assert.rejects(posthog.fetch!(ctx(PH_OPTIONS, { api_key_env: "k" }, broken, [], "2026-11-01", "2026-11-03", "2026-11-04T20:00:00Z")));
    });
});

describe("langsmith usage connector", () => {
    it("reads traces per tier and deployment usage per project, and prices them at plan rates past the included traces", async () => {
        const calls: Call[] = [];
        const logs: Json[] = [];
        const out = await langsmith.collect!(ctx(LS_OPTIONS, { api_key_env: "ls-placeholder" }, fakeVendors(calls), logs, "2026-11-01", "2026-11-02", "2026-11-03T20:00:00Z"));
        assert.deepEqual(
            calls.map((c) => new URL(c.url).searchParams).map((q) => [q.get("kind"), q.get("trace_tier"), q.get("group_by"), q.get("start_time"), q.get("end_time")]),
            [
                ["traces", "shortlived", "project", "2026-11-01T00:00:00Z", "2026-11-03T00:00:00Z"],
                ["traces", "longlived", "project", "2026-11-01T00:00:00Z", "2026-11-03T00:00:00Z"],
                ["langsmith_deployments", null, "project", "2026-11-01T00:00:00Z", "2026-11-03T00:00:00Z"],
            ],
        );
        assert.equal(calls[0].headers["X-API-Key"], "ls-placeholder");
        assert.deepEqual(out.facts.map(line).sort(), [
            // 10,000 base traces a month are included: Nov 1's 8,000 and the first 2,000 of Nov 2 (evals, then chat) cost nothing.
            "2026-11-01 account:Production > project:chat-agent > sku:Base traces net 0.000 qty 8000 trace",
            "2026-11-01 account:Production > project:chat-agent > sku:Deployment nodes executed net 20.000 qty 20000 node",
            "2026-11-01 account:Production > project:chat-agent > sku:Deployment uptime net 5.184 qty 1440 minute",
            "2026-11-02 account:Dev > project:evals > sku:Base traces net 0.000 qty 2000 trace",
            "2026-11-02 account:Production > project:chat-agent > sku:Base traces net 3.000 qty 6000 trace",
            "2026-11-02 account:Production > project:chat-agent > sku:Extended traces net 5.000 qty 1000 trace",
        ].sort());
        assert.equal(out.unreadable, 1);
        assert.ok(logs.some((l) => l.event === "langsmith_derived" && l.facts === 6 && l.net === 33.18));
    });

    it("a configured price, allowance and invoice scale win over the defaults", async () => {
        const opts: LangsmithOptions = { ...LS_OPTIONS, prices: { traces_shortlived: 0.001 }, included: { traces_shortlived: 0 }, scale: 2 };
        const out = await langsmith.collect!(ctx(opts, { api_key_env: "k" }, fakeVendors([]), [], "2026-11-01", "2026-11-02", "2026-11-03T20:00:00Z"));
        const base = out.facts.filter((f) => f.path[2].id === "traces_shortlived").map((f) => `${f.date} ${f.path[1].id} ${f.net.toFixed(2)}`).sort();
        assert.deepEqual(base, ["2026-11-01 p-chat 16.00", "2026-11-02 p-chat 12.00", "2026-11-02 p-eval 4.00"]);
    });
});

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const URL_ = process.env.TEST_DATABASE_URL;

describe("posthog and langsmith on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
    let db: Db;
    before(async () => {
        refuseUnlessTestDatabase(URL_!);
        db = connect(URL_!);
        await db.query("drop schema if exists public cascade; create schema public");
        await migrate(db, MIGRATIONS);
    });
    after(async () => db?.end());

    it("PostHog is the spend (the card charge is its payment), LangSmith is a breakdown beside Brex, and rederive is stable", async () => {
        const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-11-01 }
connectors:
  posthog: { type: posthog, org_id: ${ORG}, auth: { api_key_env: TEST_POSTHOG } }
  langsmith: { type: langsmith, auth: { api_key_env: TEST_LANGSMITH } }
  brex:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants:
      - { match: "^posthog", service: posthog }
      - { match: "^langchain", service: langsmith }
services:
  posthog: { name: PostHog, vendor: posthog, category: analytics, cost_type: metered, primary_connector: posthog }
  langsmith: { name: LangSmith, vendor: langsmith, category: ai-tooling, cost_type: card, primary_connector: brex }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
        const brex = (u: URL): Json | null => {
            if (u.pathname === "/v2/cards") return { items: [{ id: "card_admin", card_name: "Admin", status: "ACTIVE" }], next_cursor: null };
            if (u.pathname === "/v2/transactions/card/primary")
                return {
                    items: [
                        { id: "tx-p", card_id: "card_admin", description: "PostHog", amount: { amount: 32345, currency: "USD" }, posted_at_date: "2026-11-03", type: "PURCHASE", merchant: { raw_descriptor: "POSTHOG.COM", mcc: "7372" } },
                        { id: "tx-l", card_id: "card_admin", description: "LangSmith", amount: { amount: 391406, currency: "USD" }, posted_at_date: "2026-11-02", type: "PURCHASE", merchant: { raw_descriptor: "LANGCHAIN LANGSMITH", mcc: "7372" } },
                    ],
                    next_cursor: null,
                };
            if (u.pathname === "/v2/users" || u.pathname === "/v1/expenses") return { items: [], next_cursor: null };
            return null;
        };
        const outputs = new LogOutputs(() => {});
        const logs: Json[] = [];
        const env = { TEST_POSTHOG: "p", TEST_LANGSMITH: "l", TEST_BREX: "b", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };
        const now = new Date("2026-11-03T20:00:00Z");
        const s = await collectOnce({ config, db, env, now, fetchImpl: fakeVendors([], brex), log: (m) => logs.push(m), outputs, notion: null });
        assert.deepEqual(Object.fromEntries(s.sources.map((x) => [x.connector, x.state])), { posthog: "ok", langsmith: "ok", brex: "ok" });

        const raw = await db.query<{ connector: string; kind: string; n: string }>("select connector, kind, count(*) n from raw_record group by 1, 2 order by 1, 2");
        assert.deepEqual(
            raw.rows.filter((r) => r.connector !== "brex").map((r) => `${r.connector} ${r.kind} ${r.n}`),
            ["langsmith langsmith.usage 5", "posthog posthog.spend 8"],
        );

        const services = new Map((await loadServices(db)).map((x) => [x.id, x]));
        const facts = await loadFacts(db, "2026-11-01");
        const sum = (svc: string, counted: boolean) => facts.filter((f) => f.service === svc && countsTowardTotal(f, services.get(svc)) === counted).reduce((a, f) => a + f.net, 0);
        // PostHog: the vendor's dollars are the spend; its card charge is payment only.
        assert.ok(Math.abs(sum("posthog", true) - 323.45) < 1e-6, `posthog counted ${sum("posthog", true)}`);
        // LangSmith: the card charge is the spend; the priced usage is shown beside it, not counted.
        assert.equal(sum("langsmith", true), 3914.06);
        assert.ok(Math.abs(sum("langsmith", false) - 33.184) < 1e-6, `langsmith split ${sum("langsmith", false)}`);

        const before = facts.filter((f) => f.connector === "posthog" || f.connector === "langsmith").map((f) => `${f.connector} ${f.day} ${f.net.toFixed(6)}`).sort();
        await rederive({ config, db, log: () => {}, now });
        const again = (await loadFacts(db, "2026-11-01")).filter((f) => f.connector === "posthog" || f.connector === "langsmith").map((f) => `${f.connector} ${f.day} ${f.net.toFixed(6)}`).sort();
        assert.deepEqual(again, before);
    });
});
