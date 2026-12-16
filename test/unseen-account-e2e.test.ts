/**
 * "Paying an account we can't see" end to end on Postgres: Brex charges and OpenRouter's credits bought to date go
 * through the collector (raw store, derive, card_charge, account_payment), the check opens one WARN alert per vendor and
 * card and posts it once, and the alerts page shows it under its own heading with the card and holder for admins only.
 * Uses only the collector, the alert store and the web app, so it runs (and fails) on code without the check.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { loadAlerts, saveAlert } from "../src/spend/alert-store.ts";
import { collectOnce } from "../src/spend/run.ts";
import { isoDay } from "../src/time.ts";
import type { FetchLike } from "../src/types.ts";
import { Level } from "../src/types.ts";
import { DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { fixture, keysFrom, refuseUnlessTestDatabase } from "./helpers.ts";
import { app, fakeIssuer, signIn, type FakeIssuer } from "./web-helpers.ts";

type Json = Record<string, unknown>;
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const CONFIG = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-10-01 }
connectors:
  openrouter: { type: openrouter, auth: { management_key_env: TEST_OPENROUTER } }
  brex:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants:
      - { match: "^openrouter", service: openrouter, items: [{ match: ".", name: Credits }] }
services:
  openrouter: { name: OpenRouter, category: ai-api, cost_type: metered, primary_connector: openrouter, check_kinds: [key] }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);
const ENV = { TEST_OPENROUTER: "or-mgmt-placeholder", TEST_BREX: "placeholder", TEST_SLACK: "https://hooks.example.invalid/x", DATABASE_URL: "unused" };

const tx = (id: string, card: string, cents: number, day: string) => ({ id, card_id: card, description: "OpenRouter", amount: { amount: cents, currency: "USD" }, posted_at_date: day, type: "PURCHASE", merchant: { raw_descriptor: "OPENROUTER, INC", mcc: "5734" } });

/** OpenRouter (keys, analytics, $3,000 of credits bought) and Brex (two cards, their holders, `txs`). */
function fake(txs: Json[]): FetchLike {
  return async (url) => {
    const u = new URL(url);
    let body: unknown = null;
    if (u.pathname === "/api/v1/keys") body = keysFrom(u, fixture("openrouter-keys.json"));
    if (u.pathname === "/api/v1/credits") body = { data: { total_credits: 4000, total_usage: 1287.64 } };
    if (u.pathname === "/api/v1/analytics/query") body = { data: { data: [], metadata: { query_time_ms: 1, row_count: 0, truncated: false } } };
    if (u.pathname === "/v2/cards")
      body = {
        items: [
          { id: "card_ours", card_name: "AI APIs", last_four: "1111", status: "ACTIVE", owner: { type: "USER", user_id: "u1" } },
          { id: "card_other", card_name: "Learning", last_four: "2222", status: "ACTIVE", owner: { type: "USER", user_id: "u2" } },
        ],
        next_cursor: null,
      };
    if (u.pathname === "/v2/users") body = { items: [{ id: "u1", first_name: "Alex", last_name: "Admin" }, { id: "u2", first_name: "Pat", last_name: "Example" }], next_cursor: null };
    if (u.pathname === "/v2/transactions/card/primary") body = { items: txs, next_cursor: null };
    if (u.pathname === "/v1/expenses") body = { items: [], next_cursor: null };
    return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
  };
}

/** Our org's two credit buys ($1,500 and $2,500 plus the fee) on card 1111; two buys for another account on card 2222. */
const TXS = [tx("ours1", "card_ours", 158250, "2026-11-11"), tx("ours2", "card_ours", 263800, "2026-12-02"), tx("other1", "card_other", 31842, "2026-10-30"), tx("other2", "card_other", 120327, "2026-11-12")];
const WORDS = 'Card ••2222 ("Learning", Pat Example) bought $1,521.69 of OpenRouter credits since Oct 30 that never showed up in the OpenRouter account highwater watches. So those credits went to a different OpenRouter account, such as a personal one. Find out whose account it is, then either connect it to highwater or stop paying for it with this card.';
const REDACTED = WORDS.replace('Card ••2222 ("Learning", Pat Example)', "A card (card and holder shown to admins only)");
const TITLE = "Credits bought for an OpenRouter account we don't monitor";

describe("paying an account we can't see, through the collector on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("opens one WARN alert for the card paying the other account, posts it once in the agreed words, and updates it as charges arrive", async () => {
    const out1 = new LogOutputs(() => {});
    const logs: Json[] = [];
    await collectOnce({ config: CONFIG, db, env: ENV, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: fake(TXS), log: (m) => logs.push(m), outputs: out1, notion: null });
    const unseen = (await loadAlerts(db)).filter((a) => a.check === "unseen_account");
    assert.deepEqual(unseen.map((a) => [a.scopeKey, a.level, a.state]), [["unseen:openrouter:2222", Level.WARN, "open"]], "one alert, for card 2222 only: card 1111's buys are the account's credits");
    // Stored and posted: the redacted words. The card and holder stay in the evidence, for the alerts page's admins.
    assert.equal(unseen[0].evidence.text, REDACTED);
    assert.deepEqual([unseen[0].evidence.cardLast4, unseen[0].evidence.cardholder], ["2222", "Pat Example"]);
    const posts = out1.messages.filter((m) => m.text.startsWith(`*WARN* ${TITLE}`));
    assert.equal(posts.length, 1);
    assert.ok(posts[0].text.startsWith(`*WARN* ${TITLE}\n${REDACTED}`), posts[0].text);
    assert.deepEqual(posts[0].channels, ["a"]);

    // A third charge on the same card a day later: the same alert, its total and charges updated, no second post.
    const out2 = new LogOutputs(() => {});
    await collectOnce({ config: CONFIG, db, env: ENV, now: new Date("2026-12-13T21:00:00Z"), force: true, fetchImpl: fake([...TXS, tx("other3", "card_other", 5000, "2026-12-09")]), log: (m) => logs.push(m), outputs: out2, notion: null });
    const after2 = (await loadAlerts(db)).filter((a) => a.check === "unseen_account");
    assert.equal(after2.length, 1);
    assert.equal(after2[0].alertKey, unseen[0].alertKey);
    assert.equal(after2[0].evidence.total, 1571.69);
    assert.equal(out2.messages.filter((m) => m.text.startsWith(`*WARN* ${TITLE}`)).length, 0, "an update is not a new post");
  });
});

describe("paying an account we can't see on the alerts page", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  const ADMIN = "alex@example.com";
  const MEMBER = "sam@example.com";
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let db: Db;
  const cookies: Record<string, string> = {};

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    const now = new Date();
    await seedDashboard(db, parseConfig(DASH_YAML), isoDay(now), now);
    // As the collector stores it (spend/unseen.ts): the redacted words, the vendor as scope label, the card and holder in the evidence only.
    const evidence = { vendor: "OpenRouter", service: "openrouter", card: "Learning", cardLast4: "2222", cardholder: "Pat Example", total: 1521.69, since: "2026-10-30", charges: [], paidFor: "credits", title: TITLE };
    await saveAlert(db, {
      id: null,
      alertKey: "unseen_account|unseen:openrouter:2222|2026-10-30",
      check: "unseen_account",
      scopeKey: "unseen:openrouter:2222",
      scopeLabel: "OpenRouter",
      level: Level.WARN,
      peakLevel: Level.WARN,
      sentLevel: Level.OK,
      state: "open",
      openedOn: "2026-10-30",
      lastFlaggedOn: isoDay(now),
      closedOn: null,
      closeReason: null,
      actionOn: null,
      actionBy: null,
      evidence: { text: REDACTED, ...evidence },
      owner: null,
      notionPageId: null,
      lastSentDay: null,
    });
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: URL_!, yaml: DASH_YAML, authorizedUsers: [ADMIN, MEMBER], authorizedAdmins: [ADMIN] });
    for (const who of [ADMIN, MEMBER]) cookies[who] = await signIn(a, issuer, who);
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await db?.end();
  });

  const alertsPage = async (who: string) => {
    const res = await fetch(`${a.url}/alerts`, { redirect: "manual", headers: { cookie: cookies[who] } });
    return { status: res.status, body: await res.text() };
  };

  it("everyone authorized sees the alert under its own heading; a non-admin sees no card and no holder", async () => {
    const m = await alertsPage(MEMBER);
    assert.equal(m.status, 200);
    assert.ok(m.body.includes("Paying an account we can&#39;t see") || m.body.includes("Paying an account we can't see"), "its own heading");
    assert.ok(m.body.includes("A card (card and holder shown to admins only) bought $1,521.69 of OpenRouter credits since Oct 30"), "the redacted words");
    for (const s of ["Pat Example", "2222", "Learning"]) assert.ok(!m.body.includes(s), `a non-admin's page has no ${s}`);
  });

  it("an admin sees the card and its holder", async () => {
    const x = await alertsPage(ADMIN);
    assert.equal(x.status, 200);
    for (const s of ["Pat Example", "••2222 (&quot;Learning&quot;, Pat Example)"]) assert.ok(x.body.includes(s), `an admin sees ${s}`);
  });

  it("a card decline in the payments table: the amount tried and the reason for everyone; its card and holder for admins only", async () => {
    const m = await alertsPage(MEMBER);
    for (const s of ["$30.94", "card budget limit reached"]) assert.ok(m.body.includes(s), `everyone sees ${s}`);
    for (const s of ["Robin Example", "4242", "Eng card"]) assert.ok(!m.body.includes(s), `a non-admin's page has no ${s}`);
    const x = await alertsPage(ADMIN);
    assert.ok(x.body.includes("••4242 &quot;Eng card&quot; (Robin Example)"), "an admin sees the card and holder");
  });
});
