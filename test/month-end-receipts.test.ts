/**
 * Brex receipts on the month-end page (admin only): how a stored card transaction is matched to its Brex expense, the
 * admin-only Receipts column of the export, and the /receipt route over real HTTP behind the real login gate: a receipt
 * link per Brex charge for an admin, none for anyone else, the route refused to a non-admin and to an id the page does
 * not show. Brex is faked at the fetch boundary; every id, amount and card is SYNTHETIC.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { matchExpense, receiptsOf, type BrexReceiptExpense, type BrexTransaction } from "../src/connectors/brex/index.ts";
import { forViewer } from "../src/dashboard/export.ts";
import { monthEndExport } from "../src/dashboard/v2/exports.ts";
import type { MonthEnd } from "../src/dashboard/v2/month-end.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";
import { ME_NOW, ME_YAML, meConfig, seedMonthEnd } from "./month-end-seed.ts";
import { app, fakeIssuer, signIn, type FakeIssuer } from "./web-helpers.ts";

const txn: BrexTransaction = { id: "bitr_t1", card_id: "card_a", posted_at_date: "2026-11-05", amount: { amount: 30000, currency: "USD" }, merchant: { raw_descriptor: "EXAMPLE SAAS" }, card_transaction_operation_reference_id: "ctxop_t1" };
const expense = (id: string, o: Partial<BrexReceiptExpense> = {}): BrexReceiptExpense => ({ id, purchased_amount: { amount: 30000, currency: "USD" }, payment: { paymentInstrument: { type: "CARD", id: "card_a" } }, merchant: { raw_descriptor: "EXAMPLE SAAS" }, receipts: [{ id: `r_${id}`, download_uris: [`https://files.example.com/${id}`] }], ...o });

describe("matching a card transaction to its Brex expense (matchExpense)", () => {
  it("M1: an exact reference id wins over day, card and amount", () => {
    const m = matchExpense(txn, [expense("e_other"), expense("e_ref", { card_transaction_reference_id: "ctxop_t1", purchased_amount: { amount: 1, currency: "USD" } })]);
    assert.deepEqual([m?.how, m?.expenses.map((e) => e.id)], ["reference", ["e_ref"]]);
  });
  it("M2: no reference: the same card and the same amount; another card or amount is not it", () => {
    const m = matchExpense(txn, [expense("e_card"), expense("e_other_card", { payment: { paymentInstrument: { type: "CARD", id: "card_b" } } }), expense("e_other_amount", { purchased_amount: { amount: 29999, currency: "USD" } })]);
    assert.deepEqual([m?.how, m?.expenses.map((e) => e.id)], ["card_amount", ["e_card"]]);
  });
  it("M3: no card on the expense: the same amount and merchant descriptor; nothing alike: null", () => {
    const m = matchExpense(txn, [expense("e_merchant", { payment: null, merchant: { raw_descriptor: " example saas " } })]);
    assert.deepEqual([m?.how, m?.expenses.map((e) => e.id)], ["amount_merchant", ["e_merchant"]]);
    assert.equal(matchExpense(txn, [expense("e_x", { payment: null, merchant: { raw_descriptor: "OTHER" } })]), null);
    assert.equal(matchExpense(txn, []), null);
  });
  it("M4: two charges alike (same day, card, amount) are both kept, never one picked at random; only https links count", () => {
    const m = matchExpense(txn, [expense("e1"), expense("e2", { receipts: [{ id: "r2", download_uris: ["http://files.example.com/x"] }] })]);
    assert.equal(m?.expenses.length, 2);
    assert.deepEqual(receiptsOf(m?.expenses ?? []).map((r) => r.id), ["r_e1"]);
  });
});

describe("the month-end export's Receipts column (admin only)", () => {
  const me: MonthEnd = {
    month: "2026-11-01",
    end: "2026-11-30",
    asOf: "2026-12-21",
    closed: ["2026-11-01"],
    threshold: 1000,
    totals: { usage: 300, charged: 300, accrue: 0, credit: 0 },
    rows: [{ id: "saas", name: "Example SaaS", basis: "card", usage: 300, charged: 300, charges: [], accrue: 0, credit: 0, postsUntil: null, note: null, ambiguous: false, cardCharges: [{ id: "bitr_t1", connector: "brex", service: "saas", day: "2026-11-05", amount: 300 }], always: false, aboveThreshold: true }],
    below: [],
    belowTotals: { usage: 0, charged: 0, accrue: 0 },
  };
  it("X1: an admin's export carries the dashboard's receipt URL per Brex charge; a non-admin's has no such column", () => {
    const e = monthEndExport(me, ME_NOW, "America/Los_Angeles", "https://spend.example.com");
    assert.equal(e.tables[0].rows[0].receipts, "https://spend.example.com/receipt?close=2026-11&id=bitr_t1");
    assert.ok(e.tables[0].columns.find((c) => c.key === "receipts")?.admin, "the column is admin only");
    const member = forViewer(e, false);
    assert.ok(!member.tables[0].columns.some((c) => c.key === "receipts") && !JSON.stringify(member).includes("/receipt"), "a non-admin's export carries no receipt link");
  });
});

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const ADMIN = "alex@example.com";
const FINANCE = "fin@example.com";

describe("receipts over HTTP", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let db: Db;
  const cookies: Record<string, string> = {};
  const realFetch = globalThis.fetch;
  const brexCalls: string[] = [];
  const PDF = "%PDF-1.4 synthetic receipt";
  /** The presigned link's signature: what would show if a link ever reached a log. */
  const LINK_SIGNATURE = "X-Sig-synthetic-r1";
  const LINK = `https://files.example.com/r1?${LINK_SIGNATURE}`;

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await seedMonthEnd(db, meConfig());
    // The Dec 3 charges that pay November (GitHub, Depot) as the Brex derive stores them, and the raw transaction of the card-paid charge.
    await db.query(`insert into card_charge (connector, external_id, service_id, day, amount, card, card_last4, cardholder, item)
      values ('brex', 'bitr_gh', 'github-actions', '2026-12-03', 1200, 'Ops card', '4242', 'Grace Hopper', 'GITHUB, INC.')`);
    await db.query(`insert into raw_record (connector, kind, key, day, payload, hash) values ('brex', 'brex.transaction', 'saas-11', '2026-11-05', $1, 'x')`, [
      JSON.stringify({ id: "saas-11", card_id: "card_a", posted_at_date: "2026-11-05", amount: { amount: 30000, currency: "USD" }, merchant: { raw_descriptor: "EXAMPLE SAAS" } }),
    ]);
    // Brex, faked at the fetch boundary: the expense list of the charge's posted day, and its receipt file.
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input instanceof Request ? input.url : input);
      if (u.startsWith("https://api.brex.com/")) {
        brexCalls.push(u);
        return new Response(JSON.stringify({ items: [expense("e_saas", { receipts: [{ id: "r1", download_uris: [LINK] }] })], next_cursor: null }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u === LINK) return new Response(PDF, { status: 200, headers: { "content-type": "application/pdf" } });
      return realFetch(input, init);
    }) as typeof fetch;
    process.env.BREX_TOKEN = "test-token-not-real";
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: URL_!, yaml: ME_YAML, authorizedUsers: [ADMIN, FINANCE], authorizedAdmins: [ADMIN], now: () => ME_NOW });
    for (const who of [ADMIN, FINANCE]) cookies[who] = await signIn(a, issuer, who);
  });
  after(async () => {
    globalThis.fetch = realFetch;
    delete process.env.BREX_TOKEN;
    await a?.close();
    issuer?.server.close();
    await db?.end();
  });
  const get = async (who: string, path: string) => {
    const res = await realFetch(`${a.url}${path}`, { redirect: "manual", headers: { cookie: cookies[who] } });
    return { status: res.status, type: res.headers.get("content-type"), csp: res.headers.get("content-security-policy"), cache: res.headers.get("cache-control"), body: await res.text() };
  };

  it("R1: an admin's November month-end has a receipt link per Brex charge (the card-paid row and the Dec 3 charge that pays GitHub)", async () => {
    const p = await get(ADMIN, "/month-end?close=2026-11");
    assert.equal(p.status, 200);
    assert.ok(p.body.includes('href="/receipt?close=2026-11&amp;id=saas-11"'), "the card-paid row's charge");
    assert.ok(p.body.includes('href="/receipt?close=2026-11&amp;id=bitr_gh"'), "the charge that pays GitHub Actions");
  });

  it("R2: a non-admin's month-end has no receipt link and no charge id; the route is a plain 404 for them and makes no Brex call", async () => {
    const p = await get(FINANCE, "/month-end?close=2026-11");
    assert.equal(p.status, 200);
    assert.ok(!p.body.includes("/receipt") && !p.body.includes("saas-11") && !p.body.includes("bitr_gh"));
    const before = brexCalls.length;
    const r = await get(FINANCE, "/receipt?close=2026-11&id=saas-11");
    assert.equal(r.status, 404);
    assert.ok(!r.body.includes(PDF));
    assert.equal(brexCalls.length, before, "no Brex call for a non-admin");
    assert.ok(a.logs.some((l) => l.event === "web_not_found" && l.path === "/receipt" && l.reason === "admin_only"));
  });

  it("R3: an id the page does not show is refused before any Brex call (no open proxy)", async () => {
    const before = brexCalls.length;
    const r = await get(ADMIN, "/receipt?close=2026-11&id=bitr_not_on_page");
    assert.equal(r.status, 404);
    assert.equal(brexCalls.length, before);
  });

  it("R4: an admin's click returns the receipt, fetched on the click (the posted day's expenses), no-store and nothing logged but ids and counts", async () => {
    const r = await get(ADMIN, "/receipt?close=2026-11&id=saas-11");
    assert.equal(r.status, 200);
    assert.equal(r.type, "application/pdf");
    assert.equal(r.body, PDF);
    assert.equal(r.cache, "no-store");
    const call = new URL(brexCalls[brexCalls.length - 1]);
    assert.equal(call.pathname, "/v1/expenses");
    assert.equal(call.searchParams.get("payment_posted_at_start"), "2026-11-05T00:00:00");
    assert.ok(call.searchParams.getAll("expand[]").includes("receipts.download_uris"));
    const logged = a.logs.filter((l) => l.event === "web_file" && l.path === "/receipt");
    assert.ok(logged.some((l) => l.outcome === "served" && l.id === "saas-11"));
    assert.ok(!JSON.stringify(a.logs).includes(LINK_SIGNATURE) && !JSON.stringify(a.logs).includes("Grace Hopper"), "no link or name in any log");
  });
});
