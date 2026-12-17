import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { langsmith, type LangsmithOptions } from "../src/connectors/langsmith/index.ts";
import type { CollectContext, FactInput } from "../src/connectors/types.ts";
import type { FetchLike } from "../src/types.ts";

/**
 * LangSmith dollars come from the billed meters (GET /api/v1/orgs/current/billing/usage: "LangChain Standard Units - …",
 * one LSU = $1), never from granular usage times a price. Fake fixtures, shaped like the real responses: granular usage
 * reports about 2,880 uptime minutes per deployment per day (two instances), including the free deployment, and every
 * deployment minute on the development rate is still a minute.
 */
type Json = unknown;
const PLAN_START = "2026-10-01T00:00:00+00:00";
const DAY_SECONDS = 2 * 86_400; // what granular usage reports for one deployment a day
const PROJECTS: { id: string; name: string }[] = [
    { id: "p-a", name: "agent-a" },
    { id: "p-b", name: "agent-b" },
    { id: "p-free", name: "free-agent" },
];

const days = (from: string, to: string) => {
    const out: string[] = [];
    for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
    return out;
};

const meter = (name: string, start: string, end: string, value: number | null, groups: Record<string, number> | null = value == null ? null : { "w-prod": value }) => ({
    customer_id: "c-1",
    billable_metric_id: `m-${name}`,
    billable_metric_name: `LangChain Standard Units - ${name}`,
    start_timestamp: `${start}T00:00:00Z`,
    end_timestamp: `${end}T00:00:00Z`,
    value,
    groups,
});

/** The billed meters per month the fake serves (and, as the API does, a clipped next-month window). */
const BILLED: Record<string, Json[]> = {
    "2026-11-01": [
        meter("Deployment", "2026-11-01", "2026-12-01", 224.85),
        meter("Base Traces", "2026-11-01", "2026-12-01", 1.5),
        meter("Fleet", "2026-11-01", "2026-12-01", 5),
        meter("Sandbox", "2026-11-01", "2026-12-01", null),
        meter("Deployment", "2026-12-01", "2027-01-01", 9.99),
    ],
    "2026-12-01": [meter("Deployment", "2026-12-01", "2027-01-01", 130.2), meter("Base Traces", "2026-12-01", "2027-01-01", 0.3)],
};

function fake(calls: string[]): FetchLike {
    return async (url) => {
        const u = new URL(url);
        calls.push(`${u.pathname}?${u.searchParams}`);
        let body: Json = null;
        if (u.pathname === "/api/v1/orgs/current/billing") body = { current_plan: { tier: "plus", started_on: PLAN_START } };
        if (u.pathname === "/api/v1/orgs/current/billing/usage") body = BILLED[u.searchParams.get("starting_on")!.slice(0, 10)] ?? [];
        if (u.pathname === "/api/v1/orgs/current/billing/granular-usage") {
            const span = days(u.searchParams.get("start_time")!.slice(0, 10), u.searchParams.get("end_time")!.slice(0, 10)).slice(0, -1);
            // As the real API answers group_by=project: the project only, no workspace (the meters name the workspace).
            const dims = (p: (typeof PROJECTS)[number]) => ({ project_id: p.id, project_name: p.name });
            const usage =
                u.searchParams.get("kind") === "langsmith_deployments"
                    ? span.flatMap((d) => PROJECTS.map((p) => ({ time_bucket: `${d}T00:00:00Z`, dimensions: dims(p), traces: 0, nodes_executed: 100, agent_runs: 10, agent_uptime_seconds: p.id === "p-free" ? DAY_SECONDS / 2 : DAY_SECONDS })))
                    : u.searchParams.get("trace_tier") === "shortlived"
                      ? span.map((d) => ({ time_bucket: `${d}T00:00:00Z`, dimensions: dims(PROJECTS[0]), traces: 100, nodes_executed: 0, agent_runs: 0, agent_uptime_seconds: 0 }))
                      : [];
            body = { usage };
        }
        return body == null ? { ok: false, status: 404, json: async () => ({}) } : { ok: true, status: 200, json: async () => body };
    };
}

// The old options (prices, included, scale at their defaults) ride along so the same test runs on the old code (RED).
const OPTIONS = { service: "langsmith", host: "https://api.smith.langchain.com", auth: { api_key_env: "LANGSMITH_API_KEY" }, prices: {}, included: {}, scale: 1 } as unknown as LangsmithOptions;

function ctx(from: string, to: string, now: string, calls: string[], logs: Json[] = []): CollectContext<LangsmithOptions> {
    return { id: "ls", options: OPTIONS, secrets: { api_key_env: "k" }, window: { from, to, backfill: false }, now: new Date(now), fetchImpl: fake(calls), log: (m) => logs.push(m) };
}

const total = (facts: FactInput[], pred: (f: FactInput) => boolean = () => true) => Math.round(facts.filter(pred).reduce((t, f) => t + f.net, 0) * 1e6) / 1e6;

describe("langsmith dollars come from the billed meters", () => {
    it("a closed month's dollars are the billed meters, whatever granular usage counts", async () => {
        // Granular usage times the old list prices gave $786.60 for this month: 3.4 times the $231.35 billed.
        const out = await langsmith.collect!(ctx("2026-11-01", "2026-11-30", "2026-12-03T20:00:00Z", []));
        // Billed: Deployment 224.85 + Base Traces 1.50 + Fleet 5.00. The clipped December window is not November's.
        assert.equal(total(out.facts), 231.35);
        // The deployment meter is split over the deployments by their uptime: 2 : 2 : 1 (the free one ran half the day).
        const dep = (p: string) => total(out.facts, (f) => f.path[1]?.id === p && f.path[2]?.id === "agent_uptime_seconds");
        // Whole cents per row (allocate.split): within a few cents of the exact share.
        assert.ok(Math.abs(dep("p-a") - (224.85 * 2) / 5) < 0.05 && Math.abs(dep("p-free") - 224.85 / 5) < 0.05, `deployment split ${dep("p-a")} ${dep("p-free")}`);
        // Base traces go to the project that traced; a meter with no usage to split is one workspace line, spread over
        // the month's days (never lumped on the 1st), adding up to the meter.
        assert.equal(total(out.facts, (f) => f.path[2]?.id === "traces_shortlived"), 1.5);
        const fleet = out.facts.filter((f) => f.path.at(-1)?.name.startsWith("Fleet"));
        assert.equal(new Set(fleet.map((f) => f.date)).size, 30);
        assert.ok(fleet.every((f) => f.path.map((p) => p.name).join(" > ") === "w-prod > Fleet (not split)"));
        assert.equal(total(fleet), 5);
        // The counts stay facts: uptime as reported (2,880 instance minutes a deployment a day), nodes, traces.
        const qty = (meterId: string) => out.facts.filter((f) => f.path[2]?.id === meterId).reduce((t, f) => t + (f.quantity ?? 0), 0);
        assert.equal(qty("agent_uptime_seconds"), 30 * (2880 + 2880 + 1440));
        assert.equal(qty("nodes_executed"), 30 * 3 * 100);
        assert.equal(qty("traces_shortlived"), 30 * 100);
    });

    it("the current month is the meters' month to date, over the days read so far", async () => {
        const out = await langsmith.collect!(ctx("2026-12-01", "2026-12-16", "2026-12-16T20:00:00Z", []));
        assert.equal(total(out.facts), 130.5);
        assert.equal(Math.max(...out.facts.map((f) => f.date).map((d) => Number(d.slice(8)))), 16);
    });

    it("a month before the plan's billed meters takes the card charges posted the next month; with none, it is a gap", async () => {
        const calls: string[] = [];
        const out = await langsmith.collect!(ctx("2026-09-01", "2026-09-30", "2026-12-16T20:00:00Z", calls));
        assert.ok(!calls.some((c) => c.startsWith("/api/v1/orgs/current/billing/usage")), calls.join("\n"));
        // No card charge stored: counts only, and the month is a gap (never an estimate).
        assert.equal(total(out.facts), 0);
        assert.ok(out.facts.length > 0);
        assert.deepEqual(out.gaps?.map((g) => `${g.from}..${g.to}`), ["2026-09-01..2026-09-30"]);
        // The charges posted in October (the usage charge and a seat fee) are September's dollars, split by uptime.
        const records = (await langsmith.fetch!(ctx("2026-09-01", "2026-09-30", "2026-12-16T20:00:00Z", []))).records;
        const d = langsmith.derive!(records, { id: "ls", options: OPTIONS, window: { from: "2026-09-01", to: "2026-09-30", backfill: false }, now: new Date("2026-12-16T20:00:00Z"), log: () => {}, serviceCharges: [{ day: "2026-10-03", amount: 980 }, { day: "2026-10-04", amount: 39 }, { day: "2026-11-02", amount: 500 }] });
        assert.equal(total(d.facts), 1019);
        assert.equal(d.gaps, undefined);
    });
});
