import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, beforeEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import type { BrexTransaction } from "../src/connectors/brex/index.ts";
import type { UsageItem } from "../src/connectors/github/index.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import type { FetchLike } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * A fresh install reads all the history its connectors serve (collect.backfill_from: max, the default), on a real
 * Postgres through collectOnce. Synthetic GitHub billing ($10 a day from 2025-06-01) and Brex charges that span far
 * more than 90 days; every vendor request is recorded. No live vendor is called.
 */
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const NOW = new Date("2026-12-10T21:00:00Z");
const FIRST_DAY = "2025-06-01";
const LAST_DAY = "2026-12-09";

const configText = (collect: string) => `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
storage: { database_url_env: TEST_BACKFILL_DB }
${collect}
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN }, products: { actions: ci-runner } }
  cards:
    type: brex
    auth: { token_env: TEST_BREX_TOKEN }
    merchants:
      - { match: "^example hosting", service: hosting }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci }
  hosting: { name: Example Hosting, category: hosting, cost_type: card, primary_connector: cards }
`;

const tx = (id: string, day: string, cents: number): BrexTransaction => ({
  id,
  card_id: "card-infra",
  description: "EXAMPLE HOSTING INC.",
  amount: { amount: cents, currency: "USD" },
  posted_at_date: day,
  type: "PURCHASE",
  merchant: { raw_descriptor: "EXAMPLE HOSTING INC.", mcc: "7372" },
});
const TXS = [tx("t-2025-02", "2025-02-14", 1500), tx("t-2025-07", "2025-07-03", 2000), tx("t-2026-01", "2026-01-20", 2500), tx("t-2026-12", "2026-12-03", 3000)];
const CARDS = [{ id: "card-infra", card_name: "Infra", status: "ACTIVE", spend_controls: { spend_limit: { amount: 100000 }, spend_available: { amount: 50000 } } }];

/** GitHub billing: $10 a day of Actions on every day of the month in [FIRST_DAY, LAST_DAY]. */
function usage(year: number, month: number): UsageItem[] {
  const out: UsageItem[] = [];
  for (let d = 1; d <= 31; d++) {
    const day = `${year}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    if (day < FIRST_DAY || day > LAST_DAY || new Date(`${day}T00:00:00Z`).getUTCMonth() + 1 !== month) continue;
    out.push({ date: `${day}T00:00:00Z`, product: "actions", sku: "Actions Linux", quantity: 1000, unitType: "Minutes", pricePerUnit: 0.01, grossAmount: 10, discountAmount: 0, netAmount: 10, repositoryName: "web" });
  }
  return out;
}

/**
 * Vendors that answer from the fixtures and record every request; `failMonth` (YYYY-M) answers GitHub with HTTP 500;
 * `brexRunaway`: Brex card transactions page on without end (a next_cursor on every page).
 */
function vendors(calls: string[], o: { failMonth?: string; brexRunaway?: boolean } = {}): FetchLike {
  return async (url) => {
    calls.push(url);
    const u = new URL(url);
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (u.host === "api.brex.com" && u.pathname === "/v2/cards") return ok({ items: CARDS, next_cursor: null });
    if (u.host === "api.brex.com" && u.pathname === "/v2/users") return ok({ items: [], next_cursor: null });
    if (u.host === "api.brex.com" && u.pathname === "/v1/expenses") return ok({ items: [], next_cursor: null });
    if (u.host === "api.brex.com" && o.brexRunaway) {
      const n = Number(u.searchParams.get("cursor") ?? "0");
      return ok({ items: [tx(`t-run-${n}`, "2026-12-01", 100)], next_cursor: String(n + 1) });
    }
    if (u.host === "api.brex.com") {
      const start = (u.searchParams.get("posted_at_start") ?? "").slice(0, 10);
      return ok({ items: TXS.filter((t) => String(t.posted_at_date) >= start), next_cursor: null });
    }
    const month = `${u.searchParams.get("year")}-${u.searchParams.get("month")}`;
    if (month === o.failMonth) return { ok: false, status: 500, json: async () => ({ message: "server error" }) };
    return ok({ usageItems: usage(Number(u.searchParams.get("year")), Number(u.searchParams.get("month"))) });
  };
}

const env = { TEST_GH_TOKEN: "placeholder", TEST_BREX_TOKEN: "placeholder" };
const daysInclusive = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000) + 1;

describe("first run backfill: all available history (collect.backfill_from: max)", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  const calls: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const collect = (collectYaml: string, extra: { force?: boolean; failMonth?: string; brexRunaway?: boolean; now?: Date } = {}) =>
    collectOnce({ config: parseConfig(configText(collectYaml)), db, env, now: extra.now ?? NOW, fetchImpl: vendors(calls, { failMonth: extra.failMonth, brexRunaway: extra.brexRunaway }), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, force: extra.force });
  const span = async (connector: string) =>
    (await db.query<{ first: string | null; last: string | null; n: number; net: number }>(
      "select min(day)::text as first, max(day)::text as last, count(*)::int as n, coalesce(sum(net_amount), 0)::float8 as net from spend_fact where connector = $1 and net_amount <> 0",
      [connector],
    )).rows[0];
  const githubMonths = () => calls.filter((c) => new URL(c).host === "api.github.com").map((c) => `${new URL(c).searchParams.get("year")}-${new URL(c).searchParams.get("month")}`);

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  beforeEach(async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    calls.length = 0;
    logs.length = 0;
  });
  after(async () => db?.end());

  it("a fresh install with no collect settings imports the full span, not the last 90 days", async () => {
    const run = await collect("");
    assert.equal(run.good, true);
    const ci = await span("ci");
    console.log(`fresh install, no collect settings: ci facts ${ci.first}..${ci.last} (${ci.n} days, $${ci.net}); vendor data ${FIRST_DAY}..${LAST_DAY}`);
    assert.equal(ci.first, FIRST_DAY);
    assert.equal(ci.last, LAST_DAY);
    assert.equal(ci.n, daysInclusive(FIRST_DAY, LAST_DAY));
    assert.equal(ci.net, 10 * daysInclusive(FIRST_DAY, LAST_DAY));
    const cards = await span("cards");
    console.log(`fresh install, no collect settings: card facts ${cards.first}..${cards.last} (${cards.n} charges, $${cards.net})`);
    assert.equal(cards.first, "2025-02-14");
    assert.equal(cards.net, 90);
  });

  it("collect.backfill_from: max is the same as the default", async () => {
    await collect("collect: { backfill_from: max }");
    assert.equal((await span("ci")).first, FIRST_DAY);
    const planned = logs.filter((l) => l.event === "fetch_planned" && l.connector === "ci");
    assert.equal(planned.length, 1);
    assert.equal(planned[0].mode, "initial");
  });

  // GitHub reads whole months, so a first read from mid-month stores (and derives) that month from its 1st.
  it("explicit config still wins: backfill_days and a backfill_from date", async () => {
    await collect("collect: { backfill_days: 90 }");
    assert.equal((await span("ci")).first, "2026-09-01");
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await collect("collect: { backfill_from: 2026-01-15 }");
    assert.equal((await span("ci")).first, "2026-01-01");
  });

  it("later runs stay incremental: only the lookback is read again", async () => {
    await collect("");
    calls.length = 0;
    await collect("", { force: true, now: new Date("2026-12-10T22:00:00Z") });
    assert.deepEqual(githubMonths(), ["2026-12"]);
  });

  it("an interrupted first read resumes where it stopped, and re-running adds no rows", async () => {
    // GitHub fails on 2026-03: the first read stops there, after the earlier chunks were stored and derived.
    const first = await collect("", { failMonth: "2026-3" });
    assert.equal(first.good, false);
    const partial = await span("ci");
    assert.equal(partial.first, FIRST_DAY);
    assert.ok(partial.last! < "2026-03-01", `stored through ${partial.last}`);
    const firstMonths = githubMonths();
    assert.ok(firstMonths.includes("2025-6"));
    calls.length = 0;
    // The next run reads on from what is stored (high-water mark less the lookback), not from the start again.
    const second = await collect("", { now: new Date("2026-12-10T22:00:00Z") });
    assert.equal(second.good, true);
    assert.ok(!githubMonths().includes("2025-6"), `re-read ${githubMonths().join(",")}`);
    const whole = await span("ci");
    assert.deepEqual([whole.first, whole.last, whole.n, whole.net], [FIRST_DAY, LAST_DAY, daysInclusive(FIRST_DAY, LAST_DAY), 10 * daysInclusive(FIRST_DAY, LAST_DAY)]);
    // Idempotent: a forced re-run stores the same rows, no duplicates.
    const rows = (await db.query<{ n: number }>("select count(*)::int as n from spend_fact")).rows[0].n;
    await collect("", { force: true, now: new Date("2026-12-10T23:00:00Z") });
    assert.equal((await db.query<{ n: number }>("select count(*)::int as n from spend_fact")).rows[0].n, rows);
    assert.deepEqual(await span("ci"), whole);
  });

  it("an existing install (stored coverage, a high-water mark) does not re-backfill to max on upgrade", async () => {
    // Installed before max existed: the first read went back 90 days.
    await collect("collect: { backfill_days: 90 }");
    const before = await span("ci");
    assert.equal(before.first, "2026-09-01");
    logs.length = 0;
    calls.length = 0;
    // Upgraded: no collect settings now means max, but the source has a high-water mark, so the read is incremental.
    await collect("", { force: true, now: new Date("2026-12-10T22:00:00Z") });
    const planned = logs.find((l) => l.event === "fetch_planned" && l.connector === "ci") as { mode: string; hwm: string; ranges: { from: string; to: string }[] };
    console.log(`upgrade: ci planned ${planned.mode} from ${planned.ranges[0]?.from} (high-water mark ${planned.hwm})`);
    assert.equal(planned.mode, "incremental");
    assert.equal(planned.hwm, "2026-12-10");
    // GitHub's lookback is 2 days: the read starts 2 days before the high-water mark, nowhere near max.
    assert.deepEqual(planned.ranges, [{ from: "2026-12-08", to: "2026-12-10" }]);
    assert.deepEqual(githubMonths(), ["2026-12"]);
    assert.equal((await span("ci")).first, before.first);
  });

  it("a capped connector's first read starts exactly at its 730-day cap", async () => {
    await collect("");
    const planned = logs.find((l) => l.event === "fetch_planned" && l.connector === "ci") as { ranges: { from: string }[] };
    // 2026-12-10 less 730 days.
    assert.equal(planned.ranges[0].from, "2024-12-10");
  });

  // Intended behaviour: a read that passes its page cap stores nothing of the chunk being read (page_cap_hit, the source
  // fails); chunks of the same read finished before it stay stored and derived (see the interrupted-read test).
  it("after page_cap_hit nothing partial of that read is stored", async () => {
    const run = await collect("collect: { backfill_days: 30 }", { brexRunaway: true });
    const cards = run.sources.find((x) => x.connector === "cards");
    assert.equal(cards?.state, "failed");
    assert.ok(logs.some((l) => l.event === "page_cap_hit" && l.source === "brex"));
    const raw = (await db.query<{ n: number }>("select count(*)::int as n from raw_record where connector = 'cards'")).rows[0].n;
    const facts = (await db.query<{ n: number }>("select count(*)::int as n from spend_fact where connector = 'cards'")).rows[0].n;
    console.log(`page cap: cards ${cards?.state}, raw records stored ${raw}, facts ${facts}`);
    assert.equal(raw, 0);
    assert.equal(facts, 0);
    // The other source's read is not affected.
    assert.equal(run.sources.find((x) => x.connector === "ci")?.state, "ok");
  });
});
