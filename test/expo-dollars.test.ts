import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expo, type ExpoOptions } from "../src/connectors/expo/index.ts";
import type { CollectContext, FactInput } from "../src/connectors/types.ts";
import type { FetchLike } from "../src/types.ts";
import { fixture } from "./helpers.ts";

/**
 * Expo build dollars are the build cost the API reports, split over the builds by their published fee; the per-build
 * fee sets the dollars only when the API reports no build cost. Invented ids and amounts only.
 */

type Json = Record<string, unknown>;
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const missing = { ok: false, status: 404, json: async () => ({}) };

function ctx<O>(options: O, fetchImpl: FetchLike, from: string, to: string, now: string): CollectContext<O> {
    return { id: "x", options, secrets: { token_env: "placeholder-token" }, window: { from, to, backfill: false }, now: new Date(now), fetchImpl, log: () => {} };
}

const usd = (facts: FactInput[], pick: (f: FactInput) => boolean) => Math.round(facts.filter(pick).reduce((t, f) => t + f.net, 0) * 100) / 100;

/** Expo: one paid period whose API build cost ($2, after the plan's $5 build credit) is the provider's figure. */
function expoPeriod(api: { overage: boolean; afterCredit: number | null }) {
    return {
        data: {
            account: {
                byName: {
                    billingPeriod: { start: "2026-12-02T22:28:56.000Z", end: "2027-01-02T22:28:56.000Z" },
                    billingPeriodUsage: { planCode: "production_plus", totalCostCents: 20_100, usageCostCents: 700, usageCostAfterCreditCents: api.afterCredit, recurringCostCents: 19_900 },
                    usageMetrics: { byBillingPeriod: { planMetrics: [{ service: "BUILDS", serviceMetric: "BUILDS", value: 700, limit: 500 }], overageMetrics: api.overage ? [{ service: "BUILDS", serviceMetric: "BUILDS", value: 1, totalCost: 200 }] : [] } },
                },
            },
        },
    };
}

function expoFake(api: { overage: boolean; afterCredit: number | null }): FetchLike {
    return async (url, init) => {
        const body = init?.body ? (JSON.parse(init.body) as Json) : null;
        const q = String(body?.query ?? "");
        const v = (body?.variables ?? {}) as Json;
        if (new URL(url).host !== "api.expo.dev") return missing;
        if (q.includes("appsPaginated")) return ok(fixture("expo-apps.json"));
        if (q.includes("builds(")) return ok(fixture("expo-builds.json"));
        if (q.includes("billingPeriod(")) return ok(String(v.d) >= "2026-12-02T22:28:56.000Z" ? expoPeriod(api) : { data: { account: { byName: { billingPeriod: { start: "2026-11-02T22:28:56.000Z", end: "2026-12-02T22:28:56.000Z" }, billingPeriodUsage: null, usageMetrics: { byBillingPeriod: null } } } } });
        return missing;
    };
}

const E: ExpoOptions = { service: "expo", account: "acme", build_prices: {}, charged_priorities: ["HIGH"], auth: { token_env: "EXPO_TOKEN" } };
const builds = (f: FactInput) => f.path[1]?.id === "builds";

describe("expo build dollars come from the Expo API", () => {
    it("books the build cost the API reports, whatever per-build fee is kept here", async () => {
        const base = await expo.collect!(ctx(E, expoFake({ overage: true, afterCredit: 200 }), "2026-12-01", "2026-12-12", "2026-12-12T20:00:00Z"));
        assert.equal(usd(base.facts, builds), 2);
        // A different fee kept here changes the split between builds, never the total the API reports.
        const dear = await expo.collect!(ctx({ ...E, build_prices: { "IOS:LARGE": 8 } }, expoFake({ overage: true, afterCredit: 200 }), "2026-12-01", "2026-12-12", "2026-12-12T20:00:00Z"));
        assert.equal(usd(dear.facts, builds), 2);
        // Build counts stay, one per build.
        assert.equal(dear.facts.filter(builds).reduce((t, f) => t + (f.quantity ?? 0), 0), 3);
    });

    it("falls back to the per-build fee only when the API reports no build cost", async () => {
        const out = await expo.collect!(ctx({ ...E, build_prices: { "IOS:LARGE": 8 } }, expoFake({ overage: false, afterCredit: null }), "2026-12-01", "2026-12-12", "2026-12-12T20:00:00Z"));
        // $1 + $2 + $8 of fees less the $5 credit.
        assert.equal(usd(out.facts, builds), 6);
    });

    it("books the API build cost in full when no build in the period has a charged priority", async () => {
        // Every build is outside charged_priorities: the $50 the API reports is split over them by fee, not dropped.
        const api = { overage: true, afterCredit: 5000 };
        const fake: FetchLike = async (url, init) => {
            const r = await expoFake(api)(url, init);
            const body = (await r.json()) as { data?: { account?: { byName?: { usageMetrics?: { byBillingPeriod?: { overageMetrics?: { totalCost: number }[] } } } } } };
            for (const m of body.data?.account?.byName?.usageMetrics?.byBillingPeriod?.overageMetrics ?? []) m.totalCost = 5000;
            return ok(body);
        };
        const out = await expo.collect!(ctx({ ...E, charged_priorities: ["LOW"] }, fake, "2026-12-01", "2026-12-12", "2026-12-12T20:00:00Z"));
        assert.equal(usd(out.facts, builds), 50);
        assert.equal(out.facts.filter(builds).reduce((t, f) => t + (f.quantity ?? 0), 0), 3);
    });
});
