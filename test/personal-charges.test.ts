/**
 * Personal-looking card charges: the personal rules and their allow-list (classify.ts), who holds each card (a
 * configured owner, else the Brex user), and the overview's last section, which lists the charges of the month shown,
 * by cardholder, and appears on no other page. The section is read over real HTTP behind the real login gate from a
 * real local Postgres seeded with SYNTHETIC charges through a read-only login.
 */
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brex, cardInfo, toBrexFacts, type BrexOptions } from "../src/connectors/brex/index.ts";
import { classifyCharge, PERSONAL_REASON, type ClassifyOptions } from "../src/connectors/spend-source/classify.ts";
import type { FetchLike } from "../src/types.ts";
import { parseConfig } from "../src/config/index.ts";
import { personalByHolder } from "../src/dashboard/v2/model.ts";
import { connect, migrate, upsertHeldCharges, type Db } from "../src/db.ts";
import { localToday } from "../src/local-day.ts";
import type { HeldChargeInput } from "../src/connectors/types.ts";
import { addDays, isoDay } from "../src/time.ts";
import { DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";
import { app, cookieHeader, cookiesOf, dashboard, fakeIssuer, get, login, SESSION, type Dashboard, type FakeIssuer } from "./web-helpers.ts";

const personal: ClassifyOptions["personal"] = {
  rules: [
    { label: "drugstore", mcc: ["5912"], match: "^cvs|walgreens" },
    { label: "groceries", mcc: ["5411"], match: "trader joe|whole foods" },
    { label: "barber or beauty", mcc: ["7230"], match: null },
  ],
  allow: [{ note: "groceries for offsites", match: null, card: "offsite", mcc: ["5411"] }],
};
const rules: ClassifyOptions = {
  merchants: [{ match: "^vercel", card: null, service: "vercel", items: [] }],
  exclude: [{ reason: "meals", match: null, card: null, mcc: ["5411", "5812"] }],
  personal,
};
const charge = (descriptor: string, mcc: string | null, cardName: string | null = "9999") => ({ descriptor, merchantName: "", mcc, cardName });

describe("personal-looking rules", () => {
  it("flags a drugstore by its code, a grocer by its name, and says why", () => {
    assert.deepEqual(classifyCharge(charge("CVS/PHARMACY #01234", "5912"), rules), { disposition: "excluded", reason: PERSONAL_REASON, detail: "drugstore (MCC 5912)" });
    assert.deepEqual(classifyCharge(charge("TRADER JOE S #123", null), rules), { disposition: "excluded", reason: PERSONAL_REASON, detail: "groceries (merchant)" });
    assert.deepEqual(classifyCharge(charge("CORNER BARBER", "7230"), rules), { disposition: "excluded", reason: PERSONAL_REASON, detail: "barber or beauty (MCC 7230)" });
  });

  it("an allow-list exception clears a business use: groceries on an offsite card are meals, not personal", () => {
    assert.deepEqual(classifyCharge(charge("TRADER JOE S #123", "5411", "Paris Offsite"), rules), { disposition: "excluded", reason: "meals" });
    // The same grocer on another card is still flagged.
    assert.equal((classifyCharge(charge("TRADER JOE S #123", "5411", "5858"), rules) as { reason: string }).reason, PERSONAL_REASON);
  });

  it("a merchant rule (a service) wins over the personal rules; without personal rules nothing is flagged", () => {
    assert.equal(classifyCharge(charge("VERCEL INC.", "5912"), rules).disposition, "service");
    assert.deepEqual(classifyCharge(charge("CVS/PHARMACY #01234", "5912"), { ...rules, personal: undefined }), { disposition: "unclassified" });
  });

  it("the config refuses an allow exception with no condition (it would clear every flagged charge)", () => {
    const yaml = DASH_YAML.replace("connectors:\n", "connectors:\n  cards2:\n    type: brex\n    auth: { token_env: T }\n    personal:\n      rules: [{ label: drugstore, mcc: ['5912'] }]\n      allow: [{ note: everything }]\n");
    assert.throws(() => parseConfig(yaml), /allow\[0\].*needs at least one of match, card, mcc/s);
  });
});

describe("cardholders", () => {
  const cards = [
    { id: "c1", last_four: "4242", card_name: "", owner: { type: "USER", user_id: "cuuser_a" } },
    { id: "c2", last_four: "5858", owner: { type: "USER", user_id: "cuuser_b" } },
    { id: "c3", last_four: "1111", card_name: "Design", owner: { type: "USER", user_id: "cuuser_a" } },
    { id: "c4", last_four: "4444", card_name: "Lunch", owner: { type: "USER", user_id: "cuuser_c" } },
  ];
  const users = [
    { id: "cuuser_a", first_name: "Ada", last_name: "Lovelace" },
    { id: "cuuser_c", first_name: "Grace", last_name: "Hopper" },
  ];

  it("names each card's holder: a configured last four, else a configured user, else the Brex user, else unknown", () => {
    const info = cardInfo(cards, users, { "4242": "Configured Person", cuuser_b: "Bea User" });
    assert.deepEqual(info.get("c1"), { name: "4242", last4: "4242", holder: "Configured Person" });
    assert.deepEqual(info.get("c2"), { name: "5858", last4: "5858", holder: "Bea User" });
    assert.deepEqual(info.get("c3"), { name: "Design", last4: "1111", holder: "Ada Lovelace" });
    assert.equal(cardInfo(cards, [], {}).get("c4")?.holder, null, "no users readable and no config: unknown");
  });

  it("held charges carry the card's last four, its holder and why it was flagged; unknown holders group by card", () => {
    const o: BrexOptions = { merchants: [], exclude: [], personal, auth: { token_env: "T" } };
    const info = cardInfo(cards, users, {});
    const { held } = toBrexFacts(
      [
        { id: "t1", card_id: "c1", amount: { amount: 419, currency: "USD" }, posted_at_date: "2026-12-02", type: "PURCHASE", merchant: { raw_descriptor: "CVS/PHARMACY #01234", mcc: "5912" } },
        { id: "t2", card_id: "c2", amount: { amount: 9612, currency: "USD" }, posted_at_date: "2026-11-20", type: "PURCHASE", merchant: { raw_descriptor: "TRADER JOE S #123", mcc: "5411" } },
      ],
      o,
      info,
    );
    assert.deepEqual(
      held.map((h) => [h.reason, h.detail, h.cardLast4, h.cardholder, h.card]),
      [
        [PERSONAL_REASON, "drugstore (MCC 5912)", "4242", "Ada Lovelace", "4242"],
        [PERSONAL_REASON, "groceries (MCC 5411)", "5858", null, "5858"],
      ],
    );
    const groups = personalByHolder(held.map((h) => ({ id: h.externalId, day: h.date, merchant: h.merchant, amount: h.amount, card: h.card, cardLast4: h.cardLast4 ?? null, cardholder: h.cardholder ?? null, detail: h.detail ?? null })));
    assert.deepEqual(groups.map((g) => [g.holder, g.known, g.total]), [["unknown (card ••5858)", false, 96.12], ["Ada Lovelace", true, 4.19]]);
  });

  it("collect reads Brex users for holders; a token without users.readonly falls back to card_owners and says so", async () => {
    const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    const run = async (usersStatus: number) => {
      const logs: Record<string, unknown>[] = [];
      const fetchImpl: FetchLike = async (url) => {
        const u = new URL(url);
        if (u.pathname === "/v2/cards") return respond(200, { items: cards, next_cursor: null });
        if (u.pathname === "/v2/users") return usersStatus === 200 ? respond(200, { items: users, next_cursor: null }) : respond(usersStatus, { message: "forbidden" });
        if (u.pathname === "/v2/transactions/card/primary")
          return respond(200, { items: [{ id: "t1", card_id: "c3", amount: { amount: 1450, currency: "USD" }, posted_at_date: "2026-12-02", type: "PURCHASE", merchant: { raw_descriptor: "CVS/PHARMACY", mcc: "5912" } }], next_cursor: null });
        if (u.pathname === "/v1/expenses") return respond(200, { items: [], next_cursor: null });
        return respond(404, {});
      };
      const out = await brex.collect!({ id: "cards", options: { merchants: [], exclude: [], personal, card_owners: { "4242": "Configured Person" }, auth: { token_env: "T" } }, secrets: { token_env: "t" }, window: { from: "2026-12-01", to: "2026-12-12", backfill: false }, now: new Date(), fetchImpl, log: (m) => logs.push(m) });
      return { out, logs };
    };
    const ok = await run(200);
    assert.equal(ok.out.held[0].cardholder, "Ada Lovelace");
    assert.ok(ok.logs.some((l) => l.event === "brex_users_read" && l.users === 2));
    // A count only: the log never names the cardholder.
    assert.equal(ok.logs.find((l) => l.event === "brex_classified")?.personal, 1);
    assert.ok(!JSON.stringify(ok.logs).includes("Ada Lovelace"), "a log line names the cardholder");
    const denied = await run(403);
    assert.equal(denied.out.held[0].cardholder, null, "no users scope: the Design card's holder is unknown");
    assert.ok(denied.logs.some((l) => l.event === "brex_users_unreadable" && l.status === 403));
    assert.ok(denied.logs.some((l) => l.event === "brex_cardholders" && l.known === 1), "only the configured 4242 is known");
  });
});

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const RO_ROLE = "highwater_personal_ro_test";
const RO_PASSWORD = "placeholder-ro-password";
const TZ = "America/Los_Angeles";
/** A fixed clock, mid-month: on the 1st the days shown read "Dec 1", not "Dec 1–12". */
const NOW = new Date("2026-12-12T20:00:00Z");
/** The synthetic set, with one charge reviewed as business. */
const REVIEWED_YAML = DASH_YAML.replace(`cards: { type: brex, merchants: [{ match: "example hosting", service: hosting }] }`, `cards: { type: brex, merchants: [{ match: "example hosting", service: hosting }], reviewed_charges: [{ id: p6, verdict: business, category: gifts and rewards, note: a reward }] }`);

describe("the overview's personal-looking charges", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let admin: Db;
  let cookie = "";
  const now = NOW;
  const today = isoDay(now);
  const m0 = `${localToday(now, TZ).slice(0, 7)}-01`;
  const m1 = `${addDays(m0, -1).slice(0, 7)}-01`;
  const held = (id: string, date: string, merchant: string, amount: number, last4: string, holder: string | null, detail: string, card: string = last4): HeldChargeInput => ({
    externalId: id,
    date,
    merchant,
    mcc: null,
    card,
    amount,
    currency: "USD",
    disposition: "excluded",
    reason: PERSONAL_REASON,
    detail,
    cardLast4: last4,
    cardholder: holder,
  });

  before(async () => {
    mock.timers.enable({ apis: ["Date"], now });
    refuseUnlessTestDatabase(URL_!);
    admin = connect(URL_!);
    await admin.query("drop schema if exists public cascade; create schema public");
    await migrate(admin, MIGRATIONS);
    await admin.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${RO_ROLE}') then create role ${RO_ROLE} login password '${RO_PASSWORD}'; end if; end $$`);
    await admin.query(`grant usage on schema public to ${RO_ROLE}; grant select on all tables in schema public to ${RO_ROLE}`);
    await seedDashboard(admin, parseConfig(DASH_YAML), today, now);
    await upsertHeldCharges(admin, "cards", [
      // This month: one known holder with two charges, one unknown card.
      held("p1", m0, "CVS/PHARMACY #01234", 4.19, "4242", "Ada Lovelace", "drugstore (MCC 5912)"),
      held("p2", m0, "CORNER BARBER", 72, "1111", "Ada Lovelace", "barber or beauty (MCC 7230)", "Design"),
      held("p3", m0, "TRADER JOE S #123", 96.12, "5858", null, "groceries (MCC 5411)"),
      // Last month: a different holder only.
      held("p4", addDays(m1, 4), "CIGAR SHOP", 318.20, "5555", "Grace Hopper", "tobacco (MCC 5993)"),
      // Not personal-looking: never listed.
      { ...held("p5", m0, "WEWORK", 900, "7777", "Ada Lovelace", ""), reason: "coworking and rent" },
      // Reviewed as business: counted under the section, never listed in it.
      { ...held("p6", m0, "CIGAR SHOP", 50, "4242", "Ada Lovelace", "reviewed: a reward"), reason: "gifts and rewards" },
    ]);
    const ro = new URL(URL_!);
    ro.username = RO_ROLE;
    ro.password = RO_PASSWORD;
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: ro.toString(), yaml: REVIEWED_YAML });
    const { res } = await login(a);
    cookie = cookieHeader({ [SESSION]: cookiesOf(res)[SESSION] });
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await admin?.end();
    mock.timers.reset();
  });

  const page = async (path: string) => {
    const res = await get(`${a.url}${path}`, cookie);
    return { status: res.status, body: await res.text() };
  };
  const section = (body: string) => {
    const i = body.indexOf('id="pc"');
    assert.ok(i > 0, "the section is on the page");
    return body.slice(i);
  };

  it("P1: the current month lists its charges by cardholder, biggest total first, with subtotals, card and reason", async () => {
    const o = await page("/");
    assert.equal(o.status, 200);
    const s = section(o.body);
    assert.match(s, /<h2>Personal-looking charges, [^<]* <span class="tag adm"><span aria-hidden="true">\[admin\]<\/span><span class="sr">admin only<\/span><\/span><\/h2>/);
    const unknown = s.indexOf("<b>unknown (card ••5858)</b>");
    const ada = s.indexOf("<b>Ada Lovelace</b>");
    assert.ok(unknown > 0 && ada > unknown, "unknown ($96.12) above Ada ($76.19)");
    assert.ok(s.includes('data-personal-total="76.19"') && s.includes('data-personal-total="96.12"'), "per-person subtotals");
    assert.ok(s.includes("••1111 Design"), "card: last four and name");
    assert.ok(s.includes("drugstore (MCC 5912)") && s.includes("CORNER BARBER"));
    assert.ok(!s.includes("CIGAR SHOP"), "last month's charge is not in this month");
    assert.ok(!s.includes("WEWORK"), "other exclusions are not personal-looking");
    assert.ok(!s.includes("CIGAR SHOP"), "a reviewed business charge is not listed");
    assert.match(s, /data-reviewed="1">1 charge in [A-Z][a-z]{2} 1–\d+ reviewed as business/);
    assert.ok(o.body.lastIndexOf('<div class="card"') <= o.body.indexOf('id="pc"') - '<div class="card" '.length, "it is the page's last card");
  });

  it("P2: ?month= shows that month's charges only", async () => {
    const s = section((await page(`/?month=${m1.slice(0, 7)}`)).body);
    assert.ok(s.includes("<b>Grace Hopper</b>") && s.includes("CIGAR SHOP"));
    assert.ok(!s.includes("CVS/PHARMACY"), "this month's charges are not in last month");
  });

  it("P3: a month with none says so; sorting by name keeps holders together", async () => {
    await admin.query("delete from held_charge where external_id = 'p4'");
    const empty = section((await page(`/?month=${m1.slice(0, 7)}`)).body);
    assert.match(empty, /No personal-looking charges in [A-Z][a-z]{2} 1–\d+\./);
    const byName = section((await page("/?pc_sort=name")).body);
    assert.ok(byName.indexOf("<b>Ada Lovelace</b>") < byName.indexOf("<b>unknown (card ••5858)</b>"), "A–Z");
  });

  it("P4: only on the overview", async () => {
    for (const path of ["/service?id=ci-runner", "/contributors?service=ci-runner", "/alerts"]) {
      const o = await page(path);
      assert.equal(o.status, 200, path);
      assert.ok(!o.body.includes("Personal-looking charges") && !o.body.includes('id="pc"'), `${path} has no personal section`);
    }
  });
});

describe("a delivery service is company lunches (allow by merchant, then meals)", () => {
  // As the deploy config has it: DoorDash orders are team meals, never personal-looking, even from a pharmacy.
  const o: ClassifyOptions = {
    merchants: [],
    exclude: [
      { reason: "meals", match: "doordash|^dd \\*", card: null, mcc: [] },
      { reason: "meals", match: null, card: null, mcc: ["5811-5814"] },
      { reason: "personal services", match: null, card: null, mcc: ["5912"] },
    ],
    personal: { rules: [{ label: "drugstore", mcc: ["5912"], match: "^cvs|walgreens" }], allow: [{ note: "DoorDash is company lunches", match: "doordash|^dd \\*", card: null, mcc: [] }] },
  };
  const card = "Alex Example's Employee Card";

  it("DD *DOORDASH CVS on an employee card is meals, not personal-looking; a plain CVS/PHARMACY still is", () => {
    for (const mcc of ["5912", "5812"]) {
      assert.deepEqual(classifyCharge({ descriptor: "DD *DOORDASH CVS", merchantName: "", mcc, cardName: card, amount: 9.87 }, o), { disposition: "excluded", reason: "meals" }, `MCC ${mcc}`);
    }
    assert.deepEqual(classifyCharge({ descriptor: "DOORDASH*SWEETGREEN", merchantName: "", mcc: "5814", cardName: card, amount: 30 }, o), { disposition: "excluded", reason: "meals" });
    assert.deepEqual(classifyCharge({ descriptor: "CVS/PHARMACY #03210", merchantName: "", mcc: "5912", cardName: card, amount: 4.19 }, o), { disposition: "excluded", reason: PERSONAL_REASON, detail: "drugstore (MCC 5912)" });
  });
});

describe("reviewed charges (one transaction's answer, by its card vendor id)", () => {
  const o: BrexOptions = {
    merchants: [],
    exclude: [],
    personal: { rules: [{ label: "tobacco", mcc: ["5993"], match: "cigar" }], allow: [] },
    reviewed_charges: [{ id: "tx_reviewed", verdict: "business", category: "gifts and rewards", note: "a milestone reward" }],
    auth: { token_env: "T" },
  };
  const cards = new Map([["c1", { name: "1234", last4: "1234", holder: "Alex Example" }]]);
  const cigar = (id: string, day: string) => ({ id, card_id: "c1", amount: { amount: 31820, currency: "USD" }, posted_at_date: day, type: "PURCHASE", merchant: { raw_descriptor: "CIGARS", mcc: "5993" } });

  it("the reviewed charge is business (gifts and rewards); another charge at the same merchant is still flagged", () => {
    const { held, counts } = toBrexFacts([cigar("tx_reviewed", "2026-11-14"), cigar("tx_next", "2026-12-20")], o, cards);
    assert.deepEqual(
      held.map((h) => [h.externalId, h.reason, h.detail]),
      [
        ["tx_reviewed", "gifts and rewards", "reviewed: a milestone reward"],
        ["tx_next", PERSONAL_REASON, "tobacco (MCC 5993)"],
      ],
    );
    assert.deepEqual(counts.reviewed, { business: 1 });
    // A count only: the log line (`brex_classified`) never names the cardholder.
    assert.equal(counts.personal, 1);
  });

  it("a personal verdict flags a charge no rule would; a business verdict needs a category", () => {
    const rules: ClassifyOptions = { merchants: [{ match: "^vercel", card: null, service: "vercel", items: [] }], exclude: [], reviewed: [{ id: "t9", verdict: "personal", category: null, note: "a personal plan" }] };
    assert.deepEqual(classifyCharge({ id: "t9", descriptor: "VERCEL INC.", merchantName: "", mcc: "7372", cardName: "1234" }, rules), { disposition: "excluded", reason: PERSONAL_REASON, detail: "reviewed: a personal plan" });
    assert.equal(classifyCharge({ id: "t10", descriptor: "VERCEL INC.", merchantName: "", mcc: "7372", cardName: "1234" }, rules).disposition, "service");
    const yaml = DASH_YAML.replace("connectors:\n", "connectors:\n  cards2:\n    type: brex\n    auth: { token_env: T }\n    reviewed_charges: [{ id: t1, verdict: business, note: no category }]\n");
    assert.throws(() => parseConfig(yaml), /reviewed_charges\[0\].*needs a category/s);
  });
});

/** A negative amount is a refund or credit: never a charge. A full refund (same card and merchant, within 30 days) cancels its charge. */
describe("refunds and credits are not charges", () => {
  const row = (id: string, day: string, merchant: string, amount: number, last4: string, holder: string | null) => ({ id, day, merchant, amount, card: last4, cardLast4: last4, cardholder: holder, detail: "drugstore (MCC 5912)" });

  it("R1: a charge and its full refund leave the list; a group with nothing left goes", () => {
    const groups = personalByHolder([
      row("f1", "2026-04-22", "EXAMPLE DRUGSTORE #01", 104, "4242", "Sam Example"),
      row("f2", "2026-04-23", "EXAMPLE DRUGSTORE #01", -104, "4242", "Sam Example"),
      row("k1", "2026-04-22", "EXAMPLE BARBER", 30, "1111", "Kai Example"),
      row("k2", "2026-04-10", "EXAMPLE DRUGSTORE #01", 12.5, "1111", "Kai Example"),
      row("k3", "2026-04-28", "EXAMPLE DRUGSTORE #01", -12.5, "1111", "Kai Example"),
    ]);
    assert.deepEqual(groups.map((g) => g.holder), ["Kai Example"], "Sam's pair nets to $0 with no charge left: no group");
    assert.deepEqual(groups[0].charges.map((c) => c.id), ["k1"], "Kai's pair leaves; the barber charge stays");
    assert.equal(groups[0].count, 1);
    assert.equal(groups[0].refunds, 0);
    assert.equal(groups[0].total, 30);
  });

  it("R2: a partial refund stays as a refund row, is not counted as a charge, and nets the total", () => {
    const [g] = personalByHolder([
      row("c1", "2026-04-15", "EXAMPLE CLOTHIER", 661, "5858", "Lee Example"),
      row("c2", "2026-04-15", "EXAMPLE CLOTHIER", -163, "5858", "Lee Example"),
      row("c3", "2026-04-16", "EXAMPLE BARBER", 50, "5858", "Lee Example"),
    ]);
    assert.deepEqual(g.charges.map((c) => c.id).sort(), ["c1", "c2", "c3"]);
    assert.equal(g.count, 2, "two charges");
    assert.equal(g.refunds, 1, "one refund");
    assert.equal(g.total, 548);
  });

  it("R3: a refund with no matching charge is shown as a refund, not counted as a charge", () => {
    const [g] = personalByHolder([row("u1", "2026-04-20", "EXAMPLE DRUGSTORE #01", -40, "7777", "Ray Example")]);
    assert.equal(g.holder, "Ray Example");
    assert.equal(g.count, 0);
    assert.equal(g.refunds, 1);
    assert.equal(g.total, -40);
  });

  it("R4: only the same card and merchant, the same amount, on or after the charge and within 30 days, cancel a charge", () => {
    const groups = personalByHolder([
      row("a1", "2026-04-10", "EXAMPLE DRUGSTORE #01", 20, "4242", "Sam Example"),
      row("a2", "2026-04-09", "EXAMPLE DRUGSTORE #01", -20, "4242", "Sam Example"), // before the charge
      row("b1", "2026-03-01", "EXAMPLE BARBER", 35, "4242", "Sam Example"),
      row("b2", "2026-04-01", "EXAMPLE BARBER", -35, "4242", "Sam Example"), // 31 days after
      row("c1", "2026-04-12", "EXAMPLE GROCER", 60, "4242", "Sam Example"),
      row("c2", "2026-04-13", "EXAMPLE GROCER", -60, "1111", "Sam Example"), // another card
      row("d1", "2026-04-14", "EXAMPLE CLOTHIER", 80, "4242", "Sam Example"),
      row("d2", "2026-04-14", "EXAMPLE CLOTHIER #2", -80, "4242", "Sam Example"), // another merchant
      row("e1", "2026-04-02", "EXAMPLE BARBER", 35, "4242", "Sam Example"),
      row("e2", "2026-05-02", "EXAMPLE BARBER", -35, "4242", "Sam Example"), // 30 days after: cancels e1
    ]);
    assert.deepEqual(groups[0].charges.map((c) => c.id).sort(), ["a1", "a2", "b1", "b2", "c1", "c2", "d1", "d2"]);
    assert.equal(groups[0].count, 4);
    assert.equal(groups[0].refunds, 4);
  });

  it("R5: each refund cancels the earliest charge it can, so every pair that can be matched is", () => {
    const groups = personalByHolder([
      row("e1", "2026-04-01", "EXAMPLE DRUGSTORE #01", 10, "4242", "Sam Example"),
      row("e2", "2026-04-20", "EXAMPLE DRUGSTORE #01", 10, "4242", "Sam Example"),
      row("e3", "2026-04-21", "EXAMPLE DRUGSTORE #01", -10, "4242", "Sam Example"),
      row("e4", "2026-05-05", "EXAMPLE DRUGSTORE #01", -10, "4242", "Sam Example"), // 34 days after e1, 15 after e2
    ]);
    assert.deepEqual(groups, [], "e3 cancels e1 and e4 cancels e2: nothing is left");
  });

  it("R6: one refund for two identical charges cancels exactly one of them, the earlier", () => {
    const [g, ...rest] = personalByHolder([
      row("i1", "2026-04-01", "EXAMPLE DRUGSTORE #01", 10, "4242", "Sam Example"),
      row("i2", "2026-04-10", "EXAMPLE DRUGSTORE #01", 10, "4242", "Sam Example"),
      row("i3", "2026-04-15", "EXAMPLE DRUGSTORE #01", -10, "4242", "Sam Example"),
    ]);
    assert.equal(rest.length, 0);
    assert.deepEqual(g.charges.map((c) => c.id), ["i2"]);
    assert.equal(g.count, 1);
    assert.equal(g.refunds, 0);
    assert.equal(g.total, 10);
  });

  it("R7: a refund of a charge reviewed as business is not listed; the reviewed charge is not listed either", () => {
    const groups = personalByHolder([
      { ...row("v1", "2026-04-02", "EXAMPLE SALON", 80, "1111", "Kai Example"), reviewed: true },
      row("v2", "2026-04-05", "EXAMPLE SALON", -80, "1111", "Kai Example"),
      { ...row("v3", "2026-04-06", "EXAMPLE FLORIST", 60, "1111", "Kai Example"), reviewed: true },
      row("v4", "2026-04-07", "EXAMPLE BARBER", 30, "1111", "Kai Example"),
    ]);
    assert.deepEqual(groups.map((g) => g.charges.map((c) => c.id)), [["v4"]]);
    assert.equal(groups[0].total, 30);
  });

  it("R7b: a partial refund of a charge reviewed as business is not listed and does not lower the personal total", () => {
    const groups = personalByHolder([
      { ...row("p1", "2026-04-02", "EXAMPLE SALON", 80, "1111", "Kai Example"), reviewed: true },
      row("p2", "2026-04-05", "EXAMPLE SALON", -30, "1111", "Kai Example"), // part of p1
      row("p3", "2026-04-20", "EXAMPLE SALON", -50, "1111", "Kai Example"), // the rest of p1
      row("p4", "2026-04-21", "EXAMPLE SALON", -10, "1111", "Kai Example"), // more than p1 has left: stays
      { ...row("p5", "2026-03-01", "EXAMPLE FLORIST", 60, "1111", "Kai Example"), reviewed: true },
      row("p6", "2026-04-01", "EXAMPLE FLORIST", -20, "1111", "Kai Example"), // 31 days after: stays
      { ...row("p7", "2026-04-03", "EXAMPLE GROCER", 40, "1111", "Kai Example"), reviewed: true },
      row("p8", "2026-04-04", "EXAMPLE GROCER", -45, "1111", "Kai Example"), // larger than the charge: stays
      row("p9", "2026-04-07", "EXAMPLE BARBER", 30, "1111", "Kai Example"),
    ]);
    assert.deepEqual(groups.map((g) => g.charges.map((c) => c.id)), [["p6", "p8", "p9", "p4"]], "only the refunds that cannot be part of a business charge are listed");
    assert.equal(groups[0].refunds, 3);
    assert.equal(groups[0].total, 30 - 10 - 20 - 45);
  });

  it("R8: a pair across the edge of the days shown cancels in both periods; only the days shown are listed", () => {
    const rows = [
      row("x1", "2026-11-28", "EXAMPLE PHARMACY", 25, "4242", "Sam Example"),
      row("x2", "2026-12-03", "EXAMPLE PHARMACY", -25, "4242", "Sam Example"),
      row("x3", "2026-11-20", "EXAMPLE BARBER", 30, "4242", "Sam Example"),
      row("x4", "2026-12-05", "EXAMPLE BARBER", 40, "4242", "Sam Example"),
    ];
    const ids = (within: { from: string; to: string }) => personalByHolder(rows, within).flatMap((g) => g.charges.map((c) => c.id));
    assert.deepEqual(ids({ from: "2026-12-01", to: "2026-12-31" }), ["x4"], "December: the refund of a November charge is not listed");
    assert.deepEqual(ids({ from: "2026-11-01", to: "2026-11-30" }), ["x3"], "November: the charge refunded in December is not listed");
  });

  it("R9: a refund on the same day as its charge cancels it", () => {
    const groups = personalByHolder([
      row("s1", "2026-04-14", "EXAMPLE CLOTHIER", 80, "4242", "Sam Example"),
      row("s2", "2026-04-14", "EXAMPLE CLOTHIER", -80, "4242", "Sam Example"),
    ]);
    assert.deepEqual(groups, []);
  });

  it("R10: a group with only refunds (a negative total) sorts last", () => {
    const groups = personalByHolder([
      row("o1", "2026-04-20", "EXAMPLE GROCER", -40, "7777", "Ann Example"),
      row("o2", "2026-04-20", "EXAMPLE BARBER", 5, "5858", "Zed Example"),
      row("o3", "2026-04-21", "EXAMPLE BARBER", 50, "1111", "Bo Example"),
    ]);
    assert.deepEqual(groups.map((g) => g.holder), ["Bo Example", "Zed Example", "Ann Example"]);
  });
});

describe("the overview's personal-looking charges: refunds and credits", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let d: Dashboard;
  const now = NOW;
  const m0 = `${localToday(now, TZ).slice(0, 7)}-01`;
  const held = (id: string, merchant: string, amount: number, last4: string, holder: string): HeldChargeInput => ({
    externalId: id,
    date: m0,
    merchant,
    mcc: null,
    card: last4,
    amount,
    currency: "USD",
    disposition: "excluded",
    reason: PERSONAL_REASON,
    detail: "drugstore (MCC 5912)",
    cardLast4: last4,
    cardholder: holder,
  });

  before(async () => {
    mock.timers.enable({ apis: ["Date"], now });
    d = await dashboard(URL_!, MIGRATIONS, DASH_YAML, async (db) => {
      await seedDashboard(db, parseConfig(DASH_YAML), isoDay(now), now);
      await upsertHeldCharges(db, "cards", [
        // A full refund: the pair and its group go.
        held("r1", "EXAMPLE DRUGSTORE #01", 104, "4242", "Sam Example"),
        held("r2", "EXAMPLE DRUGSTORE #01", -104, "4242", "Sam Example"),
        // A partial refund: listed as a refund, not counted as a charge.
        held("r3", "EXAMPLE CLOTHIER", 661, "5858", "Lee Example"),
        held("r4", "EXAMPLE CLOTHIER", -163, "5858", "Lee Example"),
        held("r5", "EXAMPLE BARBER", 50, "5858", "Lee Example"),
        // A refund with no charge.
        held("r6", "EXAMPLE GROCER", -40, "7777", "Ray Example"),
      ]);
    });
  });
  after(async () => {
    await d?.close();
    mock.timers.reset();
  });

  it("RV1: refunds read as refunds and are not counted as charges; a fully refunded charge is not listed", async () => {
    const o = await d.page("/");
    assert.equal(o.status, 200);
    const s = o.body.slice(o.body.indexOf('id="pc"'));
    assert.ok(!s.includes("Sam Example") && !s.includes("EXAMPLE DRUGSTORE"), "the full refund pair and its group are gone");
    assert.match(s, /<b>Lee Example<\/b> <small class="muted">2 charges, 1 refund<\/small>/);
    assert.match(s, /<b>Ray Example<\/b> <small class="muted">1 refund<\/small>/);
    assert.ok(s.includes('data-personal-total="548.00"') && s.includes('data-personal-total="-40.00"'), "the totals still net the refunds");
    assert.equal((s.match(/<span class="tag">refund<\/span>/g) ?? []).length, 2, "each refund row says so");
    assert.match(s, / 2 charges, 2 refunds, \$508\.<\/p>/, "the summary counts charges and refunds apart");
  });
});

/** The reviewed config for RV2: one charge (y1) the config reviews as business. */
const RV2_YAML = DASH_YAML.replace(`cards: { type: brex, merchants: [{ match: "example hosting", service: hosting }] }`, `cards: { type: brex, merchants: [{ match: "example hosting", service: hosting }], reviewed_charges: [{ id: y1, verdict: business, category: gifts and rewards, note: a reward }] }`);

describe("the overview's personal-looking charges: refunds of reviewed charges, across months, and with reviews on", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let admin: Db;
  let cookie = "";
  const now = NOW;
  const m0 = `${localToday(now, TZ).slice(0, 7)}-01`;
  const before0 = addDays(m0, -3);
  const held = (id: string, date: string, merchant: string, amount: number, last4: string, holder: string, reason: string = PERSONAL_REASON): HeldChargeInput => ({
    externalId: id,
    date,
    merchant,
    mcc: null,
    card: last4,
    amount,
    currency: "USD",
    disposition: "excluded",
    reason,
    detail: reason === PERSONAL_REASON ? "drugstore (MCC 5912)" : "reviewed: a reward",
    cardLast4: last4,
    cardholder: holder,
  });

  before(async () => {
    mock.timers.enable({ apis: ["Date"], now });
    refuseUnlessTestDatabase(URL_!);
    admin = connect(URL_!);
    await admin.query("drop schema if exists public cascade; create schema public");
    await migrate(admin, MIGRATIONS);
    await seedDashboard(admin, parseConfig(RV2_YAML), isoDay(now), now);
    await upsertHeldCharges(admin, "cards", [
      // A charge the month before, fully refunded this month: listed in neither.
      held("x1", before0, "EXAMPLE PHARMACY", 25, "4242", "Sam Example"),
      held("x2", m0, "EXAMPLE PHARMACY", -25, "4242", "Sam Example"),
      // Marked as company (a stored review), then fully refunded: the refund is not listed either.
      held("b1", m0, "EXAMPLE SALON", 80, "1111", "Kai Example", "reviewed business"),
      held("b2", m0, "EXAMPLE SALON", -80, "1111", "Kai Example"),
      // Reviewed as business by the config, then fully refunded.
      held("y1", m0, "EXAMPLE FLORIST", 60, "1111", "Kai Example", "gifts and rewards"),
      held("y2", m0, "EXAMPLE FLORIST", -60, "1111", "Kai Example"),
      // A partial refund: a refund row, which has no Mark-as-company control.
      held("l1", m0, "EXAMPLE CLOTHIER", 661, "5858", "Lee Example"),
      held("l2", m0, "EXAMPLE CLOTHIER", -163, "5858", "Lee Example"),
      // A refund marked as company before refunds lost the control: not counted as a reviewed charge.
      held("z1", m0, "EXAMPLE KIOSK", -10, "5858", "Lee Example", "reviewed business"),
    ]);
    for (const id of ["b1", "z1"]) await admin.query("insert into charge_review (id, verdict, category, note, reviewed_by) values ($1, 'business', null, 'marked company', 'alex@example.com')", [id]);
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: URL_!, reviewDbUrl: URL_!, yaml: RV2_YAML });
    const { res } = await login(a);
    cookie = cookieHeader({ [SESSION]: cookiesOf(res)[SESSION] });
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await admin?.end();
    mock.timers.reset();
  });

  const section = async (path: string) => {
    const res = await get(`${a.url}${path}`, cookie);
    assert.equal(res.status, 200);
    const body = await res.text();
    const i = body.indexOf('id="pc"');
    assert.ok(i > 0, "the section is on the page");
    return body.slice(i);
  };

  it("RV2: a refund of a charge reviewed as business is not listed, by a stored review or by the config", async () => {
    const s = await section("/");
    assert.ok(!s.includes("Kai Example") && !s.includes("EXAMPLE SALON") && !s.includes("EXAMPLE FLORIST"), "no orphan refund rows for reviewed charges");
  });

  it("RV3: a charge and its full refund in different months are listed in neither month", async () => {
    const cur = await section("/");
    assert.ok(!cur.includes("EXAMPLE PHARMACY") && !cur.includes("Sam Example"), "this month: no refund of last month's charge");
    const prev = await section(`/?month=${before0.slice(0, 7)}`);
    assert.ok(!prev.includes("EXAMPLE PHARMACY") && !prev.includes("Sam Example"), "last month: no charge refunded this month");
  });

  it("RV4: refund rows have no Mark-as-company control, and the reviewed line and the log count charges only", async () => {
    const s = await section("/");
    assert.match(s, /<b>Lee Example<\/b> <small class="muted">1 charge, 1 refund<\/small>/);
    assert.ok(s.includes('data-review="l1"'), "a charge row has the control");
    assert.ok(!s.includes('data-review="l2"'), "a refund row has none");
    assert.match(s, /data-reviewed="2">2 charges in [A-Z][a-z]{2} 1–\d+ reviewed as business/, "b1 and y1; the reviewed refund z1 is not a charge");
    const logged = a.logs.filter((l) => l.event === "web_personal").at(-1);
    assert.equal(logged?.charges, 1, "the log counts the charges listed (l1), not the refunds or the rows read");
    assert.equal(logged?.refunds, 1);
    assert.ok(a.logs.some((l) => l.event === "web_excluded"), "a dashboard admin read still logs web_excluded");
    assert.ok(!a.logs.some((l) => l.event === "mcp_personal" || l.event === "mcp_excluded"), "and never the MCP's events");
  });
});
