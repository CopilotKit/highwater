/**
 * Card-paid subscriptions, per person, end to end on Postgres: fake Brex charges (shaped like the API's) go through the
 * collector (raw store, derive, card_charge), and the service drill-down shows a "By person" card: each cardholder, the
 * cards they pay with (so two ChatGPT teams on two cards stay apart), and the line items on each card (so a base plan
 * and its extra usage stay apart). Admins only: the names never reach a member's page, Slack or the logs. A service
 * with the vendor's own per-person data (Claude Code, for the claude.ai Team plan) keeps that card and gets no
 * cardholder card. X Corp "Paid Features" (X Premium / SuperGrok) land in their own xAI subscriptions service.
 * Every name, card and digit here is invented.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { connectorFor, connectorTypes } from "../src/connectors/registry.ts";
import { cardPeopleSection } from "../src/dashboard/v2/card-people.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import type { FetchLike } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";
import { app, fakeIssuer, signIn, type FakeIssuer } from "./web-helpers.ts";

type Json = Record<string, unknown>;
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

/** The production rules' shape: ChatGPT plans by descriptor or plan card, X Corp paid features as xAI seats, Claude Team. */
export const YAML = `
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-11-01 }
connectors:
  brex:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants:
      - { match: "^anthropic.*claude sub", service: anthropic-subscriptions, items: [{ match: ".", name: Claude subscriptions }] }
      - { match: "^anthropic.*(auto recharge|extra usage)", service: anthropic-subscriptions, items: [{ match: ".", name: Claude Team extra usage }] }
      - { match: "^openai.*chatgpt", service: openai-subscriptions, items: [{ match: ".", name: ChatGPT subscriptions }] }
      - { match: "^openai", card: "codex|chatgpt", service: openai-subscriptions, items: [{ match: ".", name: ChatGPT subscriptions }] }
      - { match: "^perplexity", service: perplexity, items: [{ match: "credits", name: API credits }, { match: "max", name: Max plan }] }
      - { match: "^x corp\\\\. paid", service: xai-subscriptions, items: [{ match: ".", name: Grok / X Premium }] }
      - { match: "grok xai", service: xai }
    exclude:
      - { reason: social media, match: "^x subscription" }
  claude-code:
    type: claude-code
    billed: { service: anthropic-subscriptions, item: Claude Team extra usage }
services:
  anthropic-subscriptions: { name: Anthropic subscriptions, vendor: anthropic, category: ai-api, cost_type: card, primary_connector: brex }
  openai-subscriptions: { name: OpenAI subscriptions (ChatGPT), vendor: openai, category: ai-api, cost_type: card, primary_connector: brex }
  perplexity: { name: Perplexity, category: ai-api, cost_type: card, primary_connector: brex }
  xai: { name: xAI, category: ai-api, cost_type: card, primary_connector: brex }
  xai-subscriptions: { name: xAI subscriptions (Grok / X Premium), category: ai-api, cost_type: card, primary_connector: brex }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`;
const ENV = { TEST_BREX: "placeholder", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };

/** Invented people, cards and digits. */
const PEOPLE = { u1: ["Alice", "Example"], u2: ["Bob", "Example"], u3: ["Carol", "Example"] } as const;
const NAMES = ["Alice Example", "Bob Example", "Carol Example"];
const CARDS = [
  { id: "c_team1", card_name: "ChatGPT Autoload Team One", last_four: "7301", user: "u1" },
  { id: "c_team2", card_name: "ChatGPT Autoload Team Two", last_four: "7302", user: "u2" },
  { id: "c_alice", card_name: "Alice employee card", last_four: "7303", user: "u1" },
  { id: "c_carol", card_name: "Carol employee card", last_four: "7304", user: "u3" },
  { id: "c_claude", card_name: "Company-wide Claude", last_four: "7305", user: "u2" },
];
const CARD_WORDS = [...CARDS.map((c) => c.card_name), ...CARDS.map((c) => c.last_four)];

const tx = (id: string, card: string, cents: number, day: string, descriptor: string, mcc = "5734") => ({ id, card_id: card, description: descriptor, amount: { amount: cents, currency: "USD" }, posted_at_date: day, type: "PURCHASE", merchant: { raw_descriptor: descriptor, mcc } });

export const TXS = [
  // Two ChatGPT Business workspaces, each paid by its own autoload card, both with the plain "OPENAI" descriptor.
  tx("t1", "c_team1", 22100, "2026-12-02", "OPENAI"),
  tx("t2", "c_team1", 22100, "2026-12-09", "OPENAI"),
  tx("t3", "c_team2", 77350, "2026-12-03", "OPENAI *CHATGPT SUBSCR"),
  // Perplexity: a plan and credits on the same card stay two lines.
  tx("p1", "c_alice", 20000, "2026-12-04", "PERPLEXITY AI MAX"),
  tx("p2", "c_alice", 5000, "2026-12-05", "PERPLEXITY AI CREDITS"),
  // X Premium / SuperGrok bought through X on two people's cards; an X API subscription stays excluded.
  tx("x1", "c_alice", 800, "2026-12-07", "X CORP. PAID FEATURES"),
  tx("x2", "c_carol", 4000, "2026-12-07", "X CORP. PAID FEATURES"),
  tx("x3", "c_carol", 25428, "2026-12-05", "X SUBSCRIPTION"),
  // xAI API prepaid credits.
  tx("g1", "c_carol", 6000, "2026-12-16", "GROK XAI"),
  // Claude Team: seats and extra usage on the team card.
  tx("a1", "c_claude", 11040, "2026-12-01", "ANTHROPIC CLAUDE SUB"),
  tx("a2", "c_claude", 90000, "2026-12-08", "ANTHROPIC AUTO RECHARGE EXTRA USAGE"),
];

/** Brex: the cards, their holders (GET /v2/users) and `txs`. */
function fakeBrex(txs: Json[]): FetchLike {
  return async (url) => {
    const u = new URL(url);
    let body: unknown = null;
    if (u.pathname === "/v2/cards") body = { items: CARDS.map((c) => ({ id: c.id, card_name: c.card_name, last_four: c.last_four, status: "ACTIVE", owner: { type: "USER", user_id: c.user } })), next_cursor: null };
    if (u.pathname === "/v2/users") body = { items: Object.entries(PEOPLE).map(([id, [first_name, last_name]]) => ({ id, first_name, last_name })), next_cursor: null };
    if (u.pathname === "/v2/transactions/card/primary") body = { items: txs, next_cursor: null };
    if (u.pathname === "/v1/expenses") body = { items: [], next_cursor: null };
    return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
  };
}

/** The card's section of a page: from its id to the next card. */
const section = (body: string, id: string): string | null => {
  const at = body.indexOf(`id="${id}"`);
  if (at < 0) return null;
  const next = body.indexOf('<div class="card"', at);
  return body.slice(at, next < 0 ? undefined : next);
};

describe("By person keeps a holder's cards apart by the card, not by how it is shown", () => {
  const row = (cardId: string | null, card: string | null, total: number) => ({ cardholder: "Alice Example", cardId, card, cardLast4: null, item: "Seats", charges: 1, total });
  it("two cards with the same name and no last four are two rows", () => {
    const s = cardPeopleSection([row("c_1", "Team card", 100), row("c_2", "Team card", 50)]);
    assert.deepEqual(s.people[0].cards.map((c) => c.total), [100, 50]);
  });
  it("two unnamed cards with no last four are two rows", () => {
    const s = cardPeopleSection([row("c_1", null, 30), row("c_2", null, 20)]);
    assert.deepEqual(s.people[0].cards.map((c) => c.total), [30, 20]);
  });
  it("one card's line items stay under one row", () => {
    const s = cardPeopleSection([row("c_1", "Team card", 30), { ...row("c_1", "Team card", 20), item: "Extra usage" }]);
    assert.deepEqual(s.people[0].cards.map((c) => [c.total, c.items.length]), [[50, 2]]);
  });
});

describe("every card ledger rebuilds its stored card charges once for the By person card", () => {
  it("each card connector type (Brex, Ramp, Mercury, Plaid) has a derive version past the one before card_charge.item, so no manual rederive is needed", () => {
    // The versions each type had before migration 011 (none: a type with no deriveVersion had never rebuilt).
    const before: Record<string, number> = { brex: 2, ramp: 0, mercury: 0, plaid: 0 };
    const cards = connectorTypes().filter((t) => connectorFor(t)?.describe.costType === "card");
    assert.deepEqual([...cards].sort(), Object.keys(before).sort(), "the card ledgers this test knows");
    for (const t of cards) assert.ok((connectorFor(t)?.describe.deriveVersion ?? 0) > before[t], `${t}: deriveVersion goes up, so its stored history is rebuilt once`);
  });
});

describe("card charges stored before the line item was recorded get it from the derive-version rebuild", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("rows stored with no item (before migration 011) are filled in place by the rebuild, outside the next read's window too", async () => {
    const txs = [...TXS, tx("old1", "c_alice", 20000, "2026-11-05", "PERPLEXITY AI MAX")];
    const run = (now: string) => collectOnce({ config: parseConfig(YAML), db, env: ENV, now: new Date(now), force: true, fetchImpl: fakeBrex(txs), log: () => {}, outputs: new LogOutputs(() => {}), notion: null });
    await run("2026-12-21T18:00:00Z");
    // As the previous derive version stored them: no item on any row, and this version's rebuild not run yet. The second
    // read re-reads only its last days, so the older rows get their item from the rebuild alone.
    await db.query("update card_charge set item = null, card_id = null");
    await db.query("delete from marker where name like 'derive-version#brex#%'");
    await run("2026-12-21T20:00:00Z");
    const r = await db.query<{ external_id: string; item: string | null }>("select external_id, item from card_charge where connector = 'brex' order by external_id");
    assert.ok(r.rows.length > 0);
    assert.deepEqual(r.rows.filter((x) => x.item == null).map((x) => x.external_id), [], "every stored row has its item again");
    assert.equal(r.rows.find((x) => x.external_id === "old1")?.item, "Max plan", "a November charge, which only the rebuild re-derives");
    const ids = await db.query<{ external_id: string; card_id: string | null }>("select external_id, card_id from card_charge where external_id = 'old1'");
    assert.equal(ids.rows[0]?.card_id, "c_alice", "and the ledger's card id, which keeps same-named cards apart");
  });
});

describe("card-paid subscriptions by person, collector to dashboard on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  const ADMIN = "alex@example.com";
  const MEMBER = "sam@example.com";
  let db: Db;
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  const cookies: Record<string, string> = {};
  const collectLogs: Json[] = [];
  let out: LogOutputs;

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    out = new LogOutputs(() => {});
    await collectOnce({ config: parseConfig(YAML), db, env: ENV, now: new Date("2026-12-21T18:00:00Z"), fetchImpl: fakeBrex(TXS), log: (m) => collectLogs.push(m), outputs: out, notion: null });
    // Claude Code's own per-person usage (the vendor's per-user source for the claude.ai Team plan).
    await db.query("insert into reported_usage (connector, day, person, model, metric, type, value) values ('claude-code', '2026-12-08', 'dana@example.com', 'claude-opus-4-5', 'cost', '', 120)");
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: URL_!, yaml: YAML, authorizedUsers: [ADMIN, MEMBER], authorizedAdmins: [ADMIN] });
    for (const who of [ADMIN, MEMBER]) cookies[who] = await signIn(a, issuer, who);
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await db?.end();
  });

  const page = async (who: string, service: string) => {
    const res = await fetch(`${a.url}/service?id=${service}&month=2026-12`, { redirect: "manual", headers: { cookie: cookies[who] } });
    return { status: res.status, body: await res.text() };
  };

  it("(a) an admin's drill-down of a card-paid subscription has a by-person card: each holder, their cards, their line items", async () => {
    const p = await page(ADMIN, "perplexity");
    assert.equal(p.status, 200);
    const s = section(p.body, "people");
    assert.ok(s, "a By person card on the Perplexity page");
    assert.match(s, /data-holder="Alice Example"/);
    assert.match(s, /data-holder-total="250.00"/);
    // The plan and the credits stay two lines under the person and card.
    assert.match(s, /data-item="Max plan"[^>]*data-total="200.00"/);
    assert.match(s, /data-item="API credits"[^>]*data-total="50.00"/);
  });

  it("(c) the two ChatGPT teams, paid on two cards, are two rows, not one merged line", async () => {
    const s = section((await page(ADMIN, "openai-subscriptions")).body, "people");
    assert.ok(s, "a By person card on the ChatGPT page");
    assert.match(s, /data-card="ChatGPT Autoload Team One ••7301"[^>]*data-total="442.00"/);
    assert.match(s, /data-card="ChatGPT Autoload Team Two ••7302"[^>]*data-total="773.50"/);
    assert.match(s, /data-holder="Alice Example"/);
    assert.match(s, /data-holder="Bob Example"/);
  });

  it("(b) X Corp paid features are counted in xAI subscriptions, per person; the X API subscription stays excluded; GROK XAI stays the xAI API", async () => {
    const r = await db.query<{ service_id: string; n: number; total: string }>("select service_id, count(*)::int as n, sum(amount)::numeric(10,2)::text as total from card_charge group by 1 order by 1");
    const by = Object.fromEntries(r.rows.map((x) => [x.service_id, [x.n, x.total]]));
    assert.deepEqual(by["xai-subscriptions"], [2, "48.00"]);
    assert.deepEqual(by["xai"], [1, "60.00"]);
    const held = await db.query<{ merchant: string; reason: string }>("select merchant, reason from held_charge order by merchant");
    assert.deepEqual(held.rows.map((h) => [h.merchant, h.reason]), [["X SUBSCRIPTION", "social media"]]);
    const s = section((await page(ADMIN, "xai-subscriptions")).body, "people");
    assert.ok(s, "a By person card on the xAI subscriptions page");
    assert.match(s, /data-holder="Alice Example"/);
    assert.match(s, /data-holder="Carol Example"/);
  });

  it("the claude.ai Team page keeps Claude Code by person (the vendor's per-user data) and gets no cardholder card", async () => {
    const p = await page(ADMIN, "anthropic-subscriptions");
    assert.equal(p.status, 200);
    assert.match(p.body, /Claude Code by person → model/);
    assert.match(p.body, /data-person="dana@example.com"/);
    assert.equal(section(p.body, "people"), null, "no cardholder breakdown where the vendor's own per-person data exists");
  });

  it("privacy: a member sees no person, card or digits on any of these pages", async () => {
    for (const svc of ["perplexity", "openai-subscriptions", "xai-subscriptions", "anthropic-subscriptions"]) {
      const m = await page(MEMBER, svc);
      assert.equal(m.status, 200, svc);
      for (const w of [...NAMES, ...CARD_WORDS, "dana@example.com"]) assert.ok(!m.body.includes(w), `${svc}: a member's page has no ${w}`);
    }
  });

  it("privacy: no cardholder name, card nickname or card's last four goes to Slack (alerts, digest) or into any log line, collector or web", async () => {
    // Every page once more as an admin, so the web logs of the by-person card are in a.logs.
    for (const svc of ["perplexity", "openai-subscriptions", "xai-subscriptions"]) await page(ADMIN, svc);
    const outbound = out.messages.map((m) => m.text).join("\n");
    const logs = JSON.stringify([...collectLogs, ...a.logs]);
    assert.ok(outbound.length > 0, "the collect sent its Slack messages (alerts, digest): the check below reads something");
    for (const w of [...NAMES, ...CARD_WORDS]) {
      assert.ok(!outbound.includes(w), `no Slack message names ${w}`);
      assert.ok(!logs.includes(w), `no log line names ${w}`);
    }
    assert.ok(a.logs.some((l) => l.event === "web_card_people"), "the by-person card is logged, with counts only");
  });

  it("By person counts only the service's own spend source: another card connector's rows on the same service (a disabled one never removes them) stay out", async () => {
    await db.query(
      `insert into card_charge (connector, external_id, service_id, day, amount, card, card_last4, cardholder, item)
       values ('old-cards', 'r1', 'perplexity', '2026-12-06', 999, 'Dana card', '7309', 'Dana Example', 'Max plan')`,
    );
    try {
      const s = section((await page(ADMIN, "perplexity")).body, "people");
      assert.ok(s, "a By person card on the Perplexity page");
      assert.match(s, /data-holder="Alice Example" data-holder-total="250.00"/);
      assert.ok(!s.includes("Dana Example"), "the other connector's holder is not listed");
      assert.ok(!s.includes("7309"), "nor its card");
    } finally {
      await db.query("delete from card_charge where connector = 'old-cards'");
    }
  });
});
