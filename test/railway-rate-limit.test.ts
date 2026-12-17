import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import * as R from "../src/connectors/railway/index.ts";
import type { CollectContext, FetchOutput } from "../src/connectors/types.ts";
import type { FetchLike } from "../src/types.ts";

/**
 * Railway allows 480 usage queries per 60 seconds per workspace, and answers the next one with an HTTP 200 GraphQL
 * error ("Too many usage queries were requested. Please retry in 60 seconds. ..."). A first read must stay under that
 * limit, back off and retry when it is hit, and never fail the whole connector for it: what it could not read is a gap
 * the next run reads again. The fake server keeps a clock of its own that moves only when the connector waits
 * (railwayTiming), so a test never sleeps. Invented ids only.
 */

type Json = Record<string, unknown>;
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const LIMITED = "Too many usage queries were requested. Please retry in 60 seconds. Limit: 480 usage queries per 60 seconds per workspace.";
const PROJECTS = Array.from({ length: 60 }, (_, i) => `p-${String(i).padStart(2, "0")}`);
const WS = "019072d5-0000-0000-0000-000000000001";

/** A virtual clock: `sleep` moves it, nothing else does. */
function virtualClock() {
    const c = { t: 1_000_000, slept: 0 };
    return { c, timing: { now: () => c.t, sleep: async (ms: number) => { c.t += ms; c.slept += ms; } } };
}

/**
 * A fake Railway that enforces `limit` usage queries per 60 s on `now()`, answering the rate-limit error past it.
 * `stuck`: past `limit` queries in total it refuses every usage query, whatever the clock says.
 */
function fakeRailway(now: () => number, o: { limit: number; stuck?: boolean }) {
    const stamps: number[] = [];
    const s = { usage: 0, refused: 0, peak: 0, open: 0, perProject: 0 };
    const fetchImpl: FetchLike = async (_url, init) => {
        const b = init?.body ? (JSON.parse(init.body) as Json) : null;
        const q = String(b?.query ?? "");
        const v = (b?.variables ?? {}) as Json;
        if (q.includes("projects(")) return ok({ data: { projects: { pageInfo: { hasNextPage: false }, edges: PROJECTS.map((id) => ({ node: { id, name: id, services: { edges: [{ node: { id: `s-${id}`, name: "api" } }] }, environments: { edges: [{ node: { id: "e-prod", name: "production" } }] } } })) } } });
        if (q.includes("workspace(")) return ok({ data: { workspace: { customer: { invoices: [], currentUsage: null, billingPeriod: null } } } });
        if (!q.includes("usage(")) return { ok: false, status: 404, json: async () => ({}) };
        const t = now();
        while (stamps.length && stamps[0] <= t - 60_000) stamps.shift();
        if ((o.stuck && s.usage >= o.limit) || stamps.length >= o.limit) {
            s.refused++;
            return ok({ errors: [{ message: LIMITED }], data: null });
        }
        stamps.push(t);
        s.usage++;
        s.peak = Math.max(s.peak, stamps.length);
        if (JSON.stringify(v.g) === '["PROJECT_ID","SERVICE_ID"]') {
            s.open++;
            return ok({ data: { usage: PROJECTS.map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p, serviceId: `s-${p}` } })) } });
        }
        if (JSON.stringify(v.g) === '["PROJECT_ID"]') return ok({ data: { usage: PROJECTS.map((p) => ({ measurement: "CPU_USAGE", value: 1440, tags: { projectId: p } })) } });
        s.perProject++;
        return ok({ data: { usage: [{ measurement: "CPU_USAGE", value: 1440, tags: { serviceId: `s-${v.p}`, environmentId: "e-prod" } }] } });
    };
    return { fetchImpl, s };
}

const OPTIONS = { service: "railway", workspace_id: WS, prices: {}, invoice_items: {}, daily_days: 7, backfill_months_per_run: 6, auth: { token_env: "RAILWAY_USAGE_TOKEN" } } as R.RailwayOptions;

/** A first read of two years, in the collector's 3-month chunks, sharing one read cache (as collectSources does). */
async function firstRun(fetchImpl: FetchLike): Promise<{ outs: FetchOutput[]; error: unknown }> {
    const readCache = new Map<string, unknown>();
    const chunks: [string, string][] = [];
    for (let y = 2025, m = 1; y < 2027 || (y === 2026 && m <= 12); ) {
        const from = `${y}-${String(m).padStart(2, "0")}-01`;
        m += 3;
        if (m > 12) { m -= 12; y++; }
        const end = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
        chunks.push([from, end > "2026-12-16" ? "2026-12-16" : end]);
        if (end >= "2026-12-16") break;
    }
    const outs: FetchOutput[] = [];
    try {
        for (const [from, to] of chunks) {
            const ctx: CollectContext<R.RailwayOptions> = { id: "rw", options: OPTIONS, secrets: { token_env: "t" }, window: { from, to, backfill: true }, now: new Date("2026-12-16T20:00:00Z"), fetchImpl, log: () => {}, readCache };
            outs.push(await R.railway.fetch!(ctx));
        }
        return { outs, error: null };
    } catch (e) {
        return { outs, error: e };
    }
}

const timing = (R as unknown as { railwayTiming?: { now: () => number; sleep: (ms: number) => Promise<void> } }).railwayTiming;
const saved = timing ? { ...timing } : null;
afterEach(() => {
    if (timing && saved) Object.assign(timing, saved);
});

/** Use the virtual clock when the connector has a timing hook; without one, the server's clock is real time. */
function clock() {
    const v = virtualClock();
    if (timing) Object.assign(timing, v.timing);
    return timing ? v : { c: v.c, timing: { now: () => Date.now(), sleep: v.timing.sleep } };
}

describe("railway usage queries under Railway's 480 per 60 s limit", () => {
    it("a first read stays under the limit and never fails the connector", async () => {
        const v = clock();
        const f = fakeRailway(v.timing.now, { limit: 480 });
        const r = await firstRun(f.fetchImpl);
        assert.equal(r.error, null, `the read failed: ${String(r.error)}`);
        assert.equal(f.s.refused, 0, "Railway refused queries");
        assert.ok(f.s.peak <= 400, `peak ${f.s.peak} queries in 60 s`);
    });

    it("reads each closed month per project with its environments, a few months a run", async () => {
        const v = clock();
        const f = fakeRailway(v.timing.now, { limit: 480 });
        const r = await firstRun(f.fetchImpl);
        assert.equal(r.error, null);
        // Six months (backfill_months_per_run) and the 7 settled recent days, per project; today is open: one query.
        assert.equal(f.s.perProject, (6 + 7) * PROJECTS.length);
        assert.equal(f.s.open, 1);
        const usage = r.outs.flatMap((o) => o.records).filter((x) => x.kind === "railway.usage");
        const month = usage.find((x) => x.key.startsWith("2025-01-01|2025-01-31|"));
        assert.ok(month, "January 2025 read");
        assert.equal(((month!.payload as { rows: R.RailwayUsage[] }).rows[0]).environment_id, "e-prod");
        // The months past the cap are a gap from the first one on, so the next run reads them.
        const gaps = r.outs.flatMap((o) => o.gaps ?? []);
        assert.equal(gaps[0]?.from, "2025-07-01");
        assert.match(gaps[0]?.what ?? "", /month/);
    });

    it("on the rate-limit error it waits the stated delay and retries at most twice, then stops the read cleanly with a gap", async () => {
        const v = clock();
        const f = fakeRailway(v.timing.now, { limit: 20, stuck: true });
        const r = await firstRun(f.fetchImpl);
        assert.equal(r.error, null, `the read failed: ${String(r.error)}`);
        const gaps = r.outs.flatMap((o) => o.gaps ?? []);
        assert.ok(gaps.length > 0);
        assert.match(gaps.map((g) => g.error).join(" "), /Too many usage queries were requested/);
        // Each refused query (up to the ones in flight at once) is retried twice, 60 s apart; then nothing more is asked.
        assert.ok(f.s.refused >= 3 && f.s.refused <= 3 * R.RAILWAY_USAGE_CONCURRENCY, `${f.s.refused} refused`);
        assert.equal(f.s.usage, 20);
        assert.ok(v.c.slept >= 120_000, `slept ${v.c.slept} ms`);
        // What was read before the limit is kept.
        assert.ok(r.outs.flatMap((o) => o.records).some((x) => x.kind === "railway.usage"));
    });
});

describe("railway steady state", () => {
    const at = async (from: string, to: string, now: string) => {
        const v = clock();
        void v;
        const f = fakeRailway(() => Date.parse(now), { limit: 480 });
        const ctx: CollectContext<R.RailwayOptions> = { id: "rw", options: OPTIONS, secrets: { token_env: "t" }, window: { from, to, backfill: false }, now: new Date(now), fetchImpl: f.fetchImpl, log: () => {}, readCache: new Map() };
        const out = await R.railway.fetch!(ctx);
        return { out, s: f.s };
    };

    it("a run reads the day that just settled once, per project, and today in one query", async () => {
        // The last run marked read up to Dec 15; at 08:00 UTC Dec 17, Dec 16 has settled and Dec 17 is open.
        const r = await at("2026-12-16", "2026-12-17", "2026-12-17T08:00:00Z");
        assert.equal(r.s.usage, 1 + PROJECTS.length + 1);
        assert.deepEqual(r.out.covered, { from: "2026-12-16", to: "2026-12-16" });
    });

    it("a later run the same day asks one query, and marks nothing read", async () => {
        const r = await at("2026-12-17", "2026-12-17", "2026-12-17T14:00:00Z");
        assert.equal(r.s.usage, 1);
        assert.equal(r.s.open, 1);
        assert.ok(r.out.covered && r.out.covered.to < r.out.covered.from, JSON.stringify(r.out.covered));
        const rows = r.out.records.filter((x) => x.kind === "railway.usage").flatMap((x) => (x.payload as { rows: R.RailwayUsage[] }).rows);
        assert.ok(rows.length > 0 && rows.every((x) => x.environments === "all"));
    });
});

describe("railway span plan", () => {
    it("starts a month span on the 1st, so a month read again replaces its record", () => {
        const p = R.railwaySpanPlan("2026-10-29", "2026-12-16", "2026-12-16", 7);
        assert.equal(p.from, "2026-10-01");
        assert.deepEqual(p.spans[0], { from: "2026-10-01", to: "2026-10-31", month: true });
        assert.deepEqual(p.spans.at(-1), { from: "2026-12-16", to: "2026-12-16", month: false });
        // A window inside the recent days is days only, from where it starts.
        assert.equal(R.railwaySpanPlan("2026-12-14", "2026-12-16", "2026-12-16", 7).from, "2026-12-14");
    });
});

describe("railway queries still running from an earlier read", () => {
    it("Railway's in-flight limit is waited out like the rate limit, not a failed read", async () => {
        const v = clock();
        const busy = "Too many usage queries are running at once. Please retry in 120 seconds. Limit: 16 concurrent usage queries per client.";
        const f = fakeRailway(v.timing.now, { limit: 480 });
        let refusals = 2;
        const fetchImpl: FetchLike = async (url, init) => {
            const q = String((init?.body ? (JSON.parse(init.body) as Json) : {}).query ?? "");
            if (q.includes("usage(") && refusals > 0) {
                refusals--;
                return ok({ errors: [{ message: busy }], data: null });
            }
            return f.fetchImpl(url, init);
        };
        const ctx: CollectContext<R.RailwayOptions> = { id: "rw", options: OPTIONS, secrets: { token_env: "t" }, window: { from: "2026-12-16", to: "2026-12-16", backfill: false }, now: new Date("2026-12-17T08:00:00Z"), fetchImpl, log: () => {}, readCache: new Map() };
        const out = await R.railway.fetch!(ctx);
        assert.equal(out.gaps, undefined);
        assert.ok(v.c.slept >= 240_000, `slept ${v.c.slept} ms`);
    });
});

describe("railway usage queries over more than a day run one at a time", () => {
    it("a month or billing period is read one project at a time, so Railway does not refuse it as too many at once", async () => {
        // Measured on Railway (Dec 17, read-only): per-project queries over a period of about a month are answered one at a
        // time, and refused ("running at once ... 16 concurrent") as soon as two run together, though the client sends
        // two, three or four, not sixteen. The fake answers the same way; queries for one day may overlap.
        const v = clock();
        const f = fakeRailway(v.timing.now, { limit: 480 });
        const busy = "Too many usage queries are running at once. Please retry in 120 seconds. Limit: 16 concurrent usage queries per client.";
        let open = 0;
        let peak = 0;
        let refused = 0;
        const fetchImpl: FetchLike = async (url, init) => {
            const v2 = ((init?.body ? (JSON.parse(init.body) as Json) : {}).variables ?? {}) as Json;
            const long = typeof v2.p === "string" && Date.parse(String(v2.e)) - Date.parse(String(v2.s)) > 86_400_000;
            if (!long) return f.fetchImpl(url, init);
            if (open > 0) {
                refused++;
                return ok({ errors: [{ message: busy }], data: null });
            }
            open++;
            peak = Math.max(peak, open);
            await new Promise((r) => setImmediate(r));
            open--;
            return f.fetchImpl(url, init);
        };
        const ctx: CollectContext<R.RailwayOptions> = { id: "rw", options: OPTIONS, secrets: { token_env: "t" }, window: { from: "2026-10-01", to: "2026-11-30", backfill: true }, now: new Date("2026-12-16T20:00:00Z"), fetchImpl, log: () => {}, readCache: new Map() };
        const out = await R.railway.fetch!(ctx);
        assert.equal(refused, 0, `refused ${refused}`);
        assert.equal(out.gaps, undefined, JSON.stringify(out.gaps?.slice(0, 2)));
        assert.equal(peak, 1);
        assert.equal(f.s.perProject, PROJECTS.length * 2);
    });
});
