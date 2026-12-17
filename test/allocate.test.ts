import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { overDays, split } from "../src/connectors/allocate.ts";
import { langsmithFacts, type LangsmithBilledRow, type LangsmithOptions, type LangsmithUsageRow } from "../src/connectors/langsmith/index.ts";
import { railwayFacts, type RailwayInvoice, type RailwayOptions, type RailwayUsage } from "../src/connectors/railway/index.ts";
import { cloudflareFacts, type CloudflareInvoice, type CloudflareSubscription } from "../src/connectors/cloudflare/index.ts";
import { dailyFacts, monthlyFacts, type CostRow } from "../src/connectors/datadog/index.ts";
import { toPlanFacts, type DepotOptions } from "../src/connectors/depot/index.ts";
import { toElevenLabsFacts } from "../src/connectors/elevenlabs/spend.ts";
import { expoFacts, type ExpoPeriod } from "../src/connectors/expo/index.ts";
import { neonFacts, type NeonUsage } from "../src/connectors/neon/index.ts";
import type { FactInput, RawRecord } from "../src/connectors/types.ts";
import { vercelFacts, type VercelCharge } from "../src/connectors/vercel/index.ts";
import { addDays, addMonths } from "../src/time.ts";

/**
 * Every provider total a connector books (an invoice, the open period's figure, a billed meter, a card charge) goes
 * through one allocator: the booked days add up to the total, to the cent, and a period's total is never on one day.
 * A seeded generator, so a failure repeats. Invented ids and amounts only.
 */

function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
        s = (s * 1_664_525 + 1_013_904_223) >>> 0;
        return s / 2 ** 32;
    };
}
const cents = (x: number) => Math.round(x * 100);
const sum = (xs: number[]) => xs.reduce((t, x) => t + x, 0);

describe("the allocator", () => {
    it("split: the parts are whole cents and add up to the total, whatever the weights", () => {
        const r = rng(1);
        for (let i = 0; i < 500; i++) {
            const total = Math.round(r() * 1_000_000) / 100;
            const n = 1 + Math.floor(r() * 40);
            const parts = Array.from({ length: n }, (_, k) => ({ key: k, weight: r() < 0.2 ? 0 : r() * 1000 }));
            const out = split(total, parts);
            assert.equal(sum(out.map((x) => cents(x.amount))), cents(total));
            assert.ok(out.every((x) => cents(x.amount) === x.amount * 100 || Math.abs(cents(x.amount) - x.amount * 100) < 1e-6));
        }
        // No weight at all: equal parts, the total still whole.
        assert.deepEqual(split(1, [{ key: "a", weight: 0 }, { key: "b", weight: 0 }, { key: "c", weight: 0 }]).map((x) => x.amount), [0.34, 0.33, 0.33]);
        assert.deepEqual(split(5, []), []);
    });

    it("overDays: a period's total is spread over its days by time and adds up to it", () => {
        const r = rng(2);
        for (let i = 0; i < 300; i++) {
            const start = Date.parse("2026-01-01T00:00:00Z") + Math.floor(r() * 300 * 86_400_000);
            const end = start + Math.floor((1 + r() * 40) * 86_400_000);
            const total = Math.round(r() * 500_000) / 100;
            const out = overDays(total, new Date(start).toISOString(), new Date(end).toISOString());
            assert.equal(sum(out.map((x) => cents(x.amount))), cents(total));
            assert.ok(out.length >= 2, "a period of more than a day is never on one day");
        }
    });
});

describe("connectors that book provider totals add up to them", () => {
    it("railway: every invoice and the open period's figure, with or without usage read", () => {
        const r = rng(3);
        const R: Pick<RailwayOptions, "service" | "prices" | "invoice_items"> = { service: "railway", prices: {}, invoice_items: {} };
        for (let i = 0; i < 40; i++) {
            const invoices: RailwayInvoice[] = [];
            const usage: RailwayUsage[] = [];
            let t = Date.parse("2026-06-13T23:09:58.000Z");
            let expected = 0;
            for (let k = 0; k < 5; k++) {
                const s = new Date(t).toISOString();
                t += 30 * 86_400_000;
                const e = new Date(t).toISOString();
                const total = 2_000 + Math.floor(r() * 200_000);
                invoices.push({ invoiceId: `in_${k}`, periodStart: s, periodEnd: e, total, status: "paid", spendCommitmentPrepayment: false, items: [{ productId: "prod_plan", priceDollars: 20, quantity: 1 }] });
                expected += total / 100;
                // Some periods have usage read (daily rows or one row for the whole period), some none (a gap).
                const mode = Math.floor(r() * 3);
                if (mode === 1) for (let d = 0; d < 5; d++) usage.push({ day: new Date(Date.parse(s) + (d + 1) * 86_400_000).toISOString().slice(0, 10), to: new Date(Date.parse(s) + (d + 1) * 86_400_000).toISOString().slice(0, 10), project_id: `p-${d % 3}`, service_id: "s", environment_id: "e", measurement: "CPU_USAGE", value: 1 + r() * 1000 });
                if (mode === 2) usage.push({ day: s.slice(0, 10), to: new Date(t - 86_400_000).toISOString().slice(0, 10), project_id: "p-0", service_id: "s", environment_id: "e", measurement: "MEMORY_USAGE_GB", value: 1 + r() * 1000, at: s });
            }
            const open = Math.round(r() * 50_000) / 100;
            expected += open;
            const out = railwayFacts(usage, [], invoices, [{ periodStart: new Date(t).toISOString(), periodEnd: new Date(t + 30 * 86_400_000).toISOString(), currentUsage: open }], R, "2026-01-01", "2027-12-31", new Date(t + 5 * 86_400_000).toISOString().slice(0, 10));
            assert.equal(out.estimated, 0);
            assert.equal(sum(out.facts.map((f) => cents(f.net))), cents(expected), `run ${i}`);
            assert.ok(new Set(out.facts.filter((f) => f.path.at(-1)?.id === "usage-unsplit").map((f) => f.date)).size !== 1, "an unsplit period on one day");
        }
    });

    it("langsmith: every billed meter and card charge, split by counts or, with none, over the month's days", () => {
        const r = rng(4);
        const O = { service: "langsmith", host: "https://api.smith.langchain.com", auth: { api_key_env: "K" } } as LangsmithOptions;
        for (let i = 0; i < 40; i++) {
            const rows: LangsmithUsageRow[] = [];
            for (let d = 1; d <= 30; d++) {
                if (r() < 0.3) continue;
                rows.push({ day: `2026-11-${String(d).padStart(2, "0")}`, read: "deployments", workspace_id: "w", workspace_name: "w", project_id: `p-${d % 4}`, project_name: "p", traces: null, nodes_executed: 1, agent_runs: null, agent_uptime_seconds: 60 + Math.floor(r() * 86_400) });
            }
            const billed: LangsmithBilledRow[] = [
                { month: "2026-11-01", meter: "Deployment", value: Math.round(r() * 500_000) / 100, groups: null },
                { month: "2026-11-01", meter: "Fleet", value: Math.round(r() * 10_000) / 100, groups: null },
                { month: "2026-11-01", meter: "Card charge (before the plan's billed meters)", value: Math.round(r() * 100_000) / 100, groups: null },
            ];
            const out = langsmithFacts(rows, billed, O, "2026-11-01", "2026-11-30");
            assert.equal(sum(out.facts.map((f) => cents(f.net))), cents(sum(billed.map((b) => b.value))), `run ${i}`);
        }
    });
    
    it("langsmith: a meter split by workspace books every cent of it", () => {
        // $1.00 over three workspaces at 0.333/0.333/0.334: each workspace rounded on its own booked 99 cents.
        const O = { service: "langsmith", host: "https://api.smith.langchain.com", auth: { api_key_env: "K" } } as LangsmithOptions;
        const rows: LangsmithUsageRow[] = ["w-a", "w-b", "w-c"].map((w) => ({ day: "2026-11-05", read: "deployments", workspace_id: w, workspace_name: w, project_id: `p-${w}`, project_name: "p", traces: null, nodes_executed: 1, agent_runs: null, agent_uptime_seconds: 3_600 }));
        const billed: LangsmithBilledRow[] = [{ month: "2026-11-01", meter: "Deployment", value: 1, groups: { "w-a": 0.333, "w-b": 0.333, "w-c": 0.334 } }];
        const out = langsmithFacts(rows, billed, O, "2026-11-01", "2026-11-30");
        assert.equal(sum(out.facts.map((f) => cents(f.net))), 100);
        const r = rng(5);
        for (let i = 0; i < 200; i++) {
            const n = 2 + Math.floor(r() * 6);
            const value = Math.round(r() * 100_000) / 100;
            const w = Array.from({ length: n }, () => r());
            const tw = sum(w);
            const groups = Object.fromEntries(w.map((x, k) => [`w-${k}`, Math.round((value * x) / tw * 1000) / 1000]));
            const fix = value - sum(Object.values(groups));
            groups["w-0"] = Math.round((groups["w-0"] + fix) * 1000) / 1000;
            const rs: LangsmithUsageRow[] = Object.keys(groups).map((ws) => ({ day: "2026-11-05", read: "deployments", workspace_id: ws, workspace_name: ws, project_id: `p-${ws}`, project_name: "p", traces: null, nodes_executed: 1, agent_runs: null, agent_uptime_seconds: 1 + Math.floor(r() * 86_400) }));
            const o = langsmithFacts(rs, [{ month: "2026-11-01", meter: "Deployment", value, groups }], O, "2026-11-01", "2026-11-30");
            assert.equal(sum(o.facts.map((f) => cents(f.net))), cents(value), `run ${i}`);
        }
    });
});

/** No one day holds a period's whole total: more than one day is booked, and none holds all of it. */
function notLumped(facts: FactInput[], what: string): void {
    const days = new Map<string, number>();
    for (const f of facts) days.set(f.date, (days.get(f.date) ?? 0) + cents(f.net));
    const all = sum([...days.values()]);
    assert.ok(days.size > 1 && Math.max(...days.values()) < all, `${what}: ${days.size} day(s) hold ${all} cents`);
}
const iso = (ms: number) => new Date(ms).toISOString();
const DAY = 86_400_000;

describe("every other connector that books provider totals adds up to them, to the cent, never on one day", () => {
    it("datadog: a month's final cost, and a month-to-date running total read with days missing", () => {
        const r = rng(5);
        for (let i = 0; i < 40; i++) {
            const month = `2026-${String(1 + Math.floor(r() * 12)).padStart(2, "0")}-01`;
            const products = ["infra_host", "apm_host", "logs_ingested"].filter(() => r() < 0.8);
            if (!products.length) products.push("infra_host");
            const charges = products.map((p) => ({ product_name: p, charge_type: "on_demand", cost: 1 + Math.round(r() * 100_000) / 100 }));
            const hist: CostRow[] = [{ type: "cost_by_org", attributes: { date: `${month}T00:00:00Z`, charges: [...charges, { product_name: "infra_host", charge_type: "total", cost: 0 }] } }];
            const m = monthlyFacts(hist, "datadog", month, addDays(addMonths(month, 1), -1));
            assert.equal(sum(m.facts.map((f) => cents(f.net))), sum(charges.map((c) => cents(c.cost))), `historical run ${i}`);
            notLumped(m.facts, `historical run ${i}`);
            // Running totals on a few days of the month (the 1st always: the read starts there), each charge rising.
            const days = [month, ...Array.from({ length: 27 }, (_, d) => addDays(month, d + 1)).filter(() => r() < 0.3)];
            const run = new Map(products.map((p) => [p, 0]));
            // A day's rise: whole cents, or (a cheap product) a fraction of a cent, as Datadog reports it.
            const rise = () => (r() < 0.4 ? Math.round(r() * 900) / 1e5 : Math.round(r() * 5_000) / 100);
            const rows: CostRow[] = days.map((d) => ({ type: "cost_by_org", attributes: { date: `${d}T00:00:00Z`, charges: products.map((p) => ({ product_name: p, charge_type: "on_demand", cost: run.set(p, run.get(p)! + rise()).get(p)! })) } }));
            const last = days.at(-1)!;
            const e = dailyFacts(rows, "datadog", month, last);
            assert.equal(sum(e.facts.map((f) => cents(f.net))), sum([...run.values()].map(cents)), `estimated run ${i}`);
        }
    });

    it("depot: the plan's monthly fee, over any split of the month into windows", () => {
        const r = rng(6);
        for (let i = 0; i < 40; i++) {
            const month = `2026-${String(1 + Math.floor(r() * 12)).padStart(2, "0")}-01`;
            const end = addDays(addMonths(month, 1), -1);
            const fee = 1 + Math.round(r() * 200_000) / 100;
            const o: DepotOptions = { service: "depot", price_per_minute: { default: 0.004 }, build_per_minute: 0.04, storage_per_gb_month: 0.2, plan: { name: "Plan", monthly: fee, included: { github_actions_minutes: 0, build_minutes: 0, storage_gb: 0 } }, auth: { token_env: "T" } };
            const series = [{ date: month, githubActions: { billableSeconds: 0 }, containerBuilds: { billableSeconds: 0 }, storage: { layerCacheGb: 0, remoteBuildCacheGb: 0 } }];
            const cut = addDays(month, Math.floor(r() * 27));
            const plan = [...toPlanFacts(series, o, month, cut).facts, ...toPlanFacts(series, o, addDays(cut, 1), end).facts].filter((f) => f.path[0].id === "plan");
            assert.equal(sum(plan.map((f) => cents(f.net))), cents(fee), `run ${i}`);
            notLumped(plan, `run ${i}`);
        }
    });

    it("neon: a monthly total, alone or with the days the daily range reads", () => {
        const r = rng(7);
        const N = { service: "neon", prices: { scale: { compute_unit_seconds: 0.25 } }, included: {} };
        for (let i = 0; i < 40; i++) {
            const month = `2026-${String(1 + Math.floor(r() * 11)).padStart(2, "0")}-01`;
            const hours = 1 + Math.floor(r() * 2_000);
            const u = (start: string, granularity: NeonUsage["granularity"], h: number): NeonUsage => ({ granularity, project_id: "p", plan: "scale", period: month, start, metrics: [{ metric_name: "compute_unit_seconds", value: h * 3_600 }] });
            // Sometimes the daily range starts inside the month: its days are read day by day, the rest is the monthly total's.
            const first = r() < 0.5 ? addDays(month, 5 + Math.floor(r() * 20)) : null;
            const daily = first ? [u(first, "daily", Math.floor(hours / 4))] : [];
            const out = neonFacts(daily, [u(month, "monthly", hours)], new Map(), N, month, addDays(addMonths(month, 1), -1));
            const dailyUsd = daily.reduce((t, d) => t + (Number(d.metrics[0].value) / 3_600) * 0.25, 0);
            assert.equal(sum(out.facts.map((f) => cents(f.net))), cents((hours - Math.floor(hours / 4) * (first ? 1 : 0)) * 0.25) + cents(dailyUsd), `run ${i}`);
            notLumped(out.facts.filter((f) => !first || f.date < first), `run ${i}`);
        }
    });

    it("expo: a period's plan fee, overage and API build cost, split over builds or over its days", () => {
        const r = rng(8);
        const E = { service: "expo", account: "acme", build_prices: {}, charged_priorities: ["HIGH"] };
        for (let i = 0; i < 40; i++) {
            const start = Date.parse("2026-03-02T22:28:56.000Z") + Math.floor(r() * 200) * DAY;
            const end = start + 30 * DAY;
            const recurring = Math.floor(r() * 30_000);
            const buildCost = Math.floor(r() * 10_000);
            const updates = Math.floor(r() * 5_000);
            const period: ExpoPeriod = { start: iso(start), end: iso(end), planCode: "production", totalCostCents: null, usageCostCents: null, usageCostAfterCreditCents: null, recurringCostCents: recurring, planMetrics: [], overageMetrics: [{ service: "BUILDS", serviceMetric: "BUILDS", value: 1, totalCost: buildCost }, { service: "UPDATES", serviceMetric: "UNIQUE_UPDATERS", value: 10, totalCost: updates }] };
            const builds = Array.from({ length: Math.floor(r() * 6) }, (_, k) => ({ id: `b${k}`, app_id: "app", platform: r() < 0.5 ? "IOS" : "ANDROID", status: "FINISHED", priority: r() < 0.5 ? "HIGH" : "NORMAL", resourceClassDisplayName: "Medium", isWaived: false, createdAt: iso(start + Math.floor(r() * 29) * DAY + 3_600_000) }));
            const out = expoFacts([{ id: "app", fullName: "@acme/app" }], builds, [period], E, iso(start - DAY).slice(0, 10), iso(end + DAY).slice(0, 10), iso(end + 2 * DAY).slice(0, 10));
            assert.equal(sum(out.facts.map((f) => cents(f.net))), recurring + buildCost + updates, `run ${i}`);
            notLumped(out.facts.filter((f) => f.path[1].id === "plan"), `plan run ${i}`);
        }
    });

    it("cloudflare: renewals, first charges and other charges, over every period they pay", () => {
        const r = rng(9);
        for (let i = 0; i < 40; i++) {
            const s3Freq = r() < 0.5 ? "monthly" : "yearly";
            // The current period as read: the first one, or one or more renewals later (it moves on at each renewal).
            const later = s3Freq === "monthly" ? ["2026-11-19T00:00:00Z", "2026-12-19T00:00:00Z", "2027-03-19T00:00:00Z"] : ["2026-11-19T00:00:00Z", "2027-11-19T00:00:00Z", "2028-11-19T00:00:00Z"];
            const s3Start = later[Math.floor(r() * 3)];
            const subs: CloudflareSubscription[] = [
                { id: "s1", zone: { id: "z1", name: "a.test" }, rate_plan: { id: "pro" }, frequency: "monthly", price: 25, created_date: "2026-01-02T10:00:00Z", current_period_start: "2026-11-19T00:00:00Z" },
                { id: "s2", zone: { id: "z2", name: "b.test" }, rate_plan: { id: "acm" }, frequency: "monthly", price: 10, created_date: "2026-01-02T10:00:00Z", current_period_start: "2026-11-19T00:00:00Z" },
                { id: "s3", zone: { id: "z3", name: "c.test" }, rate_plan: { id: "biz" }, frequency: s3Freq, price: 200, created_date: "2026-11-21T17:25:01Z", current_period_start: s3Start },
            ];
            const amt = () => 1 + Math.round(r() * 50_000) / 100;
            const invoices: CloudflareInvoice[] = [
                { id: "renew", occurred_at: "2026-11-19T10:20:36Z", amount: amt(), currency: "usd" },
                { id: "first", occurred_at: "2026-11-21T17:24:56Z", amount: amt(), currency: "usd" },
                { id: "other", occurred_at: "2026-11-09T22:57:23Z", amount: amt(), currency: "usd" },
            ];
            const out = cloudflareFacts(invoices, subs, [], { service: "cloudflare", match_seconds: 120 }, "2026-11-01", "2027-12-31");
            assert.equal(sum(out.facts.map((f) => cents(f.net))), sum(invoices.map((x) => cents(Number(x.amount)))), `run ${i}`);
            for (const z of ["z1", "z2", "z3"]) notLumped(out.facts.filter((f) => f.path[0].id === z), `${z} run ${i}`);
            // The first charge runs to the first renewal after it (Dec 19, or Nov 19 a year on), whichever period is current.
            const z3 = out.facts.filter((f) => f.path[0].id === "z3").map((f) => f.date).sort();
            assert.equal(z3.at(-1), s3Freq === "monthly" ? "2026-12-18" : "2027-11-18", `z3 run ${i} (current period from ${s3Start})`);
        }
    });

    it("vercel: FOCUS charges of one day or of a longer charge period", () => {
        const r = rng(10);
        for (let i = 0; i < 40; i++) {
            const rows: VercelCharge[] = Array.from({ length: 1 + Math.floor(r() * 8) }, (_, k) => {
                const start = Date.parse("2026-06-01T07:00:00.000Z") + Math.floor(r() * 60) * DAY;
                const days = r() < 0.4 ? 1 : 2 + Math.floor(r() * 30);
                return { ChargePeriodStart: iso(start), ChargePeriodEnd: iso(start + days * DAY), BilledCost: Math.round(r() * 100_000) / 100, EffectiveCost: null, ChargeCategory: "Usage", ServiceName: `p${k}`, SkuId: `sku${k}`, Tags: {} };
            });
            const out = vercelFacts(rows, "vercel", "2026-05-01", "2026-12-31");
            assert.equal(sum(out.facts.map((f) => cents(f.net))), sum(rows.map((x) => cents(Number(x.BilledCost)))), `run ${i}`);
            for (const x of rows) {
                const long = Date.parse(x.ChargePeriodEnd!) - Date.parse(x.ChargePeriodStart!) > DAY;
                if (long && Number(x.BilledCost) >= 1) notLumped(out.facts.filter((f) => f.path[2].id === x.SkuId), `${x.SkuId} run ${i}`);
            }
        }
    });

    it("elevenlabs: a period's overage, read on some of its days", () => {
        const r = rng(11);
        const unix = (s: string) => Math.floor(Date.parse(s) / 1000);
        for (let i = 0; i < 40; i++) {
            const reset = "2027-01-11T00:00:00Z";
            const days = Array.from({ length: 30 }, (_, d) => addDays("2026-12-11", d)).filter((d, k) => k === 29 || r() < 0.4);
            let overage = 0;
            const records: RawRecord[] = days.map((d) => {
                overage += 0.01 + Math.round(r() * 1_000) / 100;
                return { kind: "elevenlabs.subscription", key: d, day: d, payload: { character_count: 1, character_limit: 2, current_overage: { amount: overage.toFixed(2), currency: "usd" }, next_character_count_reset_unix: unix(reset), character_refresh_period: "monthly_period", currency: "usd" } };
            });
            const out = toElevenLabsFacts(records, "elevenlabs", { from: "2026-12-01", to: "2027-01-10" });
            assert.equal(sum(out.facts.map((f) => cents(f.net))), cents(overage), `run ${i}`);
            // Every day of the period through the last snapshot holds its share: none is left for the next day read.
            assert.equal(new Set(out.facts.map((f) => f.date)).size, 30, `run ${i}`);
        }
    });
});
