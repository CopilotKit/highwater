/**
 * Card and cardholder data never leaves the dashboard. Through the collector on Postgres: a Brex decline, a card near its
 * limit and a card paying an account highwater cannot see open alerts, and every Slack message and every Notion request
 * the run builds names the problem by type, vendor and level, with a link to the dashboard's alerts page, and holds no
 * card last four, card name or cardholder. The dashboard (admin only) still shows them. Synthetic data only.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import type { NotionApi } from "../src/notion-http.ts";
import { alertProperties, notionAlertId, upsertAlerts } from "../src/outputs/notion.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { loadAlerts, saveAlert } from "../src/spend/alert-store.ts";
import type { AlertRow } from "../src/spend/alerts.ts";
import { alertLink, alertScopeLabel, alertSummary, alertText, alertTitle } from "../src/spend/messages.ts";
import { collectOnce } from "../src/spend/run.ts";
import { Level, type FetchLike } from "../src/types.ts";
import { fixture, keysFrom, refuseUnlessTestDatabase } from "./helpers.ts";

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
outputs:
  slack: { channels: { a: { webhook_env: TEST_SLACK } } }
  notion: { alerts_database_id: 0123456789abcdef0123456789abcdef, spend_page_id: page-spend }
web: { public_url: https://spend.example.com }
`);
const ENV = { TEST_OPENROUTER: "or-mgmt-placeholder", TEST_BREX: "placeholder", TEST_SLACK: "https://hooks.example.invalid/x", NOTION_TOKEN: "placeholder", DATABASE_URL: "unused" };

/** The synthetic card and its holder: none of these may appear in anything sent. */
const CARD = { last4: "7319", name: "Zephyr Labs Card", holder: "Quinn Synthetic" };
const SECRETS = [CARD.last4, CARD.name, CARD.holder, "Quinn", "Synthetic"];
const LINK = "https://spend.example.com/alerts";
const ALERTS_PAGE = new URL(LINK);

/** Asserts `url` is the dashboard's alerts page (a "#section" is allowed), compared parsed so no other host or path passes. */
function assertAlertsPage(url: string | undefined, msg: string): void {
  assert.ok(url, msg);
  const u = new URL(url);
  assert.equal(u.origin, ALERTS_PAGE.origin, msg);
  assert.equal(u.pathname, ALERTS_PAGE.pathname, msg);
  assert.equal(u.search, "", msg);
}

/** The URL on a Slack post's "Dashboard: " line. */
const slackDashboardUrl = (t: string): string | undefined => /^Dashboard: (\S+)$/m.exec(t)?.[1];

/** Every link URL (rich text `link.url`) in a Notion request body or properties. */
function notionLinkUrls(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(notionLinkUrls);
  if (!v || typeof v !== "object") return [];
  const o = v as Record<string, unknown>;
  const link = o.link as { url?: unknown } | undefined;
  return [...(typeof link?.url === "string" ? [link.url] : []), ...Object.values(o).flatMap(notionLinkUrls)];
}

const tx = (id: string, card: string, cents: number, day: string) => ({ id, card_id: card, description: "OpenRouter", amount: { amount: cents, currency: "USD" }, posted_at_date: day, type: "PURCHASE", merchant: { raw_descriptor: "OPENROUTER, INC", mcc: "5734" } });
const DECLINE = {
  id: "exp_decline_1",
  purchased_at: "2026-12-12T15:00:00Z",
  payment_status: "DECLINED",
  merchant: { raw_descriptor: `ACME CLOUD ORDER 4417 CARD ${CARD.last4}`, mcc: "5734" },
  purchased_amount: { amount: 25000, currency: "USD" },
  payment: { paymentInstrument: { type: "CARD", id: "card_z" }, status_reason: "EXCEEDED_BUDGET_LIMIT" },
};

/** OpenRouter ($4,000 of credits bought, card 1111) and Brex: the synthetic card near its limit, its holder, two buys for another account and a decline. */
const fake = fakeWith([DECLINE]);
function fakeWith(expenses: Json[]): FetchLike {
  return async (url) => {
    const u = new URL(url);
    let body: unknown = null;
    if (u.pathname === "/api/v1/keys") body = keysFrom(u, fixture("openrouter-keys.json"));
    if (u.pathname === "/api/v1/credits") body = { data: { total_credits: 4000, total_usage: 1287.64 } };
    if (u.pathname === "/api/v1/analytics/query") body = { data: { data: [], metadata: { query_time_ms: 1, row_count: 0, truncated: false } } };
    if (u.pathname === "/v2/cards") body = { items: [{ id: "card_ours", card_name: "AI APIs", last_four: "1111", status: "ACTIVE", owner: { type: "USER", user_id: "u1" } }, { id: "card_z", card_name: CARD.name, last_four: CARD.last4, status: "ACTIVE", owner: { type: "USER", user_id: "u_z" }, spend_controls: { spend_limit: { amount: 100000, currency: "USD" }, spend_available: { amount: 2000, currency: "USD" } } }], next_cursor: null };
    if (u.pathname === "/v2/users") body = { items: [{ id: "u1", first_name: "Alex", last_name: "Admin" }, { id: "u_z", first_name: "Quinn", last_name: "Synthetic" }], next_cursor: null };
    if (u.pathname === "/v2/transactions/card/primary") body = { items: [tx("ours1", "card_ours", 158250, "2026-11-11"), tx("ours2", "card_ours", 263800, "2026-12-02"), tx("z1", "card_z", 31842, "2026-10-30"), tx("z2", "card_z", 120327, "2026-11-12")], next_cursor: null };
    if (u.pathname === "/v1/expenses") body = { items: expenses, next_cursor: null };
    return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
  };
}

/** A Notion client that sends nothing: it keeps each request and answers as an empty database would. */
function captureNotion(): NotionApi & { calls: { op: string; path: string; body: unknown }[] } {
  const calls: { op: string; path: string; body: unknown }[] = [];
  let n = 0;
  return {
    calls,
    async call(op, _method, path, body) {
      calls.push({ op, path, body });
      if (op === "query") return { results: [] };
      if (op === "create") return { id: `page-${++n}` };
      if (op === "children") return { results: [], has_more: false };
      if (op === "append") return { results: [{ id: `block-${++n}` }] };
      return {};
    },
  };
}

const leaks = (s: string) => SECRETS.filter((x) => s.includes(x));

describe("card and holder data in Slack and Notion", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("sends no card last four, card name or holder, and links every alert to the dashboard", async () => {
    const out = new LogOutputs(() => {});
    const notion = captureNotion();
    await collectOnce({ config: CONFIG, db, env: ENV, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: fake, log: () => {}, outputs: out, notion });

    // The three card alerts opened, and the dashboard still has the card and holder (admin only there).
    const alerts = await loadAlerts(db);
    const checks = alerts.map((a) => a.check).sort();
    for (const c of ["card_limit", "payment_failed", "unseen_account"]) assert.ok(checks.includes(c), `${c} opened: ${checks.join(", ")}`);
    const payment = alerts.find((a) => a.check === "payment_failed")!;
    assert.equal(payment.evidence.cardLast4, CARD.last4);
    assert.equal(payment.evidence.cardholder, CARD.holder);

    // Slack: one post per alert, each with no card data and a link to the alerts page.
    const posts = out.messages.map((m) => m.text);
    const alertPosts = posts.filter((t) => /^\*(WARN|URGENT|CRITICAL)\*/.test(t));
    assert.equal(alertPosts.length, 3, posts.join("\n---\n"));
    for (const t of posts) assert.deepEqual(leaks(t), [], `Slack text holds card data:\n${t}`);
    for (const t of alertPosts) assertAlertsPage(slackDashboardUrl(t), `no dashboard link:\n${t}`);
    const pay = alertPosts.find((t) => t.includes("Payment problem"))!;
    assert.match(pay, /OpenRouter|ACME/, "names the vendor or merchant");
    assert.match(pay, /card budget limit reached/, "keeps the reason");

    // Notion: every request body (alert rows and the spend page), with a link on each alert row.
    assert.ok(notion.calls.length > 0, "Notion was written");
    for (const c of notion.calls) assert.deepEqual(leaks(JSON.stringify(c.body ?? null)), [], `Notion ${c.op} ${c.path} holds card data:\n${JSON.stringify(c.body)}`);
    const rows = notion.calls.filter((c) => c.op === "create" && c.path === "/pages");
    assert.equal(rows.length, alerts.length);
    for (const r of rows) {
      const urls = notionLinkUrls(r.body);
      assert.equal(urls.length, 1, `Notion row has one dashboard link:\n${JSON.stringify(r.body)}`);
      assertAlertsPage(urls[0], `Notion row has no dashboard link:\n${JSON.stringify(r.body)}`);
    }
  });

  it("a descriptor that is only card digits, and a stored text naming a card some other way, reach neither Slack nor Notion", async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    // A stored payment alert whose words name a card by "card ending" and whose evidence names no card: an alert
    // stored by an earlier release. Its event is gone, so this run closes it and writes its Notion row.
    const legacy: AlertRow = {
      id: null, alertKey: "payment_failed|payment:billing-mail:m9|2026-12-10", check: "payment_failed", scopeKey: "payment:billing-mail:m9", scopeLabel: "Vercel payment",
      level: Level.CRITICAL, peakLevel: Level.CRITICAL, sentLevel: Level.OK, state: "open", openedOn: "2026-12-10", lastFlaggedOn: "2026-12-11", closedOn: null, closeReason: null,
      actionOn: null, actionBy: null, owner: null, notionPageId: null, lastSentDay: null,
      evidence: { text: "Vercel: past due $20.00. Your card ending 0000 was declined", vendor: "Vercel", type: "past_due", amount: 20 },
    };
    await saveAlert(db, legacy);
    // A Brex decline whose raw descriptor is only the card's digits: cleanDescriptor leaves nothing of it.
    const bare = { ...DECLINE, id: "exp_decline_bare", merchant: { raw_descriptor: `*${CARD.last4}`, mcc: "5734" } };
    const out = new LogOutputs(() => {});
    const notion = captureNotion();
    await collectOnce({ config: CONFIG, db, env: ENV, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: fakeWith([bare]), log: () => {}, outputs: out, notion });

    const alerts = await loadAlerts(db);
    const pay = alerts.find((a) => a.check === "payment_failed" && a.state === "open")!;
    assert.ok(pay, "the bare decline opened an alert");
    const sent = [...out.messages.map((m) => m.text), ...notion.calls.map((c) => JSON.stringify(c.body ?? null))];
    assert.ok(out.messages.some((m) => m.text.includes("Payment problem")), out.messages.map((m) => m.text).join("\n---\n"));
    assert.ok(notion.calls.some((c) => JSON.stringify(c.body ?? null).includes("Vercel")), "the stored alert's Notion row was written");
    for (const s of sent) {
      assert.deepEqual(leaks(s), [], `card data sent:\n${s}`);
      assert.ok(!s.includes("0000"), `"card ending" digits sent:\n${s}`);
    }
  });
});

describe("card alerts stored before redaction", () => {
  const base = { id: 41, level: Level.CRITICAL, openedOn: "2026-12-10" };
  const LEGACY: (Pick<AlertRow, "id" | "alertKey" | "check" | "scopeKey" | "scopeLabel" | "evidence" | "openedOn" | "level">)[] = [
    {
      ...base,
      alertKey: "payment_failed|payment:brex:decline:exp_1|2026-12-10",
      check: "payment_failed",
      scopeKey: "payment:brex:decline:exp_1",
      scopeLabel: "ACME payment",
      evidence: { text: `ACME: declined $250.00 (card budget limit reached) on card ••${CARD.last4} "${CARD.name}" (${CARD.holder}). "card declined at ACME ${CARD.last4}"`, vendor: "ACME", type: "declined", amount: 250, attempted: true, reason: "card budget limit reached", card: CARD.name, cardLast4: CARD.last4, cardholder: CARD.holder },
    },
    {
      ...base,
      alertKey: "payment_failed|payment:billing-mail:m1|2026-12-10",
      check: "payment_failed",
      scopeKey: "payment:billing-mail:m1",
      scopeLabel: "Vercel payment",
      evidence: { text: `Vercel: past due $20.00. "Your card ending ${CARD.last4} was declined"`, vendor: "Vercel", type: "past_due", amount: 20 },
    },
    { ...base, alertKey: "card_limit|card:brex:card_z|2026-12-10", check: "card_limit", scopeKey: "card:brex:card_z", scopeLabel: `card ${CARD.name}`, evidence: { text: `card ${CARD.name} has used 98% of its $1,000 limit ($20 left)`, limit: 1000, available: 20, used: 0.98 } },
    {
      ...base,
      alertKey: `unseen_account|unseen:openrouter:${CARD.last4}|2026-10-30`,
      check: "unseen_account",
      scopeKey: `unseen:openrouter:${CARD.last4}`,
      scopeLabel: `OpenRouter · card ••${CARD.last4}`,
      evidence: { text: `Card ••${CARD.last4} ("${CARD.name}", ${CARD.holder}) bought $1.00 of OpenRouter credits`, vendor: "OpenRouter", card: CARD.name, cardLast4: CARD.last4, cardholder: CARD.holder, total: 1, since: "2026-10-30", charges: [], title: "Credits bought for an OpenRouter account we don't monitor" },
    },
  ];

  it("gives Slack and Notion no card, holder or quoted descriptor, from the stored words or label", () => {
    for (const r of LEGACY) {
      const row = { ...r, state: "open", lastFlaggedOn: "2026-12-12", peakLevel: r.level, sentLevel: r.level, closedOn: null, closeReason: null, actionOn: null, actionBy: null, owner: null, notionPageId: null } as AlertRow;
      const out = [alertTitle(row), alertText(row), alertScopeLabel(row), alertSummary(row), JSON.stringify(alertProperties(row, alertSummary(row), true, (d) => d, LINK))];
      for (const s of out) assert.deepEqual(leaks(s), [], `${r.check}: ${s}`);
      assert.ok(!alertText(row).includes('"'), `no quoted descriptor: ${alertText(row)}`);
      assert.deepEqual(notionLinkUrls(alertProperties(row, alertSummary(row), true, (d) => d, LINK)), [LINK]);
    }
    // Rebuilt from the evidence, with the amount the merchant tried, as the live text says it (evaluate.ts paymentText).
    assert.equal(alertText(LEGACY[0] as AlertRow), "ACME: declined $250.00 (card budget limit reached)");
    assert.equal(alertText(LEGACY[1] as AlertRow), "Vercel: past due $20.00");
    assert.equal(alertText(LEGACY[2] as AlertRow), "a brex card has used 98% of its $1,000 limit ($20 left)");
    assert.equal(notionAlertId(LEGACY[3] as AlertRow), "unseen_account|unseen:openrouter:alert-41|2026-12-10");
  });

  it("names a card in no other way: stored words with \"card ending\" and no card in the evidence, a vendor that is card digits", () => {
    const row = (evidence: Record<string, unknown>, scopeKey = "payment:billing-mail:m2"): AlertRow =>
      ({ id: 42, alertKey: `payment_failed|${scopeKey}|2026-12-10`, check: "payment_failed", scopeKey, scopeLabel: "x", evidence, level: Level.CRITICAL, peakLevel: Level.CRITICAL, sentLevel: Level.OK, state: "open", openedOn: "2026-12-10", lastFlaggedOn: "2026-12-12", closedOn: null, closeReason: null, actionOn: null, actionBy: null, owner: null, notionPageId: null, lastSentDay: null });
    const ending = row({ text: "Vercel: past due $20.00. Your card ending 0000 was declined", vendor: "Vercel", type: "past_due", amount: 20 });
    assert.equal(alertText(ending), "Vercel: past due $20.00");
    const bare = row({ text: `*${CARD.last4}: declined $250.00`, vendor: `*${CARD.last4}`, type: "declined", amount: 250, attempted: true, reason: `card ${CARD.last4} frozen` }, "payment:brex:decline:exp_2");
    for (const s of [alertText(bare), alertTitle(bare), alertScopeLabel(bare), alertSummary(bare)]) assert.ok(!s.includes(CARD.last4), s);
    assert.equal(alertText(bare), "a vendor: declined $250.00 (card frozen)");
    // A stored title is not read either: the title is rebuilt from the evidence's vendor.
    const titled = { ...(LEGACY[3] as AlertRow), evidence: { ...LEGACY[3].evidence, title: `Credits bought on card ••${CARD.last4}` } };
    assert.equal(alertTitle(titled), "Credits bought for an OpenRouter account we don't monitor");
  });

  it("finds an unseen alert's Notion row stored under its old Alert ID (the card's last four) and rewrites it, with no duplicate", async () => {
    const legacy = LEGACY[3];
    const row = { ...legacy, state: "open", lastFlaggedOn: "2026-12-12", peakLevel: legacy.level, sentLevel: legacy.level, closedOn: null, closeReason: null, actionOn: null, actionBy: null, owner: null, notionPageId: null } as AlertRow;
    const calls: { op: string; path: string; body: unknown }[] = [];
    const api: NotionApi = {
      async call(op, _method, path, body) {
        calls.push({ op, path, body });
        // The old row answers only the query by the key's card-free ends; another card's old row comes back too and is not taken.
        const and = (body as { filter?: { and?: unknown[] } } | undefined)?.filter?.and;
        const idCell = (id: string) => ({ "Alert ID": { rich_text: [{ plain_text: id }] } });
        if (op === "query") return { results: and ? [{ id: "page-other", properties: idCell("unseen_account|unseen:openrouter:9999|2026-12-10") }, { id: "page-old", properties: idCell(legacy.alertKey) }] : [] };
        if (op === "create") return { id: "page-new" };
        return {};
      },
    };
    const res = await upsertAlerts(api, "db", [{ alert: row, summary: alertSummary(row), link: LINK }], () => false, (d) => d);
    assert.deepEqual([res.created, res.updated], [0, 1], JSON.stringify(calls));
    assert.equal(res.pageIds.get(row.alertKey), "page-old");
    const update = calls.find((c) => c.op === "update")!;
    assert.equal(update.path, "/pages/page-old");
    assert.deepEqual(leaks(JSON.stringify(update.body)), [], JSON.stringify(update.body));
    assert.ok(JSON.stringify(update.body).includes("unseen_account|unseen:openrouter:alert-41|2026-12-10"), "the row now has the card-free Alert ID");
    // No request to Notion names the card, the queries included.
    for (const c of calls) assert.deepEqual(leaks(JSON.stringify(c.body ?? null)), [], `${c.op}: ${JSON.stringify(c.body)}`);
  });

  it("links each alert to its section of the dashboard's alerts page", () => {
    const at = (dashboard_url: string | null, public_url: string | null = null) => ({ ...CONFIG, outputs: { ...CONFIG.outputs, dashboard_url }, web: { ...CONFIG.web, public_url } });
    assert.equal(alertLink(at(null, "https://spend.example.com"), { check: "unseen_account" }), "https://spend.example.com/alerts#unseen");
    assert.equal(alertLink(at("https://dash.example.com/", "https://spend.example.com"), { check: "payment_failed" }), "https://dash.example.com/alerts");
    assert.equal(alertLink(at(null, null), { check: "spike" }), null);
  });
});
