/**
 * The admin card transactions read (mcp/admin-read.ts readAdminCardTransactions) on real Postgres as the web's
 * read-only login: counted card charges always, held charges only for the dispositions `include` asks, card columns
 * only when `include` asks, and the merchant filter on held_charge.merchant as a bound parameter.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { readAdminCardTransactions } from "../src/mcp/admin-read.ts";
import { freshMcpDb, type McpDb } from "./mcp-db.ts";

const URL_ = process.env.TEST_DATABASE_URL;

const CARD = { card: "Avery card", last4: "0000", holder: "Avery Example" };

describe("readAdminCardTransactions on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let t: McpDb;

  before(async () => {
    t = await freshMcpDb(URL_!);
    const charge = "insert into card_charge (connector, external_id, service_id, day, amount, card, card_last4, cardholder) values ('cards', $1, $2, $3, $4, $5, $6, $7)";
    await t.owner.query(charge, ["c1", "svc-a", "2026-12-01", 10, CARD.card, CARD.last4, CARD.holder]);
    await t.owner.query(charge, ["c2", "svc-a", "2026-12-05", 250, CARD.card, CARD.last4, CARD.holder]);
    await t.owner.query(charge, ["c3", "svc-b", "2026-12-07", 40, CARD.card, CARD.last4, CARD.holder]);
    await t.owner.query(charge, ["c4", "svc-a", "2026-11-20", 99, CARD.card, CARD.last4, CARD.holder]);
    // Both services count card charges from `cards` (their spend source). c2 again from a second card connector, now
    // disabled (its rows stay): never listed, as the dashboard's By person card (db.ts loadCardPeople) leaves it out.
    await t.owner.query("insert into category (id, name, grp) values ('example', 'Example', 'tooling') on conflict do nothing");
    await t.owner.query("insert into service (id, name, category_id, primary_connector) values ('svc-a', 'Service A', 'example', 'cards'), ('svc-b', 'Service B', 'example', 'cards')");
    await t.owner.query("insert into card_charge (connector, external_id, service_id, day, amount, card, card_last4, cardholder) values ('old-cards', 'c2', 'svc-a', '2026-12-05', 250, $1, $2, $3)", [CARD.card, CARD.last4, CARD.holder]);
    const held = "insert into held_charge (connector, external_id, day, merchant, amount, disposition, reason, card, card_last4, cardholder, detail, mcc) values ('cards', $1, $2, $3, $4, $5, $6, $7, $8, $9, 'free text', '5812')";
    await t.owner.query(held, ["h1", "2026-12-02", "Avery's Diner", 30, "excluded", "personal", CARD.card, CARD.last4, CARD.holder]);
    await t.owner.query(held, ["h2", "2026-12-03", "Example Books", 15, "unclassified", null, CARD.card, CARD.last4, CARD.holder]);
    await t.owner.query(held, ["h3", "2026-12-04", "Example Hardware", 70, "excluded", "office", CARD.card, CARD.last4, CARD.holder]);
  });
  after(async () => {
    await t?.close();
  });

  const range = { from: "2026-12-01", to: "2026-12-31" };

  it("without include: the counted card charges in the range only, with no card column and no held charge", async () => {
    const r = await readAdminCardTransactions(t.ro, range.from, range.to, { include: [], limit: 50 });
    assert.equal(r.truncated, false);
    assert.deepEqual(r.rows, [
      { day: "2026-12-07", service: "svc-b", amount: 40, disposition: "counted" },
      { day: "2026-12-05", service: "svc-a", amount: 250, disposition: "counted" },
      { day: "2026-12-01", service: "svc-a", amount: 10, disposition: "counted" },
    ]);
  });

  it("include excluded: the excluded held charges join, never the unclassified ones, and still no card column", async () => {
    const r = await readAdminCardTransactions(t.ro, range.from, range.to, { include: ["excluded"], limit: 50 });
    const held = r.rows.filter((x) => x.disposition !== "counted");
    assert.deepEqual(held, [
      { day: "2026-12-04", merchant: "Example Hardware", amount: 70, disposition: "excluded", reason: "office" },
      { day: "2026-12-02", merchant: "Avery's Diner", amount: 30, disposition: "excluded", reason: "personal" },
    ]);
    assert.equal(r.rows.length, 5);
    assert.ok(!JSON.stringify(r).includes("Avery Example") && !JSON.stringify(r).includes("0000"));
  });

  it("include card and holder: the card columns on every row; held unclassified rows when asked", async () => {
    const r = await readAdminCardTransactions(t.ro, range.from, range.to, { include: ["card", "holder", "unclassified"], limit: 50 });
    assert.equal(r.rows.length, 4);
    for (const x of r.rows) assert.deepEqual([x.card, x.card_last4, x.cardholder], [CARD.card, CARD.last4, CARD.holder]);
    assert.deepEqual(r.rows.filter((x) => x.disposition !== "counted").map((x) => x.merchant), ["Example Books"]);
    const cardOnly = await readAdminCardTransactions(t.ro, range.from, range.to, { include: ["card"], limit: 50 });
    assert.ok(cardOnly.rows.every((x) => x.card === CARD.card && x.card_last4 === CARD.last4 && !("cardholder" in x)));
    const holderOnly = await readAdminCardTransactions(t.ro, range.from, range.to, { include: ["holder"], limit: 50 });
    assert.ok(holderOnly.rows.every((x) => x.cardholder === CARD.holder && !("card" in x) && !("card_last4" in x)));
  });

  it("merchant filters held_charge.merchant as a bound parameter: a quote does not error, and matching is a case-insensitive substring", async () => {
    const r = await readAdminCardTransactions(t.ro, range.from, range.to, { merchant: "avery's", include: ["excluded", "unclassified"], limit: 50 });
    assert.deepEqual(r.rows.filter((x) => x.disposition !== "counted").map((x) => x.merchant), ["Avery's Diner"]);
    const injection = await readAdminCardTransactions(t.ro, range.from, range.to, { merchant: "x' or '1'='1", include: ["excluded", "unclassified"], limit: 50 });
    assert.equal(injection.rows.filter((x) => x.disposition !== "counted").length, 0);
    const wildcard = await readAdminCardTransactions(t.ro, range.from, range.to, { merchant: "%", include: ["excluded", "unclassified"], limit: 50 });
    assert.equal(wildcard.rows.filter((x) => x.disposition !== "counted").length, 0);
  });

  it("service and amount bounds filter card charges; limit truncates and says so", async () => {
    const svc = await readAdminCardTransactions(t.ro, range.from, range.to, { service: "svc-a", include: [], limit: 50 });
    assert.deepEqual(svc.rows.map((x) => x.amount), [250, 10]);
    const amt = await readAdminCardTransactions(t.ro, range.from, range.to, { amountMin: 20, amountMax: 100, include: ["excluded"], limit: 50 });
    assert.deepEqual(amt.rows.map((x) => x.amount), [40, 70, 30]);
    const cut = await readAdminCardTransactions(t.ro, range.from, range.to, { include: ["excluded", "unclassified"], limit: 2 });
    assert.equal(cut.truncated, true);
    assert.deepEqual(cut.rows.map((x) => x.day), ["2026-12-07", "2026-12-05"]);
  });
});
