import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { railwayFacts, type RailwayInvoice, type RailwayOptions } from "../src/connectors/railway/index.ts";
import type { FactInput } from "../src/connectors/types.ts";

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
