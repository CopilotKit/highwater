import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { brex, BREX_KINDS, type BrexOptions } from "../src/connectors/brex/index.ts";
import { mercury, MERCURY_KINDS, type MercuryOptions } from "../src/connectors/mercury/index.ts";
import type { CollectWindow } from "../src/connectors/types.ts";
import { ApiError } from "../src/http.ts";
import type { FetchLike } from "../src/types.ts";

/**
 * A long backfill over Brex- and Mercury-style cursor paging: every page is read, each request is bounded by the
 * window, and a read that would pass its page cap fails loudly (page_cap_hit) instead of storing part of it.
 * Synthetic rows only; no live vendor is called.
 */
const NOW = new Date("2026-12-10T21:00:00Z");
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const day = (i: number) => new Date(Date.UTC(2025, 0, 1) + (i % 700) * 86_400_000).toISOString().slice(0, 10);

const BREX_OPTIONS: BrexOptions = { merchants: [], exclude: [], personal: { rules: [], allow: [] }, card_owners: {}, auth: { token_env: "BREX_TOKEN" } };
const MERCURY_OPTIONS: MercuryOptions = { merchants: [], exclude: [], personal: { rules: [], allow: [] }, card_owners: {}, auth: { token_env: "MERCURY_API_TOKEN", environment: "production" } };

/** A Brex whose card transactions run `pages` pages of 100 (cursor "p<n>"); every request is recorded. */
function fakeBrex(pages: number, calls: URL[]): FetchLike {
  return async (url) => {
    const u = new URL(url);
    calls.push(u);
    if (u.pathname !== "/v2/transactions/card/primary") return ok({ items: [], next_cursor: null });
    const n = Number((u.searchParams.get("cursor") ?? "p0").slice(1));
    const items = Array.from({ length: 100 }, (_, i) => ({ id: `tx-${n}-${i}`, card_id: "c", amount: { amount: 100, currency: "USD" }, posted_at_date: day(n * 100 + i), type: "PURCHASE" }));
    return ok({ items, next_cursor: n + 1 < pages ? `p${n + 1}` : null });
  };
}

/** A Mercury whose transactions run `pages` pages of 1000 (page.nextPage); every request is recorded. */
function fakeMercury(pages: number, calls: URL[]): FetchLike {
  return async (url) => {
    const u = new URL(url);
    calls.push(u);
    if (u.pathname === "/api/v1/cards") return ok({ cards: [] });
    if (u.pathname === "/api/v1/users") return ok({ users: [], page: {} });
    const after = u.searchParams.get("start_after");
    const n = after ? Number(after.split("-")[1]) + 1 : 0;
    const transactions = Array.from({ length: 1000 }, (_, i) => ({ id: `t${i}-${n}`, kind: "debitCardTransaction", amount: -1, status: "sent", postedAt: `${day(n * 1000 + i)}T12:00:00Z`, createdAt: `${day(n * 1000 + i)}T12:00:00Z` }));
    return ok({ transactions, page: { nextPage: n + 1 < pages ? `t999-${n}` : null } });
  };
}

const window = (from: string, to: string): CollectWindow => ({ from, to, backfill: true });

describe("long backfill paging: Brex and Mercury", () => {
  it("Brex: a 700-day backfill over 150 pages of transactions reads every page, and declines carry the window end", async () => {
    const calls: URL[] = [];
    const logs: Record<string, unknown>[] = [];
    const out = await brex.fetch!({ id: "cards", options: BREX_OPTIONS, secrets: { token_env: "t" }, window: window("2025-01-01", "2026-12-10"), now: NOW, fetchImpl: fakeBrex(150, calls), log: (m) => logs.push(m) });
    const txs = out.records.filter((r) => r.kind === BREX_KINDS.transaction).length;
    console.log(`brex: ${calls.filter((c) => c.pathname === "/v2/transactions/card/primary").length} transaction pages, ${txs} transactions stored, page_cap_hit: ${logs.some((l) => l.event === "page_cap_hit")}`);
    assert.equal(txs, 15_000);
    const declines = calls.filter((c) => c.pathname === "/v1/expenses");
    assert.ok(declines.length > 0 && declines.every((c) => c.searchParams.get("purchased_at_end") === "2026-12-10T23:59:59.999"));
  });

  it("Brex: the ranges of one read share one transactions read (no re-reading on to today per chunk)", async () => {
    const calls: URL[] = [];
    const readCache = new Map<string, unknown>();
    const ctx = (from: string, to: string) => ({ id: "cards", options: BREX_OPTIONS, secrets: { token_env: "t" }, window: window(from, to), now: NOW, fetchImpl: fakeBrex(150, calls), log: () => {}, readCache });
    const a = await brex.fetch!(ctx("2025-01-01", "2025-03-31"));
    const b = await brex.fetch!(ctx("2025-04-01", "2026-12-10"));
    assert.equal(calls.filter((c) => c.pathname === "/v2/transactions/card/primary").length, 150);
    const n = (o: typeof a) => o.records.filter((r) => r.kind === BREX_KINDS.transaction).length;
    assert.equal(n(a) + n(b), 15_000);
    assert.ok(a.records.filter((r) => r.kind === BREX_KINDS.transaction).every((r) => r.day! <= "2025-03-31"));
  });

  it("Mercury: a 700-day backfill over 120 pages of transactions reads every page, each bounded by postedEnd", async () => {
    const calls: URL[] = [];
    const logs: Record<string, unknown>[] = [];
    const out = await mercury.fetch!({ id: "m", options: MERCURY_OPTIONS, secrets: { token_env: "secret-token:x" }, window: window("2025-01-01", "2026-12-10"), now: NOW, fetchImpl: fakeMercury(120, calls), log: (m) => logs.push(m) });
    const txs = out.records.filter((r) => r.kind === MERCURY_KINDS.transaction).length;
    const pages = calls.filter((c) => c.pathname === "/api/v1/transactions");
    console.log(`mercury: ${pages.length} transaction pages, ${txs} transactions stored, page_cap_hit: ${logs.some((l) => l.event === "page_cap_hit")}`);
    assert.equal(txs, 120_000);
    assert.ok(pages.every((c) => c.searchParams.get("postedEnd") === "2026-12-10T23:59:59.999Z"));
  });

  it("a read past its page cap fails loudly with page_cap_hit, storing nothing", async () => {
    const logs: Record<string, unknown>[] = [];
    // A 3-day window: Mercury's cap is 100 pages; 101 pages is a runaway.
    await assert.rejects(
      mercury.fetch!({ id: "m", options: MERCURY_OPTIONS, secrets: { token_env: "secret-token:x" }, window: window("2026-12-08", "2026-12-10"), now: NOW, fetchImpl: fakeMercury(101, []), log: (m) => logs.push(m) }),
      (e: unknown) => e instanceof ApiError && /more than 100 pages/.test(e.message),
    );
    assert.deepEqual(logs.find((l) => l.event === "page_cap_hit"), { event: "page_cap_hit", source: "mercury", what: "/transactions", pages: 100, items: 100_000 });
  });
});
