import { envName, number, object, record, string } from "../../config/schema.ts";
import { listField } from "../../http.ts";
import { addDays, daySpans } from "../../time.ts";
import { vendorClient } from "../client.ts";
import { fact, FactMerger, isDay, pathKey } from "../facts.ts";
import { AmountCounter } from "../money.ts";
import { readSpans } from "../read-loop.ts";
import { bucketRecords, bucketRows, viaRaw } from "../raw.ts";
import { emptyOutput, type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";

/**
 * LangSmith usage per day, workspace and project, from the granular usage API
 * (docs.langchain.com/langsmith/smith-api/orgs/get-granular-usage), read only:
 *   GET {host}/api/v1/orgs/current/billing/granular-usage?start_time&end_time&group_by=project&kind&trace_tier
 *       kind=traces, once per trace tier (shortlived = base, longlived = extended retention), and
 *       kind=langsmith_deployments (nodes executed, agent runs, uptime seconds). Buckets are a day (or an hour, summed).
 * The API reports counts, not dollars: each meter is priced here at the plan's rates (DEFAULT_PRICES, overridable),
 * with the plan's included base traces taken off the month first, and the result times `scale` (the ratio of the
 * invoices to the list-priced estimate, set from the reconciliation). Line items: workspace > project > meter.
 * Not the spend source: the card charges are; this is the langsmith service's breakdown, never added.
 */
const SOURCE = "langsmith";
const DEFAULT_SERVICE = "langsmith";
const DEFAULT_HOST = "https://api.smith.langchain.com";
const PATH = "/api/v1/orgs/current/billing/granular-usage";
/** Days per request: the docs state no cap; a month keeps each response small. */
const SPAN_DAYS = 31;

/** The meters, what each counts and its priced unit (`per`: raw units in one priced unit). */
export const METERS: Record<string, { name: string; unit: string; per: number }> = {
    traces_shortlived: { name: "Base traces", unit: "trace", per: 1 },
    traces_longlived: { name: "Extended traces", unit: "trace", per: 1 },
    nodes_executed: { name: "Deployment nodes executed", unit: "node", per: 1 },
    agent_uptime_seconds: { name: "Deployment uptime", unit: "minute", per: 60 },
};

/**
 * Plus plan list prices per priced unit (langchain.com/pricing, Dec 2026): base traces $0.50 per 1k, extended traces
 * $5.00 per 1k, deployment nodes $0.001 each, production deployment uptime $0.0036 a minute.
 */
export const DEFAULT_PRICES: Record<string, number> = { traces_shortlived: 0.0005, traces_longlived: 0.005, nodes_executed: 0.001, agent_uptime_seconds: 0.0036 };

/** Included per organization per month, in the priced unit, before any charge (Plus: 10k base traces). */
export const DEFAULT_INCLUDED: Record<string, number> = { traces_shortlived: 10_000 };

export interface LangsmithOptions {
    service: string;
    host: string;
    /** Per meter: price per priced unit. Merged over DEFAULT_PRICES. */
    prices: Record<string, number>;
    /** Per meter: priced units included per month. Merged over DEFAULT_INCLUDED. */
    included: Record<string, number>;
    /** Multiplier on the priced estimate, so it matches the invoices (1 = list prices). */
    scale: number;
    auth: { api_key_env: string };
}

/** The reads: traces per tier, then deployments. */
const READS = [
    { read: "traces_shortlived", kind: "traces", tier: "shortlived" },
    { read: "traces_longlived", kind: "traces", tier: "longlived" },
    { read: "deployments", kind: "langsmith_deployments", tier: null },
] as const;

interface UsageRecord {
    time_bucket?: string | null;
    dimensions?: { project_id?: string | null; project_name?: string | null; workspace_id?: string | null; workspace_name?: string | null } | null;
    traces?: unknown;
    nodes_executed?: unknown;
    agent_runs?: unknown;
    agent_uptime_seconds?: unknown;
}

/** One usage bucket of one read: the raw row stored. Counts are as sent. */
export interface LangsmithUsageRow {
    day: string;
    read: (typeof READS)[number]["read"];
    workspace_id: string;
    workspace_name: string;
    project_id: string;
    project_name: string;
    traces: unknown;
    nodes_executed: unknown;
    agent_runs: unknown;
    agent_uptime_seconds: unknown;
}

export const LANGSMITH_KINDS = { usage: "langsmith.usage" } as const;

const usageRow = (read: LangsmithUsageRow["read"], u: UsageRecord): LangsmithUsageRow => ({
    day: u.time_bucket?.slice(0, 10) ?? "",
    read,
    workspace_id: u.dimensions?.workspace_id || "(no workspace)",
    workspace_name: u.dimensions?.workspace_name || u.dimensions?.workspace_id || "(no workspace)",
    project_id: u.dimensions?.project_id || "(no project)",
    project_name: u.dimensions?.project_name || u.dimensions?.project_id || "(no project)",
    traces: u.traces ?? 0,
    nodes_executed: u.nodes_executed ?? 0,
    agent_runs: u.agent_runs ?? 0,
    agent_uptime_seconds: u.agent_uptime_seconds ?? 0,
});

/** The meters a row carries: a trace read counts its tier's traces, a deployment read its nodes and uptime. */
function meterCounts(r: LangsmithUsageRow): [string, unknown][] {
    if (r.read === "deployments") return [["nodes_executed", r.nodes_executed], ["agent_uptime_seconds", r.agent_uptime_seconds]];
    return [[r.read, r.traces]];
}

const rowPath = (r: LangsmithUsageRow, meter: string): ContributorRef[] => [
    { kind: "account", id: r.workspace_id, name: r.workspace_name },
    { kind: "project", id: r.project_id, name: r.project_name },
    { kind: "sku", id: meter, name: METERS[meter].name },
];

/**
 * Usage rows -> one fact per day, project and meter, priced, for days in [from, to]. The month's allowance is taken
 * in day order (and workspace, project order within a day), from the month's first stored day, so a window that
 * starts mid-month must hold the month from its 1st (the core reads whole months on backfill; see describe).
 */
export function langsmithFacts(rows: LangsmithUsageRow[], o: LangsmithOptions, from: string, to: string): { facts: FactInput[]; unreadable: number; unpriced: string[] } {
    const prices = { ...DEFAULT_PRICES, ...o.prices };
    const included = { ...DEFAULT_INCLUDED, ...o.included };
    const money = new AmountCounter();
    const merged = new FactMerger();
    const left = new Map<string, number>();
    const unpriced = new Set<string>();
    let unreadable = 0;
    const sorted = [...rows].sort((a, b) => (a.day + a.workspace_id + a.project_id).localeCompare(b.day + b.workspace_id + b.project_id));
    for (const r of sorted) {
        if (!isDay(r.day)) {
            unreadable++;
            continue;
        }
        for (const [meter, raw] of meterCounts(r)) {
            const count = money.read(raw);
            if (count == null || count === 0) continue;
            const qty = count / METERS[meter].per;
            const price = prices[meter];
            if (price == null) {
                unpriced.add(meter);
                continue;
            }
            const month = `${r.day.slice(0, 7)}|${meter}`;
            const free = left.get(month) ?? included[meter] ?? 0;
            const billed = Math.max(0, qty - free);
            left.set(month, Math.max(0, free - qty));
            if (r.day < from || r.day > to) continue;
            const net = billed * price * o.scale;
            const path = rowPath(r, meter);
            merged.add(pathKey(r.day, path), fact({ service: o.service, date: r.day, path, net, quantity: qty, unit: METERS[meter].unit }));
        }
    }
    return { facts: merged.facts(), unreadable: unreadable + money.invalid, unpriced: [...unpriced] };
}

/** The vendor read: every meter for the window, a month per request. */
export async function fetchLangsmith(ctx: CollectContext<LangsmithOptions>): Promise<FetchOutput> {
    const client = vendorClient({ source: SOURCE, base: ctx.options.host.replace(/\/+$/, ""), headers: { "X-API-Key": ctx.secrets.api_key_env }, fetchImpl: ctx.fetchImpl, log: ctx.log });
    return readSpans<LangsmithUsageRow>(ctx, {
        source: SOURCE,
        kind: LANGSMITH_KINDS.usage,
        spans: daySpans(ctx.window.from, ctx.window.to, SPAN_DAYS),
        read: async (span) => {
            const rows: LangsmithUsageRow[] = [];
            const per: Record<string, number> = {};
            for (const r of READS) {
                const q = new URLSearchParams({ start_time: `${span.from}T00:00:00Z`, end_time: `${addDays(span.to, 1)}T00:00:00Z`, group_by: "project", kind: r.kind });
                if (r.tier) q.set("trace_tier", r.tier);
                const body = await client.get(`${PATH}?${q}`, { path: PATH });
                const usage = listField<UsageRecord>(body, "usage", SOURCE, PATH);
                per[r.read] = usage.length;
                for (const u of usage) rows.push(usageRow(r.read, u));
            }
            return { rows: rows.filter((x) => !isDay(x.day) || (x.day >= span.from && x.day <= span.to)), log: per };
        },
        dayOf: (r) => r.day,
        records: (rows) => bucketRecords(LANGSMITH_KINDS.usage, rows, (r) => r.day, (r) => `${r.day}|${r.read}|${r.workspace_id}|${r.project_id}`),
    });
}

/** Stored usage rows -> priced facts at workspace > project > meter. No vendor call. */
export function deriveLangsmith(records: RawRecord[], ctx: DeriveContext<LangsmithOptions>): CollectOutput {
    const out = emptyOutput();
    const r = langsmithFacts(bucketRows<LangsmithUsageRow>(records, LANGSMITH_KINDS.usage), ctx.options, ctx.window.from, ctx.window.to);
    out.facts = r.facts;
    out.unreadable = r.unreadable;
    if (r.unpriced.length) ctx.log({ event: "langsmith_unpriced", meters: r.unpriced });
    const total = r.facts.reduce((t, f) => t + f.net, 0);
    ctx.log({ event: "langsmith_derived", from: ctx.window.from, to: ctx.window.to, facts: r.facts.length, workspaces: new Set(r.facts.map((f) => f.path[0].id)).size, projects: new Set(r.facts.map((f) => f.path[1].id)).size, scale: ctx.options.scale, net: Math.round(total * 100) / 100, unreadable: r.unreadable });
    return out;
}

/** Priced usage facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectLangsmith = viaRaw(fetchLangsmith, deriveLangsmith);

const optionsSchema = object({
    service: string({ default: DEFAULT_SERVICE }),
    host: string({ default: DEFAULT_HOST, pattern: /^https:\/\/[a-z0-9.-]+$/, hint: "https://api.smith.langchain.com (or the EU host)" }),
    prices: record(number({ min: 0 })),
    included: record(number({ min: 0 })),
    scale: number({ default: 1, min: 0 }),
    auth: object({ api_key_env: envName("LANGSMITH_API_KEY") }),
});

/** LangSmith: trace and deployment usage per workspace and project, priced at plan rates (granular usage API). */
export const langsmith: Connector<LangsmithOptions> = {
    describe: {
        type: "langsmith",
        vendor: "langsmith",
        name: "LangSmith",
        defaultCategory: "ai-tooling",
        costType: "metered",
        kinds: ["account", "project", "sku"],
        credentials: [
            {
                option: "api_key_env",
                what: "API key (service key or PAT)",
                scope: "a key of an org member with read access to every workspace (LangSmith has no read-only key role; the connector only calls GET granular-usage)",
                readOnly: false,
                required: true,
            },
        ],
        everyHours: 6,
        settleDays: 2,
        rereadDays: 3,
        // The monthly allowance is taken from the month's 1st: every read starts at the 1st, and the previous month
        // is re-read until the 3rd of the next.
        lookback: { days: 3, monthClose: 3 },
        onePerType: true,
    },
    options: optionsSchema as Connector<LangsmithOptions>["options"],
    serviceRefs: (o) => (o.service !== DEFAULT_SERVICE ? [{ path: "service", id: o.service }] : []),
    fetch: fetchLangsmith,
    derive: deriveLangsmith,
    collect: collectLangsmith,
};
