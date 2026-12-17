import { envName, object, string } from "../../config/schema.ts";
import { safeError } from "../../errors.ts";
import { listField } from "../../http.ts";
import { addDays, addMonths, daySpans, monthEnd, monthStart, monthStarts } from "../../time.ts";
import { overDays, split } from "../allocate.ts";
import { vendorClient } from "../client.ts";
import { derived, distinct, fact, FactRows, isDay, pathKey } from "../facts.ts";
import { readSpans, sideKind } from "../read-loop.ts";
import { bucketRecords, bucketRows, entityRecords, payloads, viaRaw } from "../raw.ts";
import { type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord, type ReadGap } from "../types.ts";
import { historyCap } from "../history.ts";

/**
 * LangSmith spend per day, workspace and project, read only:
 *   GET {host}/api/v1/orgs/current/billing  the current plan and the day it started;
 *   GET {host}/api/v1/orgs/current/billing/usage?starting_on&ending_before  per month, the meters LangSmith bills. On
 *       the current plan the "LangChain Standard Units - …" meters are dollars (one LSU is $1), per workspace; they
 *       match the invoice. The month to date for the current month;
 *   GET {host}/api/v1/orgs/current/billing/granular-usage?start_time&end_time&group_by=project&kind&trace_tier
 *       counts per day and project: kind=traces per trace tier (shortlived = base, longlived = extended retention), and
 *       kind=langsmith_deployments (nodes executed, agent runs, uptime seconds).
 * Dollars are the billed meters only: each month's meter is split over its workspace's projects and days by the
 * matching count (deployment dollars by uptime, base traces by base traces, extended upgrades by extended traces); a
 * meter with no count to split it is one workspace line spread over the month's days (allocate). Counts are never priced: granular uptime
 * counts instances (about two a deployment), includes the free deployment, and the plan bills compute and storage, not
 * minutes. A month before the plan's meters is counts only. Line items: workspace > project > meter.
 * Not the spend source: the card charges are; this is the langsmith service's breakdown, never added.
 */
const SOURCE = "langsmith";
const DEFAULT_SERVICE = "langsmith";
const DEFAULT_HOST = "https://api.smith.langchain.com";
const PATH = "/api/v1/orgs/current/billing/granular-usage";
const PLAN_PATH = "/api/v1/orgs/current/billing";
const BILLED_PATH = "/api/v1/orgs/current/billing/usage";
/** The billed meters that are dollars: one LangChain Standard Unit is $1. */
const LSU = "LangChain Standard Units - ";
/** Days per request: the docs state no cap; a month keeps each response small. */
const SPAN_DAYS = 31;

/**
 * The counted meters, what each counts and its unit (`per`: raw units in one). Uptime is as granular usage reports it:
 * instance minutes, about two a deployment a minute, the free deployment included.
 */
export const METERS: Record<string, { name: string; unit: string; per: number }> = {
    traces_shortlived: { name: "Base traces", unit: "trace", per: 1 },
    traces_longlived: { name: "Extended traces", unit: "trace", per: 1 },
    nodes_executed: { name: "Deployment nodes executed", unit: "node", per: 1 },
    agent_uptime_seconds: { name: "Deployment uptime (instance minutes)", unit: "minute", per: 60 },
};

/**
 * The dollars of a month before the plan: the billing API has no dollar meter for it (the older billing model), so the
 * card charges to the service posted the next month (LangSmith charges a month in arrears) are its dollars, split by
 * deployment uptime as the deployment meter is.
 */
export const CARD_METER = "Card charge (before the plan's billed meters)";

/** The count each billed meter is split by (the part after "LangChain Standard Units - "). Others: one workspace line. */
const SPLIT_BY: Record<string, string> = { Deployment: "agent_uptime_seconds", "Base Traces": "traces_shortlived", "Extended Trace Upgrades": "traces_longlived", [CARD_METER]: "agent_uptime_seconds" };

export interface LangsmithOptions {
    service: string;
    host: string;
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

/** One billed dollar meter for one month: its name after the LSU prefix, dollars, and dollars per workspace id. */
export interface LangsmithBilledRow {
    month: string;
    meter: string;
    value: number;
    groups: Record<string, unknown> | null;
}

/** The plan read: the day its billed meters start (null: no current plan, counts only). */
export interface LangsmithPlan {
    started_on: string | null;
    tier: string | null;
}

export const LANGSMITH_KINDS = { usage: "langsmith.usage", billed: "langsmith.billed", plan: "langsmith.plan" } as const;

interface OrgUsage {
    billable_metric_name?: string | null;
    start_timestamp?: string | null;
    value?: unknown;
    groups?: Record<string, unknown> | null;
}

/** A month's billed dollar meters: only the window that starts on the month's 1st (the API adds a clipped next one). */
export function billedRows(month: string, body: OrgUsage[]): LangsmithBilledRow[] {
    return body
        .filter((u) => u.start_timestamp?.slice(0, 10) === month && u.billable_metric_name?.startsWith(LSU) && typeof u.value === "number" && u.value !== 0)
        .map((u) => ({ month, meter: u.billable_metric_name!.slice(LSU.length), value: u.value as number, groups: u.groups ?? null }));
}

/** Stored with every month's billed read, meters or none: the month was read (no meter is $0, not "not read yet"). */
export const READ_MARK = "";

const NO_WORKSPACE = "(no workspace)";

const usageRow = (read: LangsmithUsageRow["read"], u: UsageRecord): LangsmithUsageRow => ({
    day: u.time_bucket?.slice(0, 10) ?? "",
    read,
    workspace_id: u.dimensions?.workspace_id || NO_WORKSPACE,
    workspace_name: u.dimensions?.workspace_name || u.dimensions?.workspace_id || NO_WORKSPACE,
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
 * Usage rows and billed meters -> one fact per day, project and meter for days in [from, to]: the count, and the share
 * of its month's billed meter (by the count, within the meter's workspace). A month's meter is split over every stored
 * day of that month, so the window holds whole months (reads start on the 1st; chunks end on a month's last day).
 */
export function langsmithFacts(rows: LangsmithUsageRow[], billed: LangsmithBilledRow[], o: LangsmithOptions, from: string, to: string): { facts: FactInput[]; unreadable: number; unsplit: number } {
    const b = new FactRows(null);
    const counts: { day: string; ws: string; path: ContributorRef[]; meter: string; qty: number; net: number }[] = [];
    const sorted = [...rows].sort((x, y) => (x.day + x.workspace_id + x.project_id).localeCompare(y.day + y.workspace_id + y.project_id));
    b.each(sorted, (r) => r.day, (r, day) => {
        for (const [meter, raw] of meterCounts(r)) {
            const count = b.money.read(raw);
            if (count == null || count === 0) continue;
            counts.push({ day, ws: r.workspace_id, path: rowPath(r, meter), meter, qty: count / METERS[meter].per, net: 0 });
        }
    });
    const wsNames = new Map(rows.map((r) => [r.workspace_id, r.workspace_name]));
    let unsplit = 0;
    for (const m of billed) {
        if (m.meter === READ_MARK) continue;
        const by = SPLIT_BY[m.meter];
        // Per workspace when the groups add up to the meter; else the whole meter over every workspace.
        const groups = Object.entries(m.groups ?? {}).filter((e): e is [string, number] => typeof e[1] === "number");
        // The meter is split over its groups first (whole cents that add up to it), then each share over its counts.
        const parts: [string | null, number][] = groups.length && Math.abs(groups.reduce((t, [, v]) => t + v, 0) - m.value) < 0.005 ? split(m.value, groups.map(([ws, v]) => ({ key: ws, weight: v }))).map((x): [string, number] => [x.key, x.amount]) : [[null, m.value]];
        for (const [ws, usd] of parts) {
            const of = (w: string | null) => (by ? counts.filter((c) => c.meter === by && monthStart(c.day) === m.month && (w == null || c.ws === w)) : []);
            // Granular usage grouped by project names no workspace: a workspace's meter then splits over those counts.
            let over = of(ws);
            if (ws != null && !over.length) over = of(NO_WORKSPACE);
            const weight = over.reduce((t, c) => t + c.qty, 0);
            if (weight > 0) {
                for (const x of split(usd, over.map((c) => ({ key: c, weight: c.qty })))) x.key.net += x.amount;
                continue;
            }
            // No count to split it by: one workspace line, spread over the month's days (through `to` for the month so far).
            unsplit += usd;
            const path: ContributorRef[] = [
                { kind: "account", id: ws ?? "(organization)", name: (ws && wsNames.get(ws)) || ws || "(organization)" },
                { kind: "sku", id: `lsu:${m.meter}`, name: `${m.meter} (not split)` },
            ];
            const next = addMonths(m.month, 1);
            const end = addDays(to, 1) < next && addDays(to, 1) > m.month ? addDays(to, 1) : next;
            for (const d of overDays(usd, `${m.month}T00:00:00.000Z`, `${end}T00:00:00.000Z`)) {
                if (d.day < from || d.day > to) continue;
                b.add(pathKey(d.day, path), fact({ service: o.service, date: d.day, path, net: d.amount }));
            }
        }
    }
    for (const c of counts) {
        if (c.day < from || c.day > to) continue;
        b.add(pathKey(c.day, c.path), fact({ service: o.service, date: c.day, path: c.path, net: c.net, quantity: c.qty, unit: METERS[c.meter].unit }));
    }
    return { ...b.result(), unsplit: Math.round(unsplit * 100) / 100 };
}

/** The current plan's first whole month: billed meters are dollars from it on. Null: no plan. */
export function firstBilledMonth(plan: LangsmithPlan): string | null {
    const start = plan.started_on?.slice(0, 10);
    if (!start) return null;
    return start === monthStart(start) ? start : addMonths(start, 1);
}

/** Earlier months whose billed meters one read stores at most (the rest on later reads, newest first). */
export const BILLED_BACKFILL_MONTHS = 6;

/**
 * The vendor read: the plan, the billed meters, and every count, a month per request. Billed meters are read for the
 * window's months from the plan's first (the current month, and the last one until its meters close), and once for
 * each earlier month of the plan with counts stored and no billed read stored yet, at most BILLED_BACKFILL_MONTHS per
 * read, newest first: a month counted before is split by its meters once they are stored. A month before the plan has
 * no dollar meter (its card charge is its dollars) and is not read. A closed month already stored is not read again;
 * one waiting for its retry is read when the retry is due. A month whose billed read fails is a retry gap.
 */
export async function fetchLangsmith(ctx: CollectContext<LangsmithOptions>): Promise<FetchOutput> {
    const client = vendorClient({ source: SOURCE, base: ctx.options.host.replace(/\/+$/, ""), headers: { "X-API-Key": ctx.secrets.api_key_env }, fetchImpl: ctx.fetchImpl, log: ctx.log });
    const info = (await client.get(PLAN_PATH, { path: PLAN_PATH })) as { current_plan?: { started_on?: unknown; tier?: unknown } | null } | null;
    const cp = info?.current_plan;
    const plan: LangsmithPlan = { started_on: typeof cp?.started_on === "string" ? cp.started_on : null, tier: typeof cp?.tier === "string" ? cp.tier : null };
    const billed: LangsmithBilledRow[] = [];
    const billedGaps: ReadGap[] = [];
    let billedRead = 0;
    const first = firstBilledMonth(plan);
    const stored = new Set((ctx.storedKeys ? await ctx.storedKeys(LANGSMITH_KINDS.billed) : []).filter((k) => k.endsWith(`|${READ_MARK}`)).map((k) => k.slice(0, 10)));
    const counted = new Set((ctx.storedKeys ? await ctx.storedKeys(LANGSMITH_KINDS.usage) : []).map((k) => k.slice(0, 10)).filter((d) => isDay(d)).map(monthStart));
    // Earlier months read by an earlier chunk of this read.
    const done = (ctx.readCache?.get("langsmith.billed_months") as Set<string> | undefined) ?? new Set<string>();
    ctx.readCache?.set("langsmith.billed_months", done);
    const waiting = (m: string) => (ctx.retrying ?? []).some((r) => r.from <= monthEnd(m) && r.to >= m);
    const planned = (m: string) => first != null && m >= first;
    const inWindow = monthStarts(ctx.window.from, ctx.window.to).filter(planned);
    const earlier = [...counted].filter((m) => planned(m) && monthEnd(m) < ctx.window.from && !stored.has(m) && !done.has(m) && !waiting(m)).sort().reverse();
    const backfilled = (ctx.readCache?.get("langsmith.billed_backfilled") as number | undefined) ?? 0;
    const backfill = earlier.slice(0, Math.max(0, BILLED_BACKFILL_MONTHS - backfilled));
    ctx.readCache?.set("langsmith.billed_backfilled", backfilled + backfill.length);
    if (earlier.length > backfill.length) ctx.log({ event: "langsmith_billed_backfill", months: backfill, later: earlier.length - backfill.length, reason: `at most ${BILLED_BACKFILL_MONTHS} earlier months' billed meters per read: the rest on the next reads` });
    const months = [...backfill.reverse(), ...inWindow];
    for (const m of months) done.add(m);
    for (const month of months) {
        const q = new URLSearchParams({ starting_on: `${month}T00:00:00Z`, ending_before: `${addMonths(month, 1)}T00:00:00Z` });
        try {
            const body = await client.get(`${BILLED_PATH}?${q}`, { path: BILLED_PATH });
            if (!Array.isArray(body)) throw new Error(`${SOURCE}: ${BILLED_PATH} did not answer a list`);
            billedRead += body.length;
            for (const r of billedRows(month, body as OrgUsage[])) billed.push(r);
            billed.push({ month, meter: READ_MARK, value: 0, groups: null });
        } catch (err) {
            const error = safeError(err);
            ctx.log({ event: "langsmith_billed_gap", month, error, reason: "this month's billed meters were not read: its stored facts stay, and a later run reads it again (retry)" });
            billedGaps.push({ from: month, to: monthEnd(month), what: "billed meters", error, retry: true });
        }
    }
    ctx.log({ event: "langsmith_billed_read", plan_started_on: plan.started_on?.slice(0, 10) ?? null, months: months.length, meters: billed.filter((r) => r.meter !== READ_MARK).length, usd: Math.round(billed.reduce((t, r) => t + r.value, 0) * 100) / 100 });
    const out = await readSpans<LangsmithUsageRow>(ctx, {
        meta: entityRecords(LANGSMITH_KINDS.plan, [plan], () => "current"),
        side: [{ ...sideKind(LANGSMITH_KINDS.billed, billed, (r) => r.month, (rows) => bucketRecords(LANGSMITH_KINDS.billed, rows, (r) => r.month, (r) => `${r.month}|${r.meter}`)), rows: billedRead }],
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
            return { rows, log: per };
        },
        dayOf: (r) => r.day,
        clip: true,
        records: (rows) => bucketRecords(LANGSMITH_KINDS.usage, rows, (r) => r.day, (r) => `${r.day}|${r.read}|${r.workspace_id}|${r.project_id}`),
    });
    return billedGaps.length ? { ...out, gaps: [...billedGaps, ...(out.gaps ?? [])] } : out;
}

/**
 * The months of the counts on the plan (from its first month; every month when no plan is stored yet) that have no
 * billed read stored. Their facts are not derived, so what is stored for them stays: never booked at $0 before it.
 */
export function unbilledMonths(rows: LangsmithUsageRow[], billed: LangsmithBilledRow[], plan: LangsmithPlan | undefined): string[] {
    const read = new Set(billed.map((b) => b.month));
    const first = plan ? firstBilledMonth(plan) : "";
    const months = new Set(rows.map((r) => (isDay(r.day) ? monthStart(r.day) : "")).filter((m) => m && first != null && m >= first && !read.has(m)));
    return [...months].sort();
}

/**
 * The months of the counts before the plan (every month with no plan), each with its card charges: those posted the
 * next calendar month (charged in arrears, a retry after a decline and a separate seat fee included). Null: none posted.
 */
export function cardMonths(rows: LangsmithUsageRow[], plan: LangsmithPlan | undefined, charges: { day: string; amount: number }[]): { month: string; usd: number | null }[] {
    if (!plan) return [];
    const first = firstBilledMonth(plan);
    const months = [...new Set(rows.map((r) => (isDay(r.day) ? monthStart(r.day) : "")).filter((m) => m && (first == null || m < first)))].sort();
    return months.map((m) => {
        const paid = charges.filter((c) => monthStart(c.day) === addMonths(m, 1));
        return { month: m, usd: paid.length ? Math.round(paid.reduce((t, c) => t + c.amount, 0) * 100) / 100 : null };
    });
}

/** Stored counts and billed meters -> facts at workspace > project > meter. No vendor call. */
export function deriveLangsmith(records: RawRecord[], ctx: DeriveContext<LangsmithOptions>): CollectOutput {
    const billed = bucketRows<LangsmithBilledRow>(records, LANGSMITH_KINDS.billed);
    const plan = payloads<LangsmithPlan>(records, LANGSMITH_KINDS.plan)[0];
    const all = bucketRows<LangsmithUsageRow>(records, LANGSMITH_KINDS.usage);
    // A month whose meters are not stored yet (a rebuild from records read before the meters were): never booked at $0.
    // Its stored facts are kept (keep); the next read stores its meters.
    const missing = unbilledMonths(all, billed, plan).filter((m) => monthEnd(m) >= ctx.window.from && m <= ctx.window.to);
    const rows = missing.length ? all.filter((x) => !missing.includes(monthStart(x.day))) : all;
    // Before the plan: the next month's card charges are the dollars, whatever partial meter the API shows for it.
    const inWindow = (m: string) => monthEnd(m) >= ctx.window.from && m <= ctx.window.to;
    const carded = cardMonths(rows, plan, ctx.serviceCharges ?? []).filter((c) => inWindow(c.month));
    const cardSet = new Set(carded.map((c) => c.month));
    const dollars = [...billed.filter((b) => !cardSet.has(b.month)), ...carded.flatMap((c) => (c.usd != null ? [{ month: c.month, meter: CARD_METER, value: c.usd, groups: null }] : []))];
    const unpaid = carded.filter((c) => c.usd == null).map((c) => c.month);
    const r = langsmithFacts(rows, dollars, ctx.options, ctx.window.from, ctx.window.to);
    if (carded.length) ctx.log({ event: "langsmith_card_months", months: carded.map((c) => c.month), unpaid, reason: "months before the plan's billed meters: the card charges posted the next month are their dollars" });
    if (missing.length) ctx.log({ event: "langsmith_billed_missing", months: missing, reason: "counts with no billed meters stored for their month: not derived, what is stored stays, and the next read stores the meters" });
    if (r.unsplit) ctx.log({ event: "langsmith_billed_unsplit", usd: r.unsplit, reason: "billed meters with no count to split them: one workspace line spread over the month's days" });
    const out = derived(ctx, "langsmith_derived", r, { workspaces: distinct(r.facts, 0), projects: distinct(r.facts, 1), billed_months: new Set(billed.map((b) => b.month)).size, plan_started_on: plan?.started_on?.slice(0, 10) ?? null, unbilled_months: missing.length });
    const gaps = unpaid.map((m) => ({ from: m, to: monthEnd(m), what: "dollars", error: "no billed meter and no card charge for this month: counts only" }));
    return { ...out, ...(missing.length ? { keep: missing.map((m) => ({ from: m, to: monthEnd(m) })) } : {}), ...(gaps.length ? { gaps } : {}) };
}

/** Facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectLangsmith = viaRaw(fetchLangsmith, deriveLangsmith);

const optionsSchema = object({
    service: string({ default: DEFAULT_SERVICE }),
    host: string({ default: DEFAULT_HOST, pattern: /^https:\/\/[a-z0-9.-]+$/, hint: "https://api.smith.langchain.com (or the EU host)" }),
    auth: object({ api_key_env: envName("LANGSMITH_API_KEY") }),
});

/** LangSmith: the billed dollar meters, split per workspace and project by trace and deployment counts. */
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
                scope: "a key of an org member with read access to every workspace and the org's billing (LangSmith has no read-only key role; the connector only calls GET billing, billing/usage and billing/granular-usage)",
                readOnly: false,
                required: true,
            },
        ],
        everyHours: 6,
        settleDays: 2,
        rereadDays: 3,
    // https://api.smith.langchain.com/redoc : granular usage states no history limit.
    history: historyCap("LangSmith documents no history limit for granular usage"),
        // A month's billed meters are split over the whole month: every read starts at the 1st, and the previous month
        // is re-read until the 3rd of the next (its meters close).
        lookback: { days: 3, monthClose: 3 },
        // Dollars from the billed meters (2); every stored month from its own billed read (3): rebuild the stored history
        // once, from the raw store, as the reads store the months' billed meters.
        deriveVersion: 3,
        onePerType: true,
    },
    options: optionsSchema as Connector<LangsmithOptions>["options"],
    serviceRefs: (o) => [{ path: "service", id: o.service, builtIn: o.service === DEFAULT_SERVICE }],
    serviceChargesOf: (o) => o.service,
    fetch: fetchLangsmith,
    derive: deriveLangsmith,
    collect: collectLangsmith,
};
