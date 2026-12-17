import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { overDays, split } from "../src/connectors/allocate.ts";
import { langsmithFacts, type LangsmithBilledRow, type LangsmithOptions, type LangsmithUsageRow } from "../src/connectors/langsmith/index.ts";
import { railwayFacts, type RailwayInvoice, type RailwayOptions, type RailwayUsage } from "../src/connectors/railway/index.ts";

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
