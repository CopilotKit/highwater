/**
 * The digest's own lines: what closed (never a quiet close: merged into the problem's one alert, or aged out with no
 * new attempt), and the dashboard link (an empty `dashboard_url` falls back to `web.public_url`, as alert links do).
 * The merge case runs the collector on Postgres with a fake Brex and captured Slack. Synthetic data only.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { loadAlerts, markSent, saveAlert } from "../src/spend/alert-store.ts";
import { PAYMENT_AGED_OUT, PAYMENT_CHECKS_OFF, PAYMENT_MERGED, type AlertRow } from "../src/spend/alerts.ts";
import { dashboardLink, digestNoticeLines, formatDigest, type MessageContext } from "../src/spend/messages.ts";
import { collectOnce } from "../src/spend/run.ts";
import { buildSeries } from "../src/spend/series.ts";
import { Level, type FetchLike } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

type Json = Record<string, unknown>;
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const CONFIG = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-11-01 }
connectors:
  brex: { type: brex, auth: { token_env: TEST_BREX } }
alerts: { default_route: a }
outputs:
  slack: { channels: { a: { webhook_env: TEST_SLACK } } }
web: { public_url: https://spend.example.com/ }
`);
const ENV = { TEST_BREX: "placeholder", TEST_SLACK: "https://hooks.example.invalid/x" };

/** Brex: one synthetic card ("0000") and one decline by ACME CLOUD on it. */
const fake: FetchLike = async (url) => {
  const u = new URL(url);
  let body: unknown = null;
  if (u.pathname === "/v2/cards") body = { items: [{ id: "card_s", card_name: "Synthetic", last_four: "0000", status: "ACTIVE", owner: { type: "USER", user_id: "u_s" } }], next_cursor: null };
  if (u.pathname === "/v2/users") body = { items: [{ id: "u_s", first_name: "Sam", last_name: "Synthetic" }], next_cursor: null };
  if (u.pathname === "/v2/transactions/card/primary") body = { items: [], next_cursor: null };
  if (u.pathname === "/v1/expenses") {
    body = {
      items: [{ id: "exp_new", purchased_at: "2026-12-12T15:00:00Z", payment_status: "DECLINED", merchant: { raw_descriptor: "ACME CLOUD", mcc: "5734" }, purchased_amount: { amount: 25000, currency: "USD" }, payment: { paymentInstrument: { type: "CARD", id: "card_s" }, status_reason: "EXCEEDED_BUDGET_LIMIT" } }],
      next_cursor: null,
    };
  }
  return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
};

const row = (over: Partial<AlertRow>): AlertRow => ({
  id: null, alertKey: "k", check: "payment_failed", scopeKey: "payment:brex:decline:x", scopeLabel: "ACME CLOUD payment", level: Level.CRITICAL, peakLevel: Level.CRITICAL, sentLevel: Level.OK, state: "open",
  openedOn: "2026-12-08", lastFlaggedOn: "2026-12-11", closedOn: null, closeReason: null, actionOn: null, actionBy: null, owner: null, notionPageId: null, lastSentDay: null,
  evidence: { vendor: "ACME CLOUD", type: "declined", cardLast4: "0000", amount: 250, attempted: true }, ...over,
});

describe("digest: what closed", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => db?.end());

  it("a merge run: the second alert of one payment problem merges quietly and the digest does not call it closed", async () => {
    // Two alerts opened per event by an earlier release, for one problem (ACME CLOUD on card 0000): the announced one carries it.
    const carrier = await saveAlert(db, row({ alertKey: "payment_failed|payment:brex:decline:exp_old1|2026-12-08", scopeKey: "payment:brex:decline:exp_old1" }));
    await markSent(db, carrier, Level.CRITICAL, "2026-12-08", new Date("2026-12-08T17:00:00Z"));
    await saveAlert(db, row({ alertKey: "payment_failed|payment:brex:decline:exp_old2|2026-12-09", scopeKey: "payment:brex:decline:exp_old2", openedOn: "2026-12-09" }));

    const out = new LogOutputs(() => {});
    await collectOnce({ config: CONFIG, db, env: ENV, now: new Date("2026-12-12T21:00:00Z"), fetchImpl: fake, log: () => {}, outputs: out, notion: null });

    const alerts = await loadAlerts(db);
    const merged = alerts.find((a) => a.scopeKey === "payment:brex:decline:exp_old2")!;
    assert.equal(merged.state, "closed");
    assert.equal(merged.closeReason, PAYMENT_MERGED);
    assert.equal(alerts.find((a) => a.id === carrier)!.state, "open", "the problem is still open under its one alert");
    const digest = out.messages.map((m) => m.text).find((t) => t.startsWith("*Spend digest*"));
    assert.ok(digest, out.messages.map((m) => m.text).join("\n---\n"));
    assert.doesNotMatch(digest, /Closed since yesterday/, digest);
  });
});

describe("digest: quiet closes and the dashboard link", () => {
  const ctx = (config = CONFIG): MessageContext => ({ config, set: buildSeries(config, [], [], [], "2026-12-12"), todayVendor: "2026-12-12", now: new Date("2026-12-12T16:00:00Z") });

  it("lists a close that says it was fixed, never one merged, aged out, or closed because payment checks are off", () => {
    // Each announced and noticed by a run an hour before the digest: only the close that says it was fixed is listed.
    const closed = { state: "closed" as const, closedOn: "2026-12-12", sentLevel: Level.CRITICAL, noticedAt: new Date("2026-12-12T15:00:00Z") };
    const alerts = [
      row({ id: 1, ...closed, closeReason: PAYMENT_MERGED }),
      row({ id: 2, ...closed, closeReason: PAYMENT_AGED_OUT, evidence: { vendor: "Old Hosting", type: "failed" } }),
      row({ id: 4, ...closed, closeReason: PAYMENT_CHECKS_OFF, evidence: { vendor: "Other Hosting", type: "failed" } }),
      row({ id: 3, ...closed, check: "spike", scopeLabel: "Vendor three", closeReason: "corrected by vendor", evidence: {} }),
    ];
    assert.deepEqual(digestNoticeLines({ ctx: ctx(), alerts }), ["Closed since yesterday: Spike: Vendor three"]);
  });

  it("an empty dashboard_url falls back to web.public_url, without the trailing slash, as alert links do", () => {
    const config = { ...CONFIG, outputs: { ...CONFIG.outputs, dashboard_url: "" } };
    assert.equal(dashboardLink(config), "https://spend.example.com");
    assert.equal(formatDigest({ ctx: ctx(config), alerts: [], runs: new Map(), localDate: "2026-12-12" }).split("\n").at(-1), "Dashboard: https://spend.example.com");
    assert.equal(dashboardLink({ ...config, web: { ...config.web, public_url: null } }), null);
  });
});
