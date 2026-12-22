/**
 * The finance reviewers' private digest of personal-looking card charges (personal-review.ts): a Slack DM to the
 * reviewers named in outputs.personal_review.reviewers, each charge with "Looks fine" and "Follow up" buttons, and the
 * signed endpoint those buttons call (POST /slack/actions). Names, cards and merchants go to the reviewers' DMs only:
 * never to a channel, Notion or the log.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig, type SpendConfig } from "../src/config/index.ts";
import type { BrexTransaction } from "../src/connectors/brex/index.ts";
import { toLedgerFacts, type CardInfo, type LedgerCharge } from "../src/connectors/spend-source/index.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { localToday } from "../src/local-day.ts";
import { SlackApi } from "../src/outputs/slack-api.ts";
import { makeOutputs } from "../src/outputs/sinks.ts";
import { flagDigestMessages, followUpDraft, SLACK_ACTIONS_PATH, slackActionsEndpoint, verifySlackSignature, type FlagItem, type SlackActionsHandler } from "../src/personal-review.ts";
import { collectOnce } from "../src/spend/run.ts";
import { addDays } from "../src/time.ts";
import type { FetchLike } from "../src/types.ts";
import { startWeb } from "../src/web.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/** Invented people and cards: what must never leave the reviewers' DMs. */
const HOLDER = "Ada Lovelace";
const LAST4 = "4242";
const MERCHANT = "CVS/PHARMACY #01234";
const REVIEWER = "finance@example.com";
const REVIEWER_ID = "U00000001";
const OTHER_ID = "U00000002";
const DM = "D00000001";
const SECRET = "placeholder-signing-secret-0123456789";
/** A synthetic Brex expense link (the Expenses API's dashboard_url). */
const BREX_URL = "https://dashboard.brex.com/expenses/expense_synthetic01";

const item = (over: Partial<FlagItem> = {}): FlagItem => ({ id: "t-cvs", day: "2026-12-20", merchant: MERCHANT, amount: 4.19, card: LAST4, cardLast4: LAST4, cardholder: HOLDER, detail: "drugstore (MCC 5912)", isNew: true, ...over });

describe("personal-looking charges in the collector's log", () => {
  it("P0: the classified counts carry how many personal-looking charges there were, never who holds the card", () => {
    const cards = new Map<string, CardInfo>([["card-ada", { name: LAST4, last4: LAST4, holder: HOLDER }]]);
    const charges: LedgerCharge[] = [{ id: "t1", kind: "usage", date: "2026-12-20", usd: { cents: 419 }, descriptor: MERCHANT, merchantName: "", mcc: "5912", cardId: "card-ada" }];
    const r = toLedgerFacts(charges, { merchants: [], exclude: [], personal: { rules: [{ label: "drugstore", mcc: ["5912"], match: null }], allow: [] } }, cards);
    assert.equal(r.counts.personal, 1);
    assert.ok(!JSON.stringify(r.counts).includes(HOLDER), JSON.stringify(r.counts));
  });
});

describe("the reviewers' digest and the drafted follow-up", () => {
  it("M1: each charge has its merchant, amount, date, cardholder, card, why and a dashboard link, with both buttons", () => {
    const [m] = flagDigestMessages([item()], "https://spend.example.com");
    const blocks = JSON.stringify(m.blocks);
    for (const s of [MERCHANT, "$4.19", "Dec 20", HOLDER, `••${LAST4}`, "drugstore (MCC 5912)", "https://spend.example.com/personal?month=2026-12"]) assert.ok(blocks.includes(s), `${s} in ${blocks}`);
    assert.ok(blocks.includes('"action_id":"flag_cleared"') && blocks.includes('"action_id":"flag_follow_up"'), blocks);
    assert.ok(blocks.includes('"text":"Looks fine"') && blocks.includes('"text":"Follow up"'), blocks);
    // The notification preview (text) names no one.
    for (const s of [MERCHANT, HOLDER, LAST4]) assert.ok(!m.text.includes(s), m.text);
  });

  it("M4: a charge with its Brex expense link has an 'Open in Brex' link to that exact expense; one without has none", () => {
    const brexUrl = "https://dashboard.brex.com/expenses/expense_synthetic01";
    const blocks = JSON.stringify(flagDigestMessages([item({ brexUrl })], null)[0].blocks);
    assert.ok(blocks.includes(`<${brexUrl}|Open in Brex>`), blocks);
    assert.ok(!JSON.stringify(flagDigestMessages([item()], null)[0].blocks).includes("Open in Brex"));
    // A link that is not an https Brex link is never shown.
    assert.doesNotMatch(JSON.stringify(flagDigestMessages([item({ brexUrl: "https://evil.example.com/x" })], null)[0].blocks), /evil|Open in Brex/);
  });

  it("M2: a long day splits into messages under Slack's 50-block limit", () => {
    const ms = flagDigestMessages(Array.from({ length: 45 }, (_, i) => item({ id: `t${i}` })), null);
    assert.ok(ms.length >= 2);
    for (const m of ms) assert.ok(m.blocks.length <= 50, String(m.blocks.length));
    assert.equal(ms.flatMap((m) => m.blocks).filter((b) => b.type === "actions").length, 45);
  });

  it("M3: the follow-up is warm and neutral: first name, card, merchant, amount, date, and a request for a description", () => {
    const d = followUpDraft(item());
    assert.equal(d, `Hi Ada, quick one from finance: we're tidying up card categorisation and need a short description for this charge on your card ••${LAST4}: ${MERCHANT}, $4.19 on Dec 20. What was it for? Thanks!`);
    assert.doesNotMatch(d, /personal/i);
    assert.match(followUpDraft(item({ cardholder: null })), /^Hi there, /);
  });
});

describe("Slack request signatures", () => {
  const sign = (ts: string, body: string, secret = SECRET) => `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
  const now = 1_800_000_000_000;
  const ts = String(now / 1000);
  it("S1: a request signed with the signing secret, within five minutes, passes", () => {
    assert.equal(verifySlackSignature(SECRET, { timestamp: ts, signature: sign(ts, "payload=x") }, "payload=x", now), "ok");
  });
  it("S2: unsigned, stale, badly signed or tampered requests are refused", () => {
    assert.equal(verifySlackSignature(SECRET, { timestamp: undefined, signature: undefined }, "payload=x", now), "unsigned");
    const old = String(now / 1000 - 301);
    assert.equal(verifySlackSignature(SECRET, { timestamp: old, signature: sign(old, "payload=x") }, "payload=x", now), "stale");
    assert.equal(verifySlackSignature(SECRET, { timestamp: ts, signature: sign(ts, "payload=x", "another-secret-0123456789abcdef") }, "payload=x", now), "bad_signature");
    assert.equal(verifySlackSignature(SECRET, { timestamp: ts, signature: sign(ts, "payload=x") }, "payload=y", now), "bad_signature");
    assert.equal(verifySlackSignature(SECRET, { timestamp: ts, signature: "v0=short" }, "payload=x", now), "bad_signature");
  });
});

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const TZ = "America/Los_Angeles";

/** A fake Slack: the Web API and webhooks, every call recorded. */
function fakeSlack() {
  const calls: { url: string; body: string }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = init?.body ?? "";
    calls.push({ url, body });
    const ok = (b: unknown) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) });
    const u = new URL(url);
    if (u.hostname === "hooks.slack.com") return ok({});
    if (u.pathname === "/api/users.lookupByEmail") return new URLSearchParams(body).get("email") === REVIEWER ? ok({ ok: true, user: { id: REVIEWER_ID } }) : ok({ ok: false, error: "users_not_found" });
    // As Slack answers: the channel's full definition (is_im) only when return_im is asked for, else only its id.
    if (u.pathname === "/api/conversations.open") return ok({ ok: true, channel: JSON.parse(body).return_im === true ? { id: DM, is_im: true } : { id: DM } });
    if (u.pathname === "/api/chat.postMessage") return ok({ ok: true, ts: "1.1" });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}

describe("the reviewers' digest on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  const now = new Date("2026-12-21T17:05:00Z"); // 09:05 PST: after the 08:00 digest time
  const today = localToday(now, TZ);
  const yaml = `
version: 1
org: { name: Example Co, time_zone: ${TZ} }
storage: { database_url_env: TEST_DB }
collect: { backfill_from: ${addDays(today, -10)} }
connectors:
  cards:
    type: brex
    auth: { token_env: TEST_BREX_TOKEN }
    merchants: [{ match: "^example hosting", service: hosting }]
    personal:
      rules: [{ label: drugstore, mcc: ["5912"] }, { label: barber or beauty, mcc: ["7230"] }]
services:
  hosting: { name: Example Hosting, category: hosting, cost_type: card, primary_connector: cards }
alerts: { live: true, default_route: alerts }
outputs:
  slack:
    bot_token_env: TEST_SLACK_BOT
    channels: { alerts: { webhook_env: TEST_HOOK } }
  personal_review:
    reviewers: [${REVIEWER}]
    signing_secret_env: TEST_SLACK_SIGNING
web: { public_url: "https://spend.example.com" }
`;
  const brexTx = (id: string, day: string, cents: number, descriptor: string, mcc: string): BrexTransaction => ({ id, card_id: "card-ada", description: descriptor, amount: { amount: cents, currency: "USD" }, posted_at_date: day, type: "PURCHASE", merchant: { raw_descriptor: descriptor, mcc } });
  const txs = [brexTx("t-cvs", addDays(today, -1), 419, MERCHANT, "5912"), brexTx("t-barber", addDays(today, -1), 7200, "CORNER BARBER", "7230"), brexTx("t-host", addDays(today, -1), 2000, "EXAMPLE HOSTING INC.", "7372")];
  const brex: FetchLike = async (url) => {
    const u = new URL(url);
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (u.pathname === "/v2/cards") return ok({ items: [{ id: "card-ada", card_name: "", last_four: LAST4, status: "ACTIVE", owner: { type: "USER", user_id: "cuuser_a" } }], next_cursor: null });
    if (u.pathname === "/v2/users") return ok({ items: [{ id: "cuuser_a", first_name: "Ada", last_name: "Lovelace" }], next_cursor: null });
    // The flag digest's lookup (payment posted that day): t-cvs's expense, same card and amount, with its dashboard link.
    if (u.pathname === "/v1/expenses" && u.searchParams.get("payment_posted_at_start")) {
      const day = u.searchParams.get("payment_posted_at_start")!.slice(0, 10);
      const cvs = txs.find((t) => t.id === "t-cvs")!;
      const items = cvs.posted_at_date === day ? [{ id: "expense_synthetic01", updated_at: "2026-12-20T00:00:00Z", dashboard_url: BREX_URL, purchased_amount: cvs.amount, merchant: { raw_descriptor: MERCHANT }, payment: { paymentInstrument: { type: "CARD", id: "card-ada" } } }] : [];
      return ok({ items, next_cursor: null });
    }
    if (u.pathname === "/v1/expenses") return ok({ items: [], next_cursor: null });
    if (u.pathname === "/v2/transactions/card/primary") return ok({ items: txs, next_cursor: null });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const env = { TEST_BREX_TOKEN: "placeholder", TEST_HOOK: "https://hooks.slack.com/services/placeholder", TEST_SLACK_BOT: "placeholder-bot-token", TEST_SLACK_SIGNING: SECRET };
  let config: SpendConfig;
  let db: Db;
  const run = async (at: Date, live = true) => {
    const slack = fakeSlack();
    const logs: Record<string, unknown>[] = [];
    const log = (m: Record<string, unknown>) => logs.push(m);
    const fetchImpl: FetchLike = (url, init) => (["slack.com", "hooks.slack.com"].includes(new URL(url).hostname) ?slack.fetchImpl(url, init) : brex(url, init));
    const summary = await collectOnce({ config, db, env, now: at, fetchImpl, log, outputs: makeOutputs(config, live, env, fetchImpl, log, async () => {}), notion: null, force: true });
    return { summary, slack, logs };
  };
  const posted = (calls: { url: string; body: string }[]) => calls.filter((c) => c.url.endsWith("/chat.postMessage")).map((c) => JSON.parse(c.body) as { channel: string; text: string; blocks: unknown[] });

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    config = parseConfig(yaml);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
  });
  after(async () => {
    await db?.end();
  });

  it("D1: the morning digest is a DM to the reviewer only, with each flagged charge; no channel, and no log line, gets a name, card or merchant", async () => {
    const { slack, logs } = await run(now);
    const open = slack.calls.filter((c) => c.url.endsWith("/conversations.open"));
    assert.deepEqual(open.map((c) => JSON.parse(c.body).users), [REVIEWER_ID]);
    const dms = posted(slack.calls);
    assert.equal(dms.length, 1);
    assert.equal(dms[0].channel, DM);
    const blocks = JSON.stringify(dms[0].blocks);
    for (const s of [MERCHANT, "CORNER BARBER", HOLDER, `••${LAST4}`]) assert.ok(blocks.includes(s), s);
    assert.ok(!blocks.includes("EXAMPLE HOSTING"), "a charge counted toward a service is not flagged");
    // The charge Brex has an expense for links to it in Brex; the one it has none for gets no Brex link.
    assert.ok(blocks.includes(`<${BREX_URL}|Open in Brex>`), blocks);
    assert.equal(blocks.split("Open in Brex").length - 1, 1, blocks);
    assert.equal(JSON.stringify(logs).split(BREX_URL).length, 1, "the log has the Brex link");
    const hooks = slack.calls.filter((c) => new URL(c.url).hostname === "hooks.slack.com");
    for (const c of hooks) for (const s of [HOLDER, "Ada", LAST4, MERCHANT, "CORNER BARBER"]) assert.ok(!c.body.includes(s), `a channel got ${s}`);
    const logged = JSON.stringify(logs);
    for (const s of [HOLDER, "Lovelace", MERCHANT, "CORNER BARBER"]) assert.ok(!logged.includes(s), `the log has ${s}`);
    assert.ok(logs.some((m) => m.event === "flag_digest_sent" && m.items === 2 && m.reviewers === 1), JSON.stringify(logs.filter((m) => String(m.event).startsWith("flag_"))));
  });

  it("D2: a later run the same day sends nothing more", async () => {
    const { slack } = await run(new Date(now.getTime() + 3_600_000));
    assert.equal(posted(slack.calls).length, 0);
  });

  describe("the buttons", () => {
    let server: ReturnType<typeof startWeb>;
    let url = "";
    let slack: ReturnType<typeof fakeSlack>;
    const logs: Record<string, unknown>[] = [];
    let actions: SlackActionsHandler;
    /** A click, and (unless `o.noWait`) everything the endpoint does after answering it. */
    const click = async (action: string, o: { user?: string; secret?: string; ts?: number; unsigned?: boolean; id?: string; noWait?: boolean } = {}) => {
      const res = await rawClick(action, o);
      if (!o.noWait) await actions.idle();
      return res;
    };
    const rawClick = (action: string, o: { user?: string; secret?: string; ts?: number; unsigned?: boolean; id?: string } = {}) => {
      const payload = { type: "block_actions", user: { id: o.user ?? REVIEWER_ID }, response_url: "https://hooks.slack.com/actions/placeholder/1/x", actions: [{ action_id: action, value: o.id ?? "t-cvs" }] };
      const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
      const ts = String(Math.floor((o.ts ?? Date.now()) / 1000));
      const sig = `v0=${createHmac("sha256", o.secret ?? SECRET).update(`v0:${ts}:${body}`).digest("hex")}`;
      return fetch(`${url}${SLACK_ACTIONS_PATH}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(o.unsigned ? {} : { "x-slack-request-timestamp": ts, "x-slack-signature": sig }) }, body });
    };
    const replies = () => slack.calls.filter((c) => c.url.startsWith("https://hooks.slack.com/actions/")).map((c) => JSON.parse(c.body) as { text: string });
    const decision = async (id: string) => (await db.query<{ decision: string }>("select decision from flag_review where id = $1", [id])).rows[0]?.decision ?? null;

    before(async () => {
      slack = fakeSlack();
      const log = (m: Record<string, unknown>) => logs.push(m);
      actions = slackActionsEndpoint({ config, db, reviewDb: db, env, fetchImpl: slack.fetchImpl, log });
      server = startWeb({ config, db, port: 0, log, auth: null, slackActions: actions });
      await new Promise((r) => server.once("listening", r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    after(() => {
      server?.close();
    });

    it("B1: unsigned, stale and badly signed clicks are refused, and nothing is stored", async () => {
      assert.equal((await click("flag_cleared", { unsigned: true })).status, 401);
      assert.equal((await click("flag_cleared", { ts: Date.now() - 10 * 60_000 })).status, 401);
      assert.equal((await click("flag_cleared", { secret: "another-secret-0123456789abcdef" })).status, 401);
      assert.equal(await decision("t-cvs"), null);
    });

    it("B2: a click from someone who is not a reviewer stores nothing", async () => {
      const res = await click("flag_cleared", { user: OTHER_ID });
      assert.equal(res.status, 200);
      assert.equal(await decision("t-cvs"), null);
      assert.match(replies().at(-1)?.text ?? "", /only the finance reviewers/i);
    });

    it("B3: Looks fine clears the charge, and it never comes back in a digest", async () => {
      assert.equal((await click("flag_cleared")).status, 200);
      assert.equal(await decision("t-cvs"), "cleared");
      // A new flag the next day brings a digest; the cleared charge is not in it.
      txs.push(brexTx("t-rite", today, 2389, "RITE AID #5521", "5912"));
      const next = await run(new Date(now.getTime() + 86_400_000));
      const dms = posted(next.slack.calls);
      assert.equal(dms.length, 1);
      const blocks = JSON.stringify(dms[0].blocks);
      assert.ok(blocks.includes("RITE AID"), blocks);
      assert.ok(!blocks.includes(MERCHANT), "the cleared charge came back");
    });

    it("B4: Follow up marks it pending and replies with the drafted message to paste to the cardholder", async () => {
      assert.equal((await click("flag_follow_up", { id: "t-barber" })).status, 200);
      assert.equal(await decision("t-barber"), "follow_up");
      const text = replies().at(-1)?.text ?? "";
      assert.ok(text.includes(`Hi Ada, quick one from finance: we're tidying up card categorisation and need a short description for this charge on your card ••${LAST4}: CORNER BARBER, $72.00 on`), text);
      assert.ok(!JSON.stringify(logs).includes(HOLDER), "the web log has the cardholder");
    });

    /** Its own endpoint and server over `fetchImpl`, so a test can hold or break Slack's side. */
    const ownServer = async (fetchImpl: FetchLike, own: Record<string, unknown>[]) => {
      const slackActions = slackActionsEndpoint({ config, db, reviewDb: db, env, fetchImpl, log: (m) => own.push(m) });
      const s = startWeb({ config, db, port: 0, log: () => {}, auth: null, slackActions });
      await new Promise((r) => s.once("listening", r));
      return { s, slackActions, base: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
    };
    const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<"late">((r) => setTimeout(() => r("late"), ms).unref())]);

    it("B5: a click is answered at once (Slack wants 3 s), before the decision is stored and the reply sent", async () => {
      let release = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const held: FetchLike = async (u, init) => {
        if (new URL(u).hostname === "hooks.slack.com") await gate;
        return slack.fetchImpl(u, init);
      };
      const own: Record<string, unknown>[] = [];
      const { s, slackActions, base } = await ownServer(held, own);
      try {
        const saved = url;
        url = base;
        const res = await within(rawClick("flag_follow_up", { id: "t-cvs" }), 1000);
        url = saved;
        assert.notEqual(res, "late", "Slack got no answer while the reply to Slack was pending");
        assert.equal((res as Response).status, 200);
      } finally {
        release();
        await slackActions.idle();
        s.close();
      }
      assert.equal(await decision("t-cvs"), "follow_up");
      assert.ok(own.some((m) => m.event === "slack_action"), JSON.stringify(own));
    });

    it("B6: when the reply fails after the decision is stored, Slack still gets 200 and the failure is logged", async () => {
      const broken: FetchLike = async (u, init) => (new URL(u).hostname === "hooks.slack.com" ? { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) } : slack.fetchImpl(u, init));
      const own: Record<string, unknown>[] = [];
      const { s, slackActions, base } = await ownServer(broken, own);
      const saved = url;
      url = base;
      try {
        assert.equal((await rawClick("flag_cleared", { id: "t-cvs" })).status, 200);
        await slackActions.idle();
      } finally {
        url = saved;
        s.close();
      }
      assert.equal(await decision("t-cvs"), "cleared");
      assert.ok(own.some((m) => m.event === "slack_action_reply_failed" && m.id === "t-cvs"), JSON.stringify(own));
    });
  });

  it("D3: a day with no new flags sends nothing", async () => {
    const { slack, logs } = await run(new Date(now.getTime() + 2 * 86_400_000));
    assert.equal(posted(slack.calls).length, 0);
    assert.ok(logs.some((m) => m.event === "flag_digest_none"), JSON.stringify(logs.filter((m) => String(m.event).startsWith("flag_"))));
  });

  it("D4: a dry run DMs nobody and logs counts only", async () => {
    await db.query("delete from marker where name like '%flag-digest#%'");
    await db.query("delete from flag_digest_item");
    await db.query("delete from flag_review");
    const { slack, logs } = await run(new Date(now.getTime() + 3 * 86_400_000), false);
    assert.equal(slack.calls.filter((c) => c.url.includes("/api/")).length, 0);
    const preview = logs.find((m) => m.event === "flag_digest_preview");
    assert.ok(preview && typeof preview.items === "number" && preview.items > 0, JSON.stringify(preview));
    const logged = JSON.stringify(logs);
    for (const s of [HOLDER, MERCHANT, "CORNER BARBER"]) assert.ok(!logged.includes(s), `the dry-run log has ${s}`);
  });
});

describe("the reviewer's DM is one-to-one", () => {
  /**
   * A fake conversations.open that answers `channel`, recording the users it was asked for. As Slack does, it gives the
   * channel's full definition (is_im) only when return_im is asked for, else only its id.
   */
  const api = (channel: { id: string; [k: string]: unknown }) => {
    const asked: string[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      asked.push(String(body.users));
      return { ok: true, status: 200, json: async () => ({ ok: true, channel: body.return_im === true ? channel : { id: channel.id } }), text: async () => "" };
    };
    return { asked, slack: new SlackApi("placeholder-bot-token", fetchImpl, () => {}, async () => {}) };
  };

  it("K1: a user id that is not one Slack user never reaches conversations.open", async () => {
    const { asked, slack } = api({ id: DM, is_im: true });
    await assert.rejects(slack.openDm("U00000001,U00000002"), /not one Slack user id/);
    assert.deepEqual(asked, []);
  });

  it("K2: a channel Slack opens that is not a one-to-one IM is refused", async () => {
    await assert.rejects(api({ id: "GGROUPDMXX", is_im: false, is_mpim: true }).slack.openDm(REVIEWER_ID), /not a one-to-one DM/);
    await assert.rejects(api({ id: "CCHANNELXX" }).slack.openDm(REVIEWER_ID), /not a one-to-one DM/);
    assert.equal(await api({ id: DM, is_im: true }).slack.openDm(REVIEWER_ID), DM);
  });
});

describe("the reviewers in the config", () => {
  const base = `
version: 1
org: { name: Example Co }
connectors: { cards: { type: brex, auth: { token_env: T } } }
outputs:
  slack: { channels: {} }
`;
  it("C1: reviewers need the bot token, and must be dashboard admins when the dashboard has a login", () => {
    assert.throws(() => parseConfig(`${base}  personal_review: { reviewers: [${REVIEWER}] }\n`), /bot_token_env/);
    const withAuth = `${base.replace("slack: { channels: {} }", "slack: { bot_token_env: B, channels: {} }")}  personal_review: { reviewers: [${REVIEWER}] }
web:
  public_url: https://spend.example.com
  auth: { allowed_domains: [example.com], authorized_users: [${REVIEWER}, bea@example.com], authorized_admins: [bea@example.com] }
`;
    assert.throws(() => parseConfig(withAuth), /authorized_admins/);
    assert.doesNotThrow(() => parseConfig(withAuth.replace("authorized_admins: [bea@example.com]", `authorized_admins: [bea@example.com, ${REVIEWER}]`)));
  });

  it("C2: a reviewer's people.slack_id must be one Slack user id", () => {
    const withPerson = (id: string) => `${base.replace("slack: { channels: {} }", "slack: { bot_token_env: B, channels: {} }")}  personal_review: { reviewers: [${REVIEWER}] }
people:
  fin: { name: Finance, email: ${REVIEWER}, slack_id: "${id}" }
`;
    assert.throws(() => parseConfig(withPerson("U00000001,U00000002")), /slack_id/);
    assert.throws(() => parseConfig(withPerson("CCHANNELXX")), /slack_id/);
    assert.doesNotThrow(() => parseConfig(withPerson(REVIEWER_ID)));
  });
});
