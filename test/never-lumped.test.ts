import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { railwayFacts, type RailwayInvoice, type RailwayOptions } from "../src/connectors/railway/index.ts";
import { dailyFacts, monthlyFacts, type CostRow } from "../src/connectors/datadog/index.ts";
import { toPlanFacts, type DepotOptions } from "../src/connectors/depot/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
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
