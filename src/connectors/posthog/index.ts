import { envName, object, string } from "../../config/schema.ts";
import { listField } from "../../http.ts";
import { daySpans } from "../../time.ts";
import { bearer, fieldCursor, vendorClient } from "../client.ts";
import { fact, FactMerger, isDay, pathKey } from "../facts.ts";
import { AmountCounter, parseAmount } from "../money.ts";
import { readSpans } from "../read-loop.ts";
import { bucketRecords, bucketRows, viaRaw } from "../raw.ts";
import { emptyOutput, type CollectContext, type CollectOutput, type Connector, type ContributorRef, type DeriveContext, type FactInput, type FetchOutput, type RawRecord } from "../types.ts";

/**
 * PostHog spend per day, product and project, from the organization billing API (posthog.com/docs/api/billing), read only:
 *   GET {host}/api/organizations/{org_id}/billing/spend/timeseries/?start_date&end_date&breakdowns=["type","team"]
 *       one series per product (type: product_analytics, enhanced_persons, session_replay...) and project (team id),
 *       dollars per day. At most one year per request; history reaches back past 2025-11.
 * Personal API key scoped to billing:read only (it cannot read events, persons or the organization).
 * The dollars are what PostHog bills: each billing period (the 3rd to the 2nd) sums to its card charge to the cent, so
 * this is the posthog service's spend source and the Brex charges are its payment. Line items: project > product.
 */
const SOURCE = "posthog";
const DEFAULT_SERVICE = "posthog";
const DEFAULT_HOST = "https://eu.posthog.com";
/** Days per request: the API refuses a range over a year; a month keeps each response small. */
const SPAN_DAYS = 31;
const BREAKDOWNS = JSON.stringify(["type", "team"]);

export interface PosthogOptions {
    service: string;
    /** The organization whose bill is read (a UUID), the key's scope. */
    org_id: string;
    /** The cloud the organization lives in (EU or US). */
    host: string;
    auth: { api_key_env: string };
}

/** One series of the spend timeseries, as the API sends it. */
interface SpendSeries {
    label?: string | null;
    data?: unknown[] | null;
    dates?: unknown[] | null;
    breakdown_value?: unknown;
}

/** One day of one series: the raw row stored. `usd` is as sent (a number, or whatever the API put there). */
export interface PosthogSpendRow {
    day: string;
    /** Product key, e.g. product_analytics. */
    type: string;
    /** Project (team) id. */
    team: string;
    /** "Production::Product analytics": project name and product name. */
    label: string;
    usd: unknown;
}

export const POSTHOG_KINDS = { spend: "posthog.spend" } as const;

/** Series -> one row per day. Exact zeros are no spend and are not stored; anything not a number is kept, to be counted. */
export function spendRows(series: SpendSeries[]): PosthogSpendRow[] {
    const rows: PosthogSpendRow[] = [];
    for (const s of series) {
        const [type, team] = Array.isArray(s.breakdown_value) ? s.breakdown_value.map(String) : [String(s.breakdown_value ?? ""), ""];
        const dates = s.dates ?? [];
        const data = s.data ?? [];
        dates.forEach((d, i) => {
            if (parseAmount(data[i]) === 0) return;
            rows.push({ day: String(d ?? ""), type: type || "(no product)", team: team || "(no project)", label: s.label ?? "", usd: data[i] });
        });
    }
    return rows;
}

/** project > product, named from the series label ("Production::Product analytics"). */
export function spendPath(r: PosthogSpendRow): ContributorRef[] {
    const [project, product] = r.label.includes("::") ? r.label.split("::", 2) : [r.team, r.label || r.type];
    return [
        { kind: "project", id: r.team, name: project || r.team },
        { kind: "sku", id: r.type, name: product || r.type },
    ];
}

/** Spend rows -> one fact per day, project and product, for days in [from, to]. */
export function posthogFacts(rows: PosthogSpendRow[], service: string, from: string, to: string): { facts: FactInput[]; unreadable: number } {
    const money = new AmountCounter();
    const merged = new FactMerger();
    let unreadable = 0;
    for (const r of rows) {
        if (!isDay(r.day)) {
            unreadable++;
            continue;
        }
        if (r.day < from || r.day > to) continue;
        const net = money.read(r.usd);
        if (net == null) continue;
        const path = spendPath(r);
        merged.add(pathKey(r.day, path), fact({ service, date: r.day, path, net }));
    }
    const facts = merged.facts().filter((f) => Math.abs(f.net) > 1e-9);
    return { facts, unreadable: unreadable + money.invalid };
}

/** The vendor read: the spend timeseries for the window, a month per request, every page. */
export async function fetchPosthog(ctx: CollectContext<PosthogOptions>): Promise<FetchOutput> {
    const client = vendorClient({ source: SOURCE, base: ctx.options.host.replace(/\/+$/, ""), headers: bearer(ctx.secrets.api_key_env), fetchImpl: ctx.fetchImpl, log: ctx.log });
    const path = `/api/organizations/${ctx.options.org_id}/billing/spend/timeseries/`;
    return readSpans<PosthogSpendRow>(ctx, {
        source: SOURCE,
        kind: POSTHOG_KINDS.spend,
        spans: daySpans(ctx.window.from, ctx.window.to, SPAN_DAYS),
        read: async (span) => {
            const q = new URLSearchParams({ start_date: span.from, end_date: span.to, breakdowns: BREAKDOWNS });
            const series = await client.pages<SpendSeries, string>("spend timeseries", async (cursor) => {
                const body = await client.get(cursor ?? `${path}?${q}`, { path });
                return { items: listField<SpendSeries>(body, "results", SOURCE, path), next: fieldCursor(body, "next") };
            });
            const rows = spendRows(series).filter((r) => !isDay(r.day) || (r.day >= span.from && r.day <= span.to));
            return { rows, log: { series: series.length } };
        },
        dayOf: (r) => r.day,
        records: (rows) => bucketRecords(POSTHOG_KINDS.spend, rows, (r) => r.day, (r) => `${r.day}|${r.team}|${r.type}`),
    });
}

/** Stored spend rows -> facts at project > product. No vendor call. */
export function derivePosthog(records: RawRecord[], ctx: DeriveContext<PosthogOptions>): CollectOutput {
    const out = emptyOutput();
    const r = posthogFacts(bucketRows<PosthogSpendRow>(records, POSTHOG_KINDS.spend), ctx.options.service, ctx.window.from, ctx.window.to);
    out.facts = r.facts;
    out.unreadable = r.unreadable;
    const total = r.facts.reduce((t, f) => t + f.net, 0);
    ctx.log({ event: "posthog_derived", from: ctx.window.from, to: ctx.window.to, facts: r.facts.length, projects: new Set(r.facts.map((f) => f.path[0].id)).size, products: new Set(r.facts.map((f) => f.path[1].id)).size, net: Math.round(total * 100) / 100, unreadable: r.unreadable });
    return out;
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectPosthog = viaRaw(fetchPosthog, derivePosthog);

const optionsSchema = object({
    service: string({ default: DEFAULT_SERVICE }),
    org_id: string({ pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, hint: "the PostHog organization id (a UUID)" }),
    host: string({ default: DEFAULT_HOST, pattern: /^https:\/\/[a-z0-9.-]+$/, hint: "https://eu.posthog.com or https://us.posthog.com" }),
    auth: object({ api_key_env: envName("POSTHOG_BILLING_KEY") }),
});

/** PostHog: daily spend per project and product (organization billing API). */
export const posthog: Connector<PosthogOptions> = {
    describe: {
        type: "posthog",
        vendor: "posthog",
        name: "PostHog",
        defaultCategory: "analytics",
        costType: "metered",
        kinds: ["project", "sku"],
        credentials: [
            {
                option: "api_key_env",
                what: "Personal API key",
                scope: "personal API key scoped to the one organization, billing:read only",
                readOnly: true,
                required: true,
            },
        ],
        everyHours: 6,
        settleDays: 2,
        rereadDays: 3,
        // Usage is reported through the previous day ("usage_reported_through"); a day can still move a day later.
        lookback: { days: 3 },
        onePerType: true,
    },
    options: optionsSchema as Connector<PosthogOptions>["options"],
    serviceRefs: (o) => (o.service !== DEFAULT_SERVICE ? [{ path: "service", id: o.service }] : []),
    fetch: fetchPosthog,
    derive: derivePosthog,
    collect: collectPosthog,
};
