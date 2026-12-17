import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { railwayFacts, type RailwayInvoice, type RailwayOptions } from "../src/connectors/railway/index.ts";
import { dailyFacts, monthlyFacts, type CostRow } from "../src/connectors/datadog/index.ts";
import { toPlanFacts, type DepotOptions } from "../src/connectors/depot/index.ts";
import { neonFacts, type NeonUsage } from "../src/connectors/neon/index.ts";
import { expoFacts, type ExpoPeriod } from "../src/connectors/expo/index.ts";
import { cloudflareFacts, type CloudflareInvoice, type CloudflareSubscription } from "../src/connectors/cloudflare/index.ts";
import { vercelFacts, type VercelCharge } from "../src/connectors/vercel/index.ts";
import { toElevenLabsFacts } from "../src/connectors/elevenlabs/spend.ts";
import type { FactInput, RawRecord } from "../src/connectors/types.ts";
import { fixture } from "./helpers.ts";

/**
 * A provider's period total (an invoice, a plan fee, a month's cost) is spread over the days of its period: by usage
 * share, or evenly by time when there is no usage to split it by. It is never booked whole on one day of its period,
 * and never dropped. One describe per connector, each with the shape that connector's API sends. Invented ids and
 * amounts only.
 */

const cents = (x: number) => Math.round(x * 100);
const total = (facts: FactInput[]) => cents(facts.reduce((t, f) => t + f.net, 0)) / 100;
const byDay = (facts: FactInput[]) => {
    const m = new Map<string, number>();
    for (const f of facts) m.set(f.date, cents((m.get(f.date) ?? 0) + f.net) / 100);
    return m;
};
/** The largest share of `facts` that sits on one day. */
const biggestDay = (facts: FactInput[]) => Math.max(...byDay(facts).values()) / total(facts);

describe("railway: an invoice's flat lines (plan, committed-spend top-up)", () => {
    // The shape of customer.invoices: a period from 23:09:58 UTC to the same time a month later, the plan and top-up as
    // whole-dollar lines, seats at $0, memory as a per-unit price.
    const invoice: RailwayInvoice = {
        invoiceId: "in_period",
        periodStart: "2026-10-13T23:09:58.000Z",
        periodEnd: "2026-11-13T23:09:58.000Z",
        total: 200_000,
        status: "paid",
        spendCommitmentPrepayment: false,
        items: [
            { productId: "prod_topup", priceDollars: 163.54, quantity: 1 },
            { productId: "prod_seat", priceDollars: 0, quantity: 17 },
            { productId: "prod_plan", priceDollars: 20, quantity: 1 },
            { productId: "prod_mem", priceDollars: 2.3148148e-7, quantity: 5_393_179_215 },
        ],
    };
    const R: Pick<RailwayOptions, "service" | "prices" | "invoice_items"> = { service: "railway", prices: {}, invoice_items: { prod_plan: "Pro plan", prod_topup: "Committed spend top-up" } };

    it("are spread over the invoice's period, not booked on its last day", () => {
        const r = railwayFacts([], [], [invoice], [], R, "2026-10-01", "2026-11-30", "2026-11-30");
        const flat = r.facts.filter((f) => f.path.at(-1)?.id === "prod_plan" || f.path.at(-1)?.id === "prod_topup");
        assert.equal(total(flat), 183.54);
        const days = [...byDay(flat).keys()].sort();
        assert.equal(days[0], "2026-10-13");
        assert.equal(days.at(-1), "2026-11-13");
        assert.ok(biggestDay(flat) < 0.05, `one day holds ${Math.round(biggestDay(flat) * 100)}% of the flat lines`);
        // The whole invoice is booked: usage (unsplit, no usage read) and the flat lines.
        assert.equal(total(r.facts), 2_000);
    });
});

describe("datadog: a month's final cost (historical_cost)", () => {
    it("is spread over the month's days, not booked on its 1st", () => {
        // historical_cost: one row per month, dated its 1st, with the month's cost per product and charge type.
        const rows = (fixture("datadog-historical.json") as { data: CostRow[] }).data.filter((r) => r.attributes?.date?.startsWith("2026-10"));
        const r = monthlyFacts(rows, "datadog", "2026-10-01", "2026-10-31");
        assert.equal(total(r.facts), 874.6);
        assert.equal(byDay(r.facts).size, 31);
        assert.ok(biggestDay(r.facts) < 0.05, `one day holds ${Math.round(biggestDay(r.facts) * 100)}% of the month`);
        // A window that holds part of the month books only its days' share.
        const part = monthlyFacts(rows, "datadog", "2026-10-15", "2026-10-31");
        assert.equal(byDay(part.facts).size, 17);
    });
});

describe("datadog: month-to-date estimated cost with days missing", () => {
    it("spreads a running total's rise over the days it covers, not on the next day read", () => {
        // estimated_cost (cumulative): Nov 1 and Nov 30 only, as the fixture serves it. The rise from Nov 1 to Nov 30
        // is the cost of Nov 2 to Nov 30.
        const rows = (fixture("datadog-estimated-daily.json") as { data: CostRow[] }).data.filter((r) => r.attributes?.date?.startsWith("2026-11"));
        const r = dailyFacts(rows, "datadog", "2026-11-01", "2026-11-30");
        assert.equal(total(r.facts), 1_000);
        assert.equal(byDay(r.facts).get("2026-11-01"), 40);
        assert.equal(byDay(r.facts).size, 30);
        const rest = r.facts.filter((f) => f.date > "2026-11-01");
        assert.ok(biggestDay(rest) < 0.05, `one day holds ${Math.round(biggestDay(rest) * 100)}% of Nov 2 to Nov 30`);
    });
});

describe("depot: the plan's monthly fee", () => {
    // GetOrganizationUsageSeries: one row per UTC day from the month's 1st (Connect JSON: seconds as strings or numbers).
    const days = Array.from({ length: 30 }, (_, i) => ({
        date: `2026-11-${String(i + 1).padStart(2, "0")}`,
        githubActions: { billableSeconds: "600000" },
        containerBuilds: { billableSeconds: 60_000 },
        storage: { layerCacheGb: 80, remoteBuildCacheGb: 400 },
    }));
    const o: DepotOptions = { service: "depot", price_per_minute: { default: 0.006 }, build_per_minute: 0.04, storage_per_gb_month: 0.2, plan: { name: "Startup plan", monthly: 200, included: { github_actions_minutes: 20_000, build_minutes: 5_000, storage_gb: 250 } }, auth: { token_env: "T" } };
    const plan = (facts: FactInput[]) => facts.filter((f) => f.path[0].id === "plan");

    it("is spread over the month's days, not booked on its 1st", () => {
        const month = plan(toPlanFacts(days, o, "2026-11-01", "2026-11-30").facts);
        assert.equal(total(month), 200);
        assert.equal(byDay(month).size, 30);
        assert.ok(biggestDay(month) < 0.05, `one day holds ${Math.round(biggestDay(month) * 100)}% of the fee`);
        // A window inside the month books its days' share; the windows of a month add up to the fee.
        const a = plan(toPlanFacts(days, o, "2026-11-01", "2026-11-09").facts);
        const b = plan(toPlanFacts(days, o, "2026-11-10", "2026-11-30").facts);
        assert.equal(total([...a, ...b]), 200);
        assert.ok(total(b) > 0);
    });
});

describe("neon: a month older than the daily range (monthly granularity)", () => {
    // consumption_history monthly: one timeframe per month, starting on its 1st; daily: one per UTC day, the last 60.
    const m = (start: string, granularity: NeonUsage["granularity"], cuSeconds: number): NeonUsage => ({ granularity, project_id: "p-ana", plan: "scale", period: "2026-09-01T00:00:00Z", start, metrics: [{ metric_name: "compute_unit_seconds", value: cuSeconds }] });
    const N = { service: "neon", prices: {}, included: {} };
    const names = new Map([["p-ana", "analytics"]]);

    it("is spread over the month's days, not booked on its 1st", () => {
        // September: 100 CU-hours at $0.222.
        const r = neonFacts([], [m("2026-09-01", "monthly", 360_000)], names, N, "2026-09-01", "2026-09-30");
        assert.equal(total(r.facts), 22.2);
        assert.equal(byDay(r.facts).size, 30);
        assert.ok(biggestDay(r.facts) < 0.05, `one day holds ${Math.round(biggestDay(r.facts) * 100)}% of the month`);
    });

    it("the month the daily range starts in: its days before the range share the rest of the month's total", () => {
        // October: 100 CU-hours for the month; Oct 14 to Oct 31 read day by day (10 CU-hours each day read here: 2 days).
        const daily = [m("2026-10-14", "daily", 36_000), m("2026-10-15", "daily", 36_000)];
        const r = neonFacts(daily, [m("2026-10-01", "monthly", 360_000)], names, N, "2026-10-01", "2026-10-31");
        assert.equal(total(r.facts), 22.2);
        const before = r.facts.filter((f) => f.date < "2026-10-14");
        assert.equal(byDay(before).size, 13);
        assert.equal(total(before), 17.76);
        assert.ok(biggestDay(before) < 0.1, `one day holds ${Math.round(biggestDay(before) * 100)}% of Oct 1 to Oct 13`);
    });
});

describe("expo: a billing period's plan fee, overage and unsplit build cost", () => {
    // billingPeriod / billingPeriodUsage / usageMetrics.byBillingPeriod: a period from 22:28:56 UTC to the same time a
    // month later; cents; the plan's build credit as the BUILDS plan metric's limit.
    const period: ExpoPeriod = {
        start: "2026-11-02T22:28:56.000Z",
        end: "2026-12-02T22:28:56.000Z",
        planCode: "production_plus",
        totalCostCents: 21_334,
        usageCostCents: 1_934,
        usageCostAfterCreditCents: 1_434,
        recurringCostCents: 19_900,
        planMetrics: [{ service: "BUILDS", serviceMetric: "BUILDS", value: 700, limit: 500 }],
        overageMetrics: [
            { service: "BUILDS", serviceMetric: "BUILDS", value: 1, totalCost: 200 },
            { service: "UPDATES", serviceMetric: "UNIQUE_UPDATERS", value: 1_234, totalCost: 1_234 },
        ],
    };
    const E = { service: "expo", account: "acme", build_prices: {}, charged_priorities: ["HIGH"] };

    it("are spread over the period's days, not booked on its first", () => {
        // No build in the period: the API's $2 of build cost has nothing to split it by.
        const r = expoFacts([], [], [period], E, "2026-11-01", "2026-12-12");
        assert.equal(total(r.facts), 213.34);
        const days = [...byDay(r.facts).keys()].sort();
        assert.equal(days[0], "2026-11-02");
        assert.equal(days.at(-1), "2026-12-02");
        assert.ok(biggestDay(r.facts) < 0.05, `one day holds ${Math.round(biggestDay(r.facts) * 100)}% of the period`);
    });
});

describe("cloudflare: an invoice that pays a subscription's period", () => {
    // billing/history and subscriptions as the API sends them (fixtures): a monthly renewal on the 19th for two
    // subscriptions ($35), and a first, prorated charge for a Pro plan bought on Nov 21 ($21.80).
    const subs = (fixture("cloudflare-subscriptions.json") as { result: CloudflareSubscription[] }).result;
    const invoices = (fixture("cloudflare-billing-history.json") as { result: CloudflareInvoice[] }).result.filter((i) => i.id === "inv-renew" || i.id === "inv-pro-a");
    const C = { service: "cloudflare", match_seconds: 120 };

    it("is spread over the month it pays for, not booked on the day it was charged", () => {
        const r = cloudflareFacts(invoices, subs, [], C, "2026-11-01", "2026-12-31");
        assert.equal(total(r.facts), 56.8);
        const renewal = r.facts.filter((f) => f.path[0].id === "z-b" || f.path[0].id === "z-c");
        assert.equal(total(renewal), 35);
        const days = [...byDay(renewal).keys()].sort();
        assert.deepEqual([days[0], days.at(-1)], ["2026-11-19", "2026-12-19"]);
        assert.ok(biggestDay(renewal) < 0.05, `one day holds ${Math.round(biggestDay(renewal) * 100)}% of the renewal`);
        // The first charge pays from the purchase to the subscription's next renewal (Dec 19, 00:00 UTC).
        const first = r.facts.filter((f) => f.path[0].id === "z-a");
        assert.equal(total(first), 21.8);
        assert.deepEqual([[...byDay(first).keys()].sort()[0], [...byDay(first).keys()].sort().at(-1)], ["2026-11-21", "2026-12-18"]);
    });
});

describe("vercel: a FOCUS charge whose charge period is longer than a day", () => {
    // A FOCUS v1.3 row (billing/charges JSONL) for a recurring charge: its ChargePeriodStart and ChargePeriodEnd span the
    // billing period (Pacific midnights, 08:00 UTC), where a usage row spans one day.
    const seats: VercelCharge & { ChargePeriodEnd: string } = {
        BilledCost: 60,
        EffectiveCost: 60,
        BillingCurrency: "USD",
        BillingPeriodStart: "2026-11-02T08:00:00.000Z",
        ChargePeriodStart: "2026-11-02T08:00:00.000Z",
        ChargePeriodEnd: "2026-12-02T08:00:00.000Z",
        ChargeCategory: "Purchase",
        ServiceName: "Pro Seats",
        x_ServiceCategory: "Subscription Licenses",
        SkuId: "sku_pro_seats",
        ConsumedQuantity: 3,
        ConsumedUnit: "Seats",
        Tags: {},
    };
    const day: VercelCharge & { ChargePeriodEnd: string } = { ...seats, BilledCost: 2, EffectiveCost: 2, ChargePeriodStart: "2026-11-05T08:00:00.000Z", ChargePeriodEnd: "2026-11-06T08:00:00.000Z", ServiceName: "Fluid Active CPU", x_ServiceCategory: "Vercel Functions", SkuId: "sku_cpu", ConsumedQuantity: 4, ConsumedUnit: "Hours", Tags: { ProjectId: "prj_web", ProjectName: "website" } };

    it("is spread over the days of its charge period, not booked on its first", () => {
        const r = vercelFacts([seats, day], "vercel", "2026-11-01", "2026-12-31");
        assert.equal(total(r.facts), 62);
        const s = r.facts.filter((f) => f.path[2].id === "sku_pro_seats");
        assert.equal(total(s), 60);
        assert.equal(byDay(s).size, 30);
        assert.ok(biggestDay(s) < 0.05, `one day holds ${Math.round(biggestDay(s) * 100)}% of the charge`);
        assert.ok(Math.abs(s.reduce((t, f) => t + (f.quantity ?? 0), 0) - 3) < 1e-9);
        // A one-day row stays on its day.
        assert.deepEqual(r.facts.filter((f) => f.path[2].id === "sku_cpu").map((f) => [f.date, f.net]), [["2026-11-05", 2]]);
    });
});

describe("elevenlabs: the period's overage so far, read once a day", () => {
    // GET /v1/user/subscription, the fields the derive reads: the period-to-date overage (USD), credits used, and the
    // period's reset time. One snapshot a day; Dec 9 was not read.
    const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);
    const snap = (day: string, overage: string, credits: number, reset: string): RawRecord => ({
        kind: "elevenlabs.subscription",
        key: day,
        day,
        payload: { tier: "pro", character_count: credits, character_limit: 100_000, current_overage: { amount: overage, currency: "usd" }, next_character_count_reset_unix: unix(reset), character_refresh_period: "monthly_period", currency: "usd", status: "active" },
    });

    it("a rise over days not read is spread over them, not booked on the next day read", () => {
        const records = [snap("2026-12-08", "20.00", 118_000, "2026-12-11T00:00:00Z"), snap("2026-12-10", "25.00", 122_000, "2026-12-11T00:00:00Z")];
        const r = toElevenLabsFacts(records, "elevenlabs", { from: "2026-12-09", to: "2026-12-10" });
        assert.deepEqual(r.facts.map((f) => [f.date, f.net]).sort(), [["2026-12-09", 2.5], ["2026-12-10", 2.5]]);
    });

    it("a new period's first snapshot is spread over the period's days so far", () => {
        // The period began Dec 11 (reset Jan 11, a month on); the first snapshot of it is Dec 12's.
        const records = [snap("2026-12-10", "25.00", 122_000, "2026-12-11T00:00:00Z"), snap("2026-12-12", "3.00", 2_400, "2027-01-11T00:00:00Z")];
        const r = toElevenLabsFacts(records, "elevenlabs", { from: "2026-12-11", to: "2026-12-12" });
        assert.deepEqual(r.facts.map((f) => [f.date, f.net]).sort(), [["2026-12-11", 1.5], ["2026-12-12", 1.5]]);
    });
});

describe("cloudflare: a first charge read after its subscription renewed", () => {
    // GET /accounts/{id}/subscriptions as read in January: current_period_start has moved on to Jan 19 (renewals on
    // the 19th). The first (prorated) charge was Nov 21, five seconds before the subscription's created_date.
    const sub: CloudflareSubscription = { id: "s-b", zone: { id: "z-b", name: "b.test" }, rate_plan: { id: "pro", public_name: "Pro" }, frequency: "monthly", price: 25, created_date: "2026-11-21T17:25:01Z", current_period_start: "2027-01-19T00:00:00Z" };
    const first: CloudflareInvoice = { id: "in-first", occurred_at: "2026-11-21T17:24:56Z", amount: 21.8, currency: "usd" };

    it("is spread to the renewal it ran to (Dec 19), whatever the current period is", () => {
        const r = cloudflareFacts([first], [sub], [], { service: "cloudflare", match_seconds: 120 }, "2026-11-01", "2027-02-28");
        const days = [...byDay(r.facts).keys()].sort();
        assert.equal(days[0], "2026-11-21");
        assert.equal(days.at(-1), "2026-12-18");
        assert.equal(total(r.facts), 21.8);
    });
});

describe("datadog: month-to-date running totals under a cent a day", () => {
    // estimated_cost (cumulative) for a product that costs $0.004 a day.
    const row = (day: string, cost: number): CostRow => ({ type: "cost_by_org", attributes: { date: `${day}T00:00:00Z`, charges: [{ product_name: "synthetics_api", charge_type: "on_demand", cost }] } });

    it("books every cent of the month to date, with the remainder carried, not dropped", () => {
        const rows = Array.from({ length: 10 }, (_, i) => row(`2026-11-${String(i + 1).padStart(2, "0")}`, Math.round(0.004 * (i + 1) * 1e6) / 1e6));
        const r = dailyFacts(rows, "datadog", "2026-11-01", "2026-11-10");
        // Month to date on Nov 10: $0.04. Booked: $0.04, to the cent.
        assert.equal(total(r.facts), 0.04);
        // Through Nov 2 ($0.008 so far): $0.01.
        assert.equal(total(r.facts.filter((f) => f.date <= "2026-11-02")), 0.01);
    });
});
