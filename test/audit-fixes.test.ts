import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { connect, loadFacts, migrate, syncRegistry, upsertFacts, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { MONTH_PACE_REPLACED } from "../src/spend/alerts.ts";
import { excludedBy } from "../src/spend/exclusions.ts";
import { loadAlerts, saveAlert } from "../src/spend/alert-store.ts";
import { collectOnce } from "../src/spend/run.ts";
import { addDays } from "../src/time.ts";
import type { FetchLike } from "../src/types.ts";
import { Level } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The spend audit's findings, end to end on a real Postgres: month pace on monthly bills and first-of-month fees
 * (R3), card rules on unnamed cards (R6) and card declines as failed payments (R8). Runs when TEST_DATABASE_URL is set.
 */
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const CONFIG = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  cloud: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN }, products: { actions: cloud } }
  brex:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants:
      - { match: "^seatco", service: seats }
      - { match: "^anthropic", card: "5858$", service: plans }
      - { match: "^anthropic", service: api }
    exclude:
      - { reason: employee card, card: "^\\\\d{4}$" }
services:
  cloud: { name: Cloud, category: cloud, cost_type: metered, primary_connector: cloud }
  seats: { name: Seat plan, category: ai-tooling, cost_type: card, primary_connector: brex }
  plans: { name: Plans, category: ai-tooling, cost_type: card, primary_connector: brex }
  api: { name: API, category: ai-tooling, cost_type: card, primary_connector: brex }
alerts: { default_route: alerts }
outputs: { slack: { channels: { alerts: { webhook_env: TEST_SLACK } } } }
`);
const env = { TEST_GH_TOKEN: "placeholder", TEST_BREX: "placeholder", TEST_SLACK: "https://hooks.example.invalid/x" };

function fact(service: string, date: string, net: number): FactInput {
  return { service, date, kind: "usage", basis: "charge", path: [{ kind: "other", id: "plan", name: "plan" }], list: net, discount: 0, net, currency: "USD", quantity: null, unit: null };
}

type Json = Record<string, unknown>;
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

/** Brex with two cards (one unnamed, last four 5858), three charges and one declined card expense. `expenses` 403 = token without the scope. */
function fakeBrex(expenses: "ok" | 403, seen: string[]): FetchLike {
  return async (url) => {
    const u = new URL(url);
    seen.push(`${u.pathname}?${u.searchParams}`);
    if (u.pathname === "/v2/cards") return ok({ items: [{ id: "card_named", card_name: "Engineering", last_four: "1111", status: "ACTIVE" }, { id: "card_unnamed", card_name: "", last_four: "5858", status: "ACTIVE" }], next_cursor: null });
    if (u.pathname === "/v2/transactions/card/primary")
      return ok({
        items: [
          { id: "tx1", card_id: "card_named", description: "Anthropic", amount: { amount: 50000, currency: "USD" }, posted_at_date: "2026-12-10", type: "PURCHASE", merchant: { raw_descriptor: "ANTHROPIC", mcc: "5734" } },
          { id: "tx2", card_id: "card_unnamed", description: "Anthropic", amount: { amount: 9900, currency: "USD" }, posted_at_date: "2026-12-10", type: "PURCHASE", merchant: { raw_descriptor: "ANTHROPIC", mcc: "5734" } },
          { id: "tx3", card_id: "card_unnamed", description: "Corner cafe", amount: { amount: 1200, currency: "USD" }, posted_at_date: "2026-12-11", type: "PURCHASE", merchant: { raw_descriptor: "CORNER CAFE", mcc: "5814" } },
        ],
        next_cursor: null,
      });
    if (u.pathname === "/v1/expenses") {
      if (expenses === 403) return { ok: false, status: 403, json: async () => ({ code: "MISSING_SCOPE" }) };
      return ok({
        items: [
          { id: "exp_declined", updated_at: "2026-12-11T08:00:00Z", purchased_at: "2026-12-11T07:30:00Z", expense_type: "CARD", payment_status: "DECLINED", status: "SETTLED", merchant: { raw_descriptor: "SEATCO INC", mcc: "5734", country: "USA" }, billing_amount: { amount: 0, currency: "USD" }, purchased_amount: { amount: 312577, currency: "USD" } },
        ],
        next_cursor: null,
      });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

describe("spend audit fixes on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  beforeEach(async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await syncRegistry(db, CONFIG);
  });
  after(async () => db?.end());

  const evaluate = (now: Date, logs: Json[] = []) =>
    collectOnce({ config: CONFIG, db, env, now, fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, only: ["none"] });

  it("R3: a seat plan charged last month's amount and a metered service's Dec 1 fees are not 'month running over'; old open alerts close with a reason", async () => {
    // Seat plan: $600 on the 5th of each month. Metered: $300 a day, plus $1,500 of fixed fees on Dec 1.
    await upsertFacts(db, "brex", "card", [fact("seats", "2026-11-05", 600), fact("seats", "2026-12-05", 600)], 3, "2026-12-12");
    const cloud: FactInput[] = [];
    for (let d = "2026-10-01"; d <= "2026-12-12"; d = addDays(d, 1)) cloud.push(fact("cloud", d, d === "2026-12-01" ? 1800 : 300));
    await upsertFacts(db, "cloud", "metered", cloud, 2, "2026-12-12");
    // An alert the old month pace opened (no billing in its evidence), still open.
    await saveAlert(db, { id: null, alertKey: "month_pace|service:seats|2026-12-05", check: "month_pace", scopeKey: "service:seats", scopeLabel: "Seat plan", level: Level.CRITICAL, peakLevel: Level.CRITICAL, sentLevel: Level.OK, state: "open", openedOn: "2026-12-05", lastFlaggedOn: "2026-12-11", closedOn: null, closeReason: null, actionOn: null, actionBy: null, evidence: { baseline: 600 }, owner: null, notionPageId: null, lastSentDay: null });

    const logs: Json[] = [];
    await evaluate(new Date("2026-12-12T21:00:00Z"), logs);
    const alerts = await loadAlerts(db);
    const pace = alerts.filter((a) => a.check === "month_pace");
    assert.deepEqual(pace.filter((a) => a.state === "open").map((a) => a.alertKey), []);
    const old = pace.find((a) => a.alertKey === "month_pace|service:seats|2026-12-05")!;
    assert.equal(old.state, "closed");
    assert.equal(old.closeReason, MONTH_PACE_REPLACED);
    assert.ok(logs.some((l) => l.event === "alert_transition" && l.key === old.alertKey && l.to === "closed"), "the close is logged");
  });

  it("R6 + R8: unnamed cards match card rules by last four; declined card expenses become failed-payment alerts", async () => {
    const seen: string[] = [];
    const logs: Json[] = [];
    await collectOnce({ config: CONFIG, db, env, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: fakeBrex("ok", seen), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, only: ["brex"] });
    const facts = await loadFacts(db, "2026-12-01");
    const by = (svc: string) => facts.filter((f) => f.service === svc).reduce((a, f) => a + f.net, 0);
    assert.equal(by("plans"), 99);
    assert.equal(by("api"), 500);
    const held = (await db.query<{ reason: string | null; card: string | null }>("select reason, card from held_charge")).rows;
    assert.deepEqual(held, [{ reason: "employee card", card: "5858" }]);

    assert.ok(seen.some((s) => s.startsWith("/v1/expenses?") && s.includes("payment_status%5B%5D=DECLINED")), `declines read: ${seen.join(" ")}`);
    const failed = (await loadAlerts(db)).filter((a) => a.check === "payment_failed" && a.state === "open");
    assert.equal(failed.length, 1);
    assert.match(String(failed[0].evidence.text), /seats: declined \$3,125\.77/);
  });

  it("R8: a token without the expenses scope still reads charges, and says declines are not read", async () => {
    const logs: Json[] = [];
    const s = await collectOnce({ config: CONFIG, db, env, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: fakeBrex(403, []), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, only: ["brex"] });
    assert.equal(s.sources.find((x) => x.connector === "brex")?.state, "ok");
    assert.ok(logs.some((l) => l.event === "brex_declines_unreadable" && l.status === 403), "logged");
    assert.equal((await loadAlerts(db)).filter((a) => a.check === "payment_failed").length, 0);
  });
});

/**
 * A Brex decline as the Expenses API returns it with expand[]=payment: Brex bills nothing on a decline (billing and USD
 * equivalent are $0), purchased_amount is what the merchant tried to charge, payment names the card and the reason.
 */
function declineExpense(id: string, purchasedAt: string, cents: number, reason = "EXCEEDED_BUDGET_LIMIT", card = "card_named"): Json {
  const zero = { amount: 0, currency: "USD" };
  const tried = { amount: cents, currency: "USD" };
  return { id, updated_at: purchasedAt, purchased_at: purchasedAt, expense_type: "CARD", payment_status: "DECLINED", status: "CANCELED", merchant: { raw_descriptor: "WORKSUITE*RECUR", mcc: "5734", country: "USA" }, billing_amount: zero, usd_equivalent_amount: zero, original_amount: tried, purchased_amount: tried, payment: { id: `pay_${id}`, paymentInstrument: { type: "CARD", id: card }, status_reason: reason } };
}

/** Brex with one named card held by a known user, no settled charges, and these declined expenses. */
function fakeBrexDeclines(expenses: Json[]): FetchLike {
  return async (url) => {
    const u = new URL(url);
    if (u.pathname === "/v2/cards") return ok({ items: [{ id: "card_named", card_name: "Engineering", last_four: "1111", status: "ACTIVE", owner: { type: "USER", user_id: "cuuser_robin" } }], next_cursor: null });
    if (u.pathname === "/v2/users") return ok({ items: [{ id: "cuuser_robin", first_name: "Robin", last_name: "Example" }], next_cursor: null });
    if (u.pathname === "/v2/transactions/card/primary") return ok({ items: [], next_cursor: null });
    if (u.pathname === "/v1/expenses") return ok({ items: expenses, next_cursor: null });
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

describe("card declines: the attempted amount, the reason, and a level by amount and repeats", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  const NOW_ = new Date("2026-12-13T12:08:00Z"); // 4:08 AM PST
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  beforeEach(async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await syncRegistry(db, CONFIG);
  });
  after(async () => db?.end());

  const collect = (expenses: Json[], logs: Json[] = [], now = NOW_) =>
    collectOnce({ config: CONFIG, db, env, now, fetchImpl: fakeBrexDeclines(expenses), log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, only: ["brex"] });
  const declineAlerts = async () => (await loadAlerts(db)).filter((a) => a.check === "payment_failed" && a.state === "open");

  it("a decline Brex billed $0 for shows the $30.94 the merchant tried to charge and the reason in plain words, keeps the card in the evidence only, and is WARN", async () => {
    await collect([declineExpense("exp_ws", "2026-12-13T12:00:00Z", 3094)]);
    const [a, ...rest] = await declineAlerts();
    assert.equal(rest.length, 0);
    assert.equal(a.level, Level.WARN);
    const text = String(a.evidence.text);
    assert.match(text, /declined \$30\.94/);
    assert.doesNotMatch(text, /\$0\.00/);
    assert.match(text, /card budget limit reached/);
    // The card and holder are in the evidence (the dashboard shows them to admins), never in the text Slack and Notion get.
    for (const s of ["1111", "Engineering", "Robin Example"]) assert.ok(!text.includes(s), `no ${s}: ${text}`);
    assert.equal(a.evidence.amount, 30.94);
    assert.equal(a.evidence.reason, "card budget limit reached");
    assert.deepEqual([a.evidence.card, a.evidence.cardLast4, a.evidence.cardholder], ["Engineering", "1111", "Robin Example"]);
    // A decline is never spend.
    assert.equal((await loadFacts(db, "2026-12-01")).length, 0);
  });

  it("the same merchant and card declining for more than 7 days is CRITICAL, even under $100", async () => {
    await collect([declineExpense("exp_old", "2026-12-04T12:00:00Z", 3094), declineExpense("exp_new", "2026-12-13T12:00:00Z", 3094)]);
    const open = await declineAlerts();
    assert.deepEqual(open.map((a) => [a.scopeKey, a.level]), [["payment:brex:decline:exp_new", Level.CRITICAL]]);
    assert.match(String(open[0].evidence.text), /Declining since Dec 4/);
  });

  it("a decline of $100 or more is CRITICAL", async () => {
    await collect([declineExpense("exp_big", "2026-12-13T12:00:00Z", 14400)]);
    const [a] = await declineAlerts();
    assert.equal(a.level, Level.CRITICAL);
    assert.match(String(a.evidence.text), /declined \$144\.00/);
  });

  it("an open CRITICAL alert stored with $0 updates in place to WARN with $30.94, and posts nothing", async () => {
    // As the old code stored it: the billed $0, CRITICAL, posted yesterday.
    await db.query("insert into payment_event (connector, external_id, vendor, type, amount, currency, card, summary, seen_at) values ('brex', 'decline:exp_ws', 'WORKSUITE', 'declined', 0, 'USD', null, 'card declined at WORKSUITE*RECUR', '2026-12-12T12:00:00Z')");
    const key = "payment_failed|payment:brex:decline:exp_ws|2026-12-12";
    await saveAlert(db, { id: null, alertKey: key, check: "payment_failed", scopeKey: "payment:brex:decline:exp_ws", scopeLabel: "WORKSUITE payment", level: Level.CRITICAL, peakLevel: Level.CRITICAL, sentLevel: Level.CRITICAL, state: "open", openedOn: "2026-12-12", lastFlaggedOn: "2026-12-12", closedOn: null, closeReason: null, actionOn: null, actionBy: null, evidence: { text: "WORKSUITE: declined $0.00." }, owner: null, notionPageId: null, lastSentDay: "2026-12-12" });

    const logs: Json[] = [];
    await collect([declineExpense("exp_ws", "2026-12-12T12:00:00Z", 3094)], logs);
    const open = await declineAlerts();
    assert.deepEqual(open.map((a) => [a.alertKey, a.level]), [[key, Level.WARN]]);
    assert.match(String(open[0].evidence.text), /declined \$30\.94/);
    const t = logs.find((l) => l.event === "alert_transition" && l.key === key);
    assert.equal(t?.notice ?? null, null, `no notice: ${JSON.stringify(t)}`);
    assert.equal(logs.filter((l) => l.event === "message_not_sent").length, 0, "nothing would post");
  });

  /** One decline as Brex returns it, with its purchased and original amounts replaced (undefined: Brex left it out). */
  const tried = (id: string, money: Json | undefined) => {
    const e = declineExpense(id, "2026-12-13T12:00:00Z", 0);
    if (money === undefined) {
      delete e.purchased_amount;
      delete e.original_amount;
    } else {
      e.purchased_amount = money;
      e.original_amount = money;
    }
    return e;
  };

  it("a decline that tried $0.00 in USD is a card check: no alert, and the stored row says the amount was tried", async () => {
    await collect([tried("exp_check", { amount: 0, currency: "USD" })]);
    assert.deepEqual(await declineAlerts(), []);
    const r = await db.query("select amount, attempted from payment_event where external_id = 'decline:exp_check'");
    assert.deepEqual(r.rows.map((x) => [Number(x.amount), x.attempted]), [[0, true]]);
  });

  /** [amount, attempted] as stored for a decline. */
  const stored = async (externalId: string) => (await db.query("select amount, attempted from payment_event where external_id = $1", [externalId])).rows.map((x) => [x.amount == null ? null : Number(x.amount), x.attempted]);

  it("a decline tried in euros (no USD amount known) alerts, CRITICAL as an unknown amount, not a $0.00 card check", async () => {
    await collect([tried("exp_eur", { amount: 50000, currency: "EUR" })]);
    const [a, ...rest] = await declineAlerts();
    assert.equal(rest.length, 0);
    assert.equal(a?.scopeKey, "payment:brex:decline:exp_eur");
    assert.equal(a.level, Level.CRITICAL);
    assert.equal(a.evidence.amount, null);
    assert.deepEqual(await stored("decline:exp_eur"), [[null, false]]);
  });

  it("a decline with no purchased or original amount alerts, not as a $0.00 card check", async () => {
    await collect([tried("exp_none", undefined)]);
    const [a] = await declineAlerts();
    assert.equal(a?.scopeKey, "payment:brex:decline:exp_none");
    assert.equal(a.level, Level.CRITICAL);
    assert.equal(a.evidence.amount, null);
    assert.deepEqual(await stored("decline:exp_none"), [[null, false]]);
  });

  it("a decline that tried a fraction of a cent is an unknown amount, not a $0.00 card check: it alerts CRITICAL", async () => {
    await collect([tried("exp_frac", { amount: 0.4, currency: "USD" })]);
    const [a] = await declineAlerts();
    assert.equal(a?.scopeKey, "payment:brex:decline:exp_frac");
    assert.equal(a.level, Level.CRITICAL);
    assert.deepEqual(await stored("decline:exp_frac"), [[null, false]]);
  });

  it("a decline read again that differs only in `attempted` is rewritten, and the derive logs the payment events it wrote", async () => {
    const written = (logs: Json[]) => logs.filter((l) => l.event === "derived" && l.connector === "brex").reduce((t, l) => t + Number(l.payment_events_written), 0);
    const check = tried("exp_check", { amount: 0, currency: "USD" });
    const first: Json[] = [];
    await collect([check], first);
    assert.equal(written(first), 1);
    // As a release before `attempted` stored it: the same row, `attempted` null.
    await db.query("update payment_event set attempted = null where external_id = 'decline:exp_check'");
    // Brex is read hourly: the next two reads are an hour apart.
    const again: Json[] = [];
    await collect([check], again, new Date(NOW_.getTime() + 3_600_000));
    assert.equal(written(again), 1);
    assert.deepEqual(await stored("decline:exp_check"), [[0, true]]);
    const unchanged: Json[] = [];
    await collect([check], unchanged, new Date(NOW_.getTime() + 2 * 3_600_000));
    assert.equal(written(unchanged), 0);
  });

  it("a decline stored before this release and older than the Brex re-read is marked once from the raw store, with no extra Brex call", async () => {
    // Read on Nov 20 and again on Dec 12 (its raw record is stored), then left as a release before `attempted` left it:
    // null, derive version 1. The Dec 13 read starts 10 days before the Dec 12 one and derives from Dec 1, so it does
    // not read it again.
    const nov = { ...tried("exp_nov", { amount: 0, currency: "USD" }), purchased_at: "2026-11-20T12:00:00Z", updated_at: "2026-11-20T12:00:00Z" };
    await collect([nov], [], new Date("2026-11-20T12:08:00Z"));
    await collect([nov], [], new Date("2026-12-12T12:08:00Z"));
    await db.query("update payment_event set attempted = null where external_id = 'decline:exp_nov'");
    await db.query("delete from marker where name like 'derive-version#brex#%'");
    await db.query("insert into marker (name) values ('derive-version#brex#1')");
    const calls: string[] = [];
    const counted: FetchLike = async (url, init) => {
      calls.push(new URL(url).pathname);
      return fakeBrexDeclines([])(url, init);
    };
    const logs: Json[] = [];
    await collectOnce({ config: CONFIG, db, env, now: NOW_, fetchImpl: counted, log: (m) => logs.push(m), outputs: new LogOutputs(() => {}), notion: null, only: ["brex"] });
    assert.deepEqual(await stored("decline:exp_nov"), [[0, true]]);
    const rebuilt = logs.filter((l) => l.event === "derive_version_rebuilt" && l.connector === "brex");
    assert.equal(rebuilt.length, 1);
    assert.equal(rebuilt[0].state, "ok", "the rebuild ran, not skipped");
    assert.ok(Number(rebuilt[0].ranges) > 0);
    assert.equal(calls.filter((c) => c === "/v1/expenses").length, 1, "only the run's own read called Brex for expenses");
    // Once: the version is marked, so the next run does not rebuild again.
    const next: Json[] = [];
    await collectOnce({ config: CONFIG, db, env, now: new Date(NOW_.getTime() + 3_600_000), fetchImpl: counted, log: (m) => next.push(m), outputs: new LogOutputs(() => {}), notion: null, only: ["brex"] });
    assert.deepEqual(next.filter((l) => String(l.event).startsWith("derive_version")), []);
  });

  it("a Brex rebuild that fails is logged and does not stop the run; it is retried, then given up after three runs", async () => {
    // A stored decline from Nov 20 whose raw record no longer derives (a reason code that is not text): only the rebuild reads it.
    const nov = { ...tried("exp_nov", { amount: 0, currency: "USD" }), purchased_at: "2026-11-20T12:00:00Z", updated_at: "2026-11-20T12:00:00Z" };
    await collect([nov], [], new Date("2026-11-20T12:08:00Z"));
    // Read again on Dec 12, so the runs below (from Dec 13) read from Dec 2 and leave the Nov 20 record to the rebuild.
    await collect([nov], [], new Date("2026-12-12T12:08:00Z"));
    await db.query("update raw_record set payload = jsonb_set(payload, '{payment,status_reason}', '404') where connector = 'brex' and key = 'exp_nov'");
    await db.query("delete from marker where name like 'derive-version#brex#%'");
    const runs: Json[][] = [];
    for (let h = 0; h < 4; h++) {
      const logs: Json[] = [];
      // A real decline in the run's own read: its alert must still open while the rebuild fails.
      const summary = await collect([tried("exp_now", { amount: 4200, currency: "USD" })], logs, new Date(NOW_.getTime() + h * 3_600_000));
      assert.ok(summary.sources.some((x) => x.connector === "brex" && x.state === "ok"), "the run went on");
      runs.push(logs);
    }
    const events = runs.map((logs) => logs.filter((l) => String(l.event).startsWith("derive_version")).map((l) => [l.event, l.try ?? null]));
    assert.deepEqual(events, [
      [["derive_version_rebuild_failed", 1]],
      [["derive_version_rebuild_failed", 2]],
      [["derive_version_rebuild_failed", 3], ["derive_version_rebuild_abandoned", null]],
      [],
    ]);
    assert.deepEqual((await declineAlerts()).map((a) => a.scopeKey), ["payment:brex:decline:exp_now"]);
  });

  it("a decline stored before this release with the billed $0, never read again, alerts as an unknown amount (CRITICAL), not as $0.00", async () => {
    // As an earlier release stored it: the billed $0, no `attempted`. Brex no longer returns it, so nothing rewrites it.
    await db.query("insert into payment_event (connector, external_id, vendor, type, amount, currency, card, summary, seen_at) values ('brex', 'decline:exp_old', 'WORKSUITE', 'declined', 0, 'USD', null, 'card declined at WORKSUITE*RECUR', '2026-12-12T12:00:00Z')");
    await collect([]);
    const [a] = await declineAlerts();
    assert.equal(a?.scopeKey, "payment:brex:decline:exp_old");
    assert.equal(a.level, Level.CRITICAL);
    assert.doesNotMatch(String(a.evidence.text), /\$0\.00/);
    assert.equal(a.evidence.attempted, null);
  });
});

describe("excluded line items match account names only", () => {
  const path = (account: string, sku: string): Pick<FactInput, "path"> => ({ path: [{ kind: "account", id: "a1", name: account }, { kind: "sku", id: sku, name: sku }, { kind: "other", id: `MP:${sku}`, name: `MP:${sku}_Units` }] });
  it("an account named for the pattern is excluded", () => {
    assert.deepEqual(excludedBy(path("Northwind GRI 4", "Savings Plans for AWS Compute usage"), ["Northwind"]), { pattern: "Northwind", name: "Northwind GRI 4" });
  });
  it("an hq account whose product or usage type mentions the pattern is not excluded", () => {
    assert.equal(excludedBy(path("hq", "Northwind - Subscription"), ["Northwind"]), null);
  });
});
