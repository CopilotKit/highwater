import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.ts";
import { parseConfig } from "../src/config/index.ts";
import type { BrexTransaction } from "../src/connectors/brex/index.ts";
import type { UsageItem } from "../src/connectors/github/index.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import type { FetchLike } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The raw store on a real Postgres, through collect and the `rederive` command: vendor reads are stored as read, a
 * later collect reads only the days that can still change, and facts are rebuilt from what is stored (rules included)
 * with no vendor call. Synthetic Brex and GitHub data; every vendor request is recorded.
 */
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const configText = (figmaRule: boolean) => `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
storage: { database_url_env: TEST_RAW_DB }
collect: { backfill_from: 2026-10-01 }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN }, products: { actions: ci-runner } }
  cards:
    type: brex
    auth: { token_env: TEST_BREX_TOKEN }
    merchants:
      - { match: "^example hosting", service: hosting }
${figmaRule ? '      - { match: "^figma", service: figma }\n' : ""}    exclude:
      - { reason: travel, mcc: ["3000-3350", "4511"] }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci }
  hosting: { name: Example Hosting, category: hosting, cost_type: card, primary_connector: cards }
  figma: { name: Figma, category: dev-tools, cost_type: card, primary_connector: cards }
`;
const CONFIG = parseConfig(configText(false));

const tx = (id: string, day: string, cents: number, descriptor: string, mcc = "7372"): BrexTransaction => ({
  id,
  card_id: "card-infra",
  description: descriptor,
  amount: { amount: cents, currency: "USD" },
  posted_at_date: day,
  type: "PURCHASE",
  merchant: { raw_descriptor: descriptor, mcc },
});

const CARDS = [{ id: "card-infra", card_name: "Infra", status: "ACTIVE", spend_controls: { spend_limit: { amount: 100000 }, spend_available: { amount: 50000 } } }];

/** GitHub billing: $10 a day of Actions from Oct 1 through `until`. */
function usage(year: number, month: number, until: string): UsageItem[] {
  const out: UsageItem[] = [];
  for (let d = 1; d <= 31; d++) {
    const day = `${year}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    if (day > until || Number.isNaN(Date.parse(day)) || new Date(day).getUTCMonth() + 1 !== month) continue;
    out.push({ date: `${day}T00:00:00Z`, product: "actions", sku: "Actions Linux", quantity: 1000, unitType: "Minutes", pricePerUnit: 0.01, grossAmount: 10, discountAmount: 0, netAmount: 10, repositoryName: "web" });
  }
  return out;
}

/** Vendors that answer from `state` and record every request: what Brex has posted, through which GitHub day. */
function vendors(state: { txs: BrexTransaction[]; until: string }, calls: string[]): FetchLike {
  return async (url) => {
    calls.push(url);
    const u = new URL(url);
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (u.host === "api.brex.com" && u.pathname === "/v2/cards") return ok({ items: CARDS, next_cursor: null });
    if (u.host === "api.brex.com" && u.pathname === "/v1/expenses") return ok({ items: [], next_cursor: null });
    if (u.host === "api.brex.com") {
      const start = (u.searchParams.get("posted_at_start") ?? "").slice(0, 10);
      return ok({ items: state.txs.filter((t) => String(t.posted_at_date) >= start), next_cursor: null });
    }
    return ok({ usageItems: usage(Number(u.searchParams.get("year")), Number(u.searchParams.get("month")), state.until) });
  };
}

const env = { TEST_GH_TOKEN: "placeholder", TEST_BREX_TOKEN: "placeholder" };

describe("raw store on Postgres: read once, rebuild from what is stored", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  let dir: string;
  const calls: string[] = [];
  const state = {
    txs: [
      tx("t-oct", "2026-10-05", 2000, "EXAMPLE HOSTING INC."),
      tx("t-nov", "2026-11-10", 2500, "EXAMPLE HOSTING INC."),
      tx("t-fig", "2026-11-12", 4500, "FIGMA MONTHLY"),
      tx("t-air", "2026-11-14", 61000, "UNITED AIRLINES", "3000"),
      tx("t-dec", "2026-12-03", 2000, "EXAMPLE HOSTING INC."),
    ],
    until: "2026-12-09",
  };
  const collect = (now: Date, extra: { force?: boolean; backfillFrom?: string; config?: typeof CONFIG } = {}) =>
    collectOnce({ config: extra.config ?? CONFIG, db, env, now, fetchImpl: vendors(state, calls), log: () => {}, outputs: new LogOutputs(() => {}), notion: null, ...extra });
  /** `highwater rederive` as run from the shell, with a config file. */
  const rederiveCli = async (figmaRule: boolean, args: string[] = []) => {
    const path = join(dir, `highwater-${figmaRule}.yaml`);
    await writeFile(path, configText(figmaRule));
    return main(["rederive", ...args], { HIGHWATER_CONFIG: path, TEST_RAW_DB: URL_! }, new Date("2026-12-10T21:00:00Z"));
  };
  const facts = async () =>
    (await db.query<{ row: string }>(
      `select concat_ws(' ', f.connector, f.service_id, f.day, f.kind, c.path_key, f.list_amount::float8, f.net_amount::float8) as row
       from spend_fact f join contributor c on c.id = f.contributor_id where f.list_amount <> 0 or f.net_amount <> 0 order by 1`,
    )).rows.map((r) => r.row);
  const held = async () => (await db.query<{ row: string }>("select concat_ws(' ', connector, external_id, day, amount::float8, disposition, reason) as row from held_charge order by 1")).rows.map((r) => r.row);
  const brexStarts = () => calls.filter((c) => c.includes("/v2/transactions/card/primary")).map((c) => new URL(c).searchParams.get("posted_at_start"));
  const githubMonths = () => calls.filter((c) => c.includes("api.github.com")).map((c) => `${new URL(c).searchParams.get("year")}-${new URL(c).searchParams.get("month")}`);

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    dir = await mkdtemp(join(tmpdir(), "hw-raw-"));
  });
  after(async () => db?.end());

  it("a second collect makes no vendor calls for closed periods, even run as the old hourly --force --backfill-from", async () => {
    const first = await collect(new Date("2026-12-09T21:00:00Z"));
    assert.equal(first.good, true);
    assert.deepEqual(brexStarts(), ["2026-10-01T00:00:00"]);
    assert.deepEqual(githubMonths(), ["2026-10", "2026-11", "2026-12"]);
    calls.length = 0;
    // An hour later, the command the collector ran hourly before the raw store.
    const second = await collect(new Date("2026-12-09T22:00:00Z"), { force: true, backfillFrom: "2026-10-01" });
    assert.equal(second.good, true);
    // Brex: the high-water mark (Dec 9) less its 10-day settlement lookback. GitHub: Dec only (2-day lookback).
    assert.deepEqual(brexStarts(), ["2026-11-29T00:00:00"]);
    assert.deepEqual(githubMonths(), ["2026-12"]);
  });

  it("the lookback reads charges that posted late (pending -> posted), and only inside the lookback", async () => {
    // Overnight: a pending charge from Dec 1 posts, a charge inside the window changes amount, and a stray Oct
    // charge shows up (closed history: not read until someone asks for that source and window).
    state.txs.push(tx("t-late", "2026-12-01", 3300, "EXAMPLE HOSTING INC."), tx("t-old", "2026-10-20", 999, "EXAMPLE HOSTING INC."));
    state.txs.find((t) => t.id === "t-dec")!.amount = { amount: 2100, currency: "USD" };
    state.until = "2026-12-10";
    calls.length = 0;
    await collect(new Date("2026-12-10T21:00:00Z"));
    assert.deepEqual(brexStarts(), ["2026-11-29T00:00:00"]);
    const rows = await facts();
    assert.ok(rows.includes("cards hosting 2026-12-01 usage EXAMPLE HOSTING INC. 33 33"), rows.join("\n"));
    assert.ok(rows.includes("cards hosting 2026-12-03 usage EXAMPLE HOSTING INC. 21 21"), rows.join("\n"));
    assert.ok(!rows.some((r) => r.startsWith("cards hosting 2026-10-20")), "a closed day is not re-read");
  });

  it("rederive reproduces every fact and held charge from the raw store alone", async () => {
    const before = { facts: await facts(), held: await held() };
    assert.ok(before.facts.length > 60, `facts: ${before.facts.length}`);
    // Lose every derived row: rederive has only the raw store to go on.
    await db.query("truncate spend_fact_revision, spend_fact, held_charge");
    calls.length = 0;
    assert.equal(await rederiveCli(false), 0);
    assert.deepEqual(calls, [], "rederive calls no vendor");
    assert.deepEqual(await facts(), before.facts);
    assert.deepEqual(await held(), before.held);
  });

  it("a rule change applied by rederive changes the classification without fetching", async () => {
    assert.ok((await held()).some((r) => r.startsWith("cards t-fig 2026-11-12 45 unclassified")));
    calls.length = 0;
    assert.equal(await rederiveCli(true, ["--source", "cards"]), 0);
    assert.deepEqual(calls, [], "rederive calls no vendor");
    assert.ok((await facts()).includes("cards figma 2026-11-12 usage FIGMA MONTHLY 45 45"));
    assert.ok(!(await held()).some((r) => r.includes("t-fig")), "the charge is a fact now, not held");
    // Excluded travel stays excluded; GitHub (not asked for) is untouched.
    assert.ok((await held()).some((r) => r.startsWith("cards t-air 2026-11-14 610 excluded travel")));
  });
});
