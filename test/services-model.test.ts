import assert from "node:assert/strict";
import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import type { BrexTransaction } from "../src/connectors/brex/index.ts";
import type { UsageItem } from "../src/connectors/github/index.ts";
import { connect, loadContributors, loadFacts, loadServices, loadUnclassifiedMerchants, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { buildSeries } from "../src/spend/series.ts";
import { collectOnce } from "../src/spend/run.ts";
import type { FetchLike } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The services model on a real Postgres: a service is the top-level unit, never a card. Brex charges are
 * classified by merchant into services; non-operational spend is excluded; unknown merchants are held for
 * review (never a service); a vendor with its own usage connector counts that connector only (the Brex
 * charge is its payment). Synthetic data only.
 */
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const CONFIG = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-12-01 }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN }, products: { actions: ci-runner } }
  cards:
    type: brex
    auth: { token_env: TEST_BREX_TOKEN }
    merchants:
      - { match: "^example git", service: ci-runner }
      - { match: "^example hosting", service: hosting, items: [{ match: "pro plan", name: Pro plan }] }
    exclude:
      - { reason: coworking, match: "cowork" }
      - { reason: personal card, card: "^Founder personal$" }
      - { reason: meals, mcc: ["5812-5814"] }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci }
  hosting: { name: Example Hosting, category: hosting, cost_type: card, primary_connector: cards }
`);
const env = { TEST_GH_TOKEN: "placeholder", TEST_BREX_TOKEN: "placeholder", DATABASE_URL: "unused" };

const tx = (id: string, day: string, cents: number, descriptor: string, card: string, mcc = "7372"): BrexTransaction => ({
  id,
  card_id: card,
  description: descriptor,
  amount: { amount: cents, currency: "USD" },
  posted_at_date: day,
  type: "PURCHASE",
  merchant: { raw_descriptor: descriptor, mcc },
});

const CARDS = [
  { id: "card-infra", card_name: "Infra", status: "ACTIVE", spend_controls: { spend_limit: { amount: 100000 }, spend_available: { amount: 50000 } } },
  { id: "card-founder", card_name: "Founder personal", status: "ACTIVE", spend_controls: null },
];
const TXS: BrexTransaction[] = [
  tx("t1", "2026-12-02", 2000, "EXAMPLE HOSTING INC. PRO PLAN", "card-infra"),
  tx("t2", "2026-12-02", 40000, "EXAMPLE GIT, INC.", "card-infra"),
  tx("t3", "2026-12-03", 90000, "XX*COWORK 100MAIN", "card-infra", "6513"),
  tx("t4", "2026-12-03", 5000, "SOME SHOP", "card-founder", "5999"),
  tx("t5", "2026-12-04", 3000, "ACME WIDGETS SAAS", "card-infra"),
  tx("t6", "2026-12-04", 4200, "TST* SOME CAFE", "card-infra", "5812"),
  tx("t7", "2026-12-05", 1500, "ACME WIDGETS SAAS", "card-infra"),
];
/** GitHub billing: $10 a day of Actions for the same vendor the Brex charge pays. */
const USAGE: UsageItem[] = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"].map((d) => ({
  date: `${d}T00:00:00Z`,
  product: "actions",
  sku: "Actions Linux",
  quantity: 1000,
  unitType: "Minutes",
  pricePerUnit: 0.01,
  grossAmount: 10,
  discountAmount: 0,
  netAmount: 10,
  repositoryName: "web",
}));

function fakeVendors(): FetchLike {
  return async (url) => {
    const u = new URL(url);
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (u.host === "api.brex.com" && u.pathname === "/v2/cards") return ok({ items: CARDS, next_cursor: null });
    if (u.host === "api.brex.com") return ok({ items: TXS, next_cursor: null });
    return ok({ usageItems: Number(u.searchParams.get("month")) === 12 ? USAGE : [] });
  };
}

describe("services model on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  const logs: Record<string, unknown>[] = [];
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    const now = new Date("2026-12-05T20:00:00Z");
    const s = await collectOnce({ config: CONFIG, db, env, now, fetchImpl: fakeVendors(), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null });
    assert.deepEqual(s.sources.map((x) => [x.connector, x.state]), [["ci", "ok"], ["cards", "ok"]]);
  });
  after(async () => db?.end());

  const topLevel = async () => {
    const [services, contributors, facts] = await Promise.all([loadServices(db), loadContributors(db), loadFacts(db, "2026-12-01")]);
    const set = buildSeries(CONFIG, services, contributors, facts, "2026-12-05");
    const totals = new Map<string, number>();
    for (const s of services) {
      const x = set.all.get(`service:${s.id}`);
      if (x) totals.set(s.id, Math.round(x.series.net.reduce((a, b) => a + b, 0) * 100) / 100);
    }
    return { totals, company: set.all.get("company")!.series.net.reduce((a, b) => a + b, 0), contributors };
  };

  it("S1: top-level rows are services only, never a card or a holding bucket", async () => {
    const { totals, contributors } = await topLevel();
    assert.deepEqual([...totals.keys()].sort(), ["ci-runner", "hosting"]);
    assert.equal(contributors.filter((c) => c.kind === "card").length, 0, "no card contributors");
  });

  it("S2: a Vercel-like charge lands on its service with the plan as the line item", async () => {
    const { totals, contributors } = await topLevel();
    assert.equal(totals.get("hosting"), 20);
    const items = contributors.filter((c) => c.service === "hosting");
    assert.deepEqual(items.map((c) => [c.kind, c.name, c.parent]), [["sku", "Pro plan", null]]);
  });

  it("S3: a GitHub charge on the card is the payment of GitHub billing, not more spend", async () => {
    const { totals, company } = await topLevel();
    assert.equal(totals.get("ci-runner"), 50, "GitHub billing only (5 days x $10), not + the $400 card charge");
    assert.ok(Math.abs(company - 70) < 0.001, `company ${company}`);
    // The payment is kept for reconciliation.
    const paid = (await db.query<{ s: number }>("select sum(net_amount)::float as s from spend_fact where service_id = 'ci-runner' and connector = 'cards'")).rows[0].s;
    assert.equal(paid, 400);
  });

  it("S4: coworking, the founder's card and meals are excluded, each with its reason", async () => {
    const r = (await db.query<{ reason: string; n: number }>("select reason, count(*)::int as n from held_charge where disposition = 'excluded' group by reason order by reason")).rows;
    assert.deepEqual(r.map((x) => [x.reason, x.n]), [["coworking", 1], ["meals", 1], ["personal card", 1]]);
    const facts = (await db.query("select 1 from spend_fact where net_amount in (900, 50, 42)")).rows;
    assert.equal(facts.length, 0);
  });

  it("S5: an unmapped merchant is held for review, not a top-level service", async () => {
    const list = await loadUnclassifiedMerchants(db, "2026-12-01");
    assert.deepEqual(list.map((m) => [m.merchant, m.charges, m.net]), [["ACME WIDGETS SAAS", 2, 45]]);
    const svc = (await loadServices(db)).map((s) => s.id);
    assert.ok(!svc.some((id) => /unmapped|unclassified/.test(id)), svc.join(","));
  });

  it("S6: card limits still come from Brex (payment health works regardless of classification)", async () => {
    const cards = (await db.query<{ external_id: string }>("select external_id from card order by external_id")).rows.map((r) => r.external_id);
    assert.deepEqual(cards, ["card-founder", "card-infra"]);
  });

  it("S7: the run logs counts per service, excluded by reason, unclassified merchants and payments reconciled", () => {
    const c = logs.find((l) => l.event === "brex_classified");
    assert.ok(c, "brex_classified logged");
    assert.deepEqual(c.services, { "ci-runner": 1, hosting: 1 });
    assert.deepEqual(c.excluded, { coworking: 1, meals: 1, "personal card": 1 });
    assert.deepEqual(c.unclassified, { "ACME WIDGETS SAAS": 2 });
    const p = logs.find((l) => l.event === "spend_source" && l.connector === "cards");
    assert.ok(p, "spend_source logged");
    assert.deepEqual(p.counted, { hosting: 1 });
    assert.deepEqual(p.payment_only, { "ci-runner": 1 });
  });

  it("S8: re-running the same read changes nothing (idempotent)", async () => {
    const before = (await db.query<{ n: number; s: number }>("select count(*)::int as n, coalesce(sum(amount), 0)::float as s from held_charge")).rows[0];
    await collectOnce({ config: CONFIG, db, env, now: new Date("2026-12-05T22:00:00Z"), fetchImpl: fakeVendors(), log: () => {}, outputs: new LogOutputs(() => {}), notion: null, force: true });
    const after = (await db.query<{ n: number; s: number }>("select count(*)::int as n, coalesce(sum(amount), 0)::float as s from held_charge")).rows[0];
    assert.deepEqual(after, before);
    const { totals } = await topLevel();
    assert.equal(totals.get("hosting"), 20);
  });
});

describe("old card-rooted Brex facts are re-classified on upgrade", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  after(async () => db?.end());

  it("S9: the migration drops card > merchant rows and their run history, and the next collect re-reads them as services", async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    // The schema before this change, with facts in the old shape (card > merchant, under a catch-all service).
    const first = await mkdtemp(join(tmpdir(), "highwater-v1-"));
    await copyFile(join(MIGRATIONS, "001_init.sql"), join(first, "001_init.sql"));
    await migrate(db, first);
    await db.query("insert into category (id, name, grp, builtin) values ('uncategorized', 'Not yet classified', 'other', true), ('ci', 'CI', 'infrastructure', true)");
    await db.query("insert into service (id, name, primary_connector) values ('unmapped-card-spend', 'unmapped-card-spend', 'cards'), ('ci-runner', 'CI runner', 'ci')");
    const card = (await db.query<{ id: number }>("insert into contributor (service_id, kind, vendor_id, name, path_key) values ('unmapped-card-spend', 'card', 'card-infra', 'Infra', 'card-infra') returning id")).rows[0].id;
    const leaf = (await db.query<{ id: number }>("insert into contributor (service_id, parent_id, kind, vendor_id, name, path_key) values ('unmapped-card-spend', $1, 'other', 'EXAMPLE HOSTING INC. PRO PLAN', 'EXAMPLE HOSTING INC. PRO PLAN', 'card-infra > EXAMPLE HOSTING INC. PRO PLAN') returning id", [card])).rows[0].id;
    await db.query("insert into spend_fact (contributor_id, service_id, connector, day, kind, basis, list_amount, net_amount) values ($1, 'unmapped-card-spend', 'cards', '2026-12-02', 'usage', 'charge', 20, 20)", [leaf]);
    const repo = (await db.query<{ id: number }>("insert into contributor (service_id, kind, vendor_id, name, path_key) values ('ci-runner', 'repo', 'web', 'web', 'web') returning id")).rows[0].id;
    await db.query("insert into spend_fact (contributor_id, service_id, connector, day, kind, basis, list_amount, net_amount) values ($1, 'ci-runner', 'ci', '2026-12-02', 'usage', 'usage', 10, 10)", [repo]);
    await db.query("insert into collector_run (connector, started_at, finished_at, ok) values ('cards', '2026-12-05T19:00:00Z', '2026-12-05T19:00:01Z', true), ('ci', '2026-12-05T19:00:00Z', '2026-12-05T19:00:01Z', true)");

    await migrate(db, MIGRATIONS);
    assert.equal((await db.query("select 1 from contributor where kind = 'card'")).rows.length, 0);
    assert.equal((await db.query("select 1 from service where id = 'unmapped-card-spend'")).rows.length, 0);
    assert.equal((await db.query("select 1 from collector_run where connector = 'cards'")).rows.length, 0);
    // Other connectors are untouched.
    assert.equal((await db.query("select 1 from spend_fact where connector = 'ci'")).rows.length, 1);
    assert.equal((await db.query("select 1 from collector_run where connector = 'ci'")).rows.length, 1);

    // The next run backfills Brex (no good read on record) into the new model.
    const logs: Record<string, unknown>[] = [];
    await collectOnce({ config: CONFIG, db, env, now: new Date("2026-12-05T20:00:00Z"), fetchImpl: fakeVendors(), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, only: ["cards"] });
    const read = logs.find((l) => l.event === "source_read" && l.connector === "cards");
    assert.equal(read?.from, "2026-12-01");
    const hosting = (await db.query<{ s: number }>("select sum(net_amount)::float as s from spend_fact where service_id = 'hosting'")).rows[0].s;
    assert.equal(hosting, 20);
  });
});
