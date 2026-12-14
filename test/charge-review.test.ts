/**
 * Marking a personal-looking charge as company: the [X] on each row of the overview's personal-looking section. An
 * admin's click is a POST to /api/charges/:id/review, stored in charge_review through the review login, applied to
 * the held charge at once, and to every later derive (collect and rederive) through classify.ts. The config's
 * reviewed_charges win over a stored review. Real Postgres, the real web server and login gate, SYNTHETIC charges.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import type { BrexTransaction } from "../src/connectors/brex/index.ts";
import { cardInfo, toBrexFacts, type BrexOptions } from "../src/connectors/brex/index.ts";
import { mergeReviews, PERSONAL_REASON, type ReviewedCharge } from "../src/connectors/spend-source/classify.ts";
import { toLedgerFacts } from "../src/connectors/spend-source/index.ts";
import { readPersonal } from "../src/dashboard/queries.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { localToday } from "../src/local-day.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { rederive } from "../src/spend/derive.ts";
import { collectOnce } from "../src/spend/run.ts";
import { addDays } from "../src/time.ts";
import type { FetchLike } from "../src/types.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";
import { app, cookieHeader, cookiesOf, fakeIssuer, get, login, playwright, SESSION, signedInPage, signIn, type FakeIssuer, type PwPage } from "./web-helpers.ts";

const personal: BrexOptions["personal"] = { rules: [{ label: "drugstore", mcc: ["5912"], match: null }, { label: "barber or beauty", mcc: ["7230"], match: null }], allow: [] };
const brexTx = (id: string, day: string, cents: number, descriptor: string, mcc: string): BrexTransaction => ({
  id,
  card_id: "card-ada",
  description: descriptor,
  amount: { amount: cents, currency: "USD" },
  posted_at_date: day,
  type: "PURCHASE",
  merchant: { raw_descriptor: descriptor, mcc },
});
const CARDS = [{ id: "card-ada", card_name: "", last_four: "4242", status: "ACTIVE", owner: { type: "USER", user_id: "cuuser_a" } }];
const USERS = [{ id: "cuuser_a", first_name: "Ada", last_name: "Lovelace" }];
const marked = (id: string, verdict: ReviewedCharge["verdict"] = "business"): ReviewedCharge => ({ id, verdict, category: null, note: "marked company" });

describe("stored reviews in classification", () => {
  const o: BrexOptions = { merchants: [], exclude: [], personal, auth: { token_env: "T" } };
  const info = cardInfo(CARDS, USERS, {});
  const reasons = (held: { externalId: string; reason: string | null }[]) => Object.fromEntries(held.map((h) => [h.externalId, h.reason]));

  it("R1: a business review stored in the database clears a personal-looking charge", () => {
    const charges = [brexTx("t1", "2026-12-02", 419, "CVS/PHARMACY #01234", "5912"), brexTx("t2", "2026-12-03", 7200, "CORNER BARBER", "7230")].map((t) => ({ id: t.id, kind: "usage" as const, date: t.posted_at_date ?? null, usd: { cents: t.amount?.amount }, descriptor: t.merchant?.raw_descriptor ?? "", merchantName: "", mcc: t.merchant?.mcc ?? null, cardId: t.card_id ?? null }));
    const { held } = toLedgerFacts(charges, o, info, [marked("t1")]);
    assert.deepEqual(reasons(held), { t1: "reviewed business", t2: PERSONAL_REASON });
    assert.equal(held.find((h) => h.externalId === "t1")?.detail, "reviewed: marked company");
  });

  it("R2: the config's reviewed_charges win over a stored review for the same charge", () => {
    const txs = [brexTx("t1", "2026-12-02", 419, "CVS/PHARMACY #01234", "5912"), brexTx("t2", "2026-12-03", 7200, "CORNER BARBER", "7230")];
    const configured: BrexOptions = { ...o, reviewed_charges: [{ id: "t1", verdict: "personal", category: null, note: "repaid" }, { id: "t2", verdict: "business", category: "gifts and rewards", note: "a reward" }] };
    const merged = mergeReviews(configured.reviewed_charges, [marked("t1"), marked("t2"), marked("t3")]);
    assert.deepEqual(
      merged.map((r) => [r.id, r.verdict, r.category]),
      [
        ["t1", "personal", null],
        ["t2", "business", "gifts and rewards"],
        ["t3", "business", null],
      ],
    );
    const ledger = txs.map((t) => ({ id: t.id, kind: "usage" as const, date: t.posted_at_date ?? null, usd: { cents: t.amount?.amount }, descriptor: t.merchant?.raw_descriptor ?? "", merchantName: "", mcc: t.merchant?.mcc ?? null, cardId: t.card_id ?? null }));
    assert.deepEqual(reasons(toLedgerFacts(ledger, configured, info, [marked("t1"), marked("t2")]).held), { t1: PERSONAL_REASON, t2: "gifts and rewards" });
    // Without stored reviews nothing changes (the Brex wrapper passes none).
    assert.deepEqual(reasons(toBrexFacts(txs, o, info).held), { t1: PERSONAL_REASON, t2: PERSONAL_REASON });
  });
});

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const TZ = "America/Los_Angeles";
const RO_ROLE = "highwater_review_ro_test";
const RO_PASSWORD = "placeholder-ro-password";
const REVIEW_ROLE = "highwater_review_test";
const REVIEW_PASSWORD = "placeholder-review-password";
/** With HW_SHOTS_DIR set, E8 saves screenshots of the section there. */
const SHOTS = process.env.HW_SHOTS_DIR;

describe("marking a charge as company on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  const now = new Date();
  const today = localToday(now, TZ);
  const configText = () => `
version: 1
org: { name: Example Co, time_zone: ${TZ} }
storage: { database_url_env: TEST_REVIEW_DB }
collect: { backfill_from: ${addDays(today, -20)} }
connectors:
  cards:
    type: brex
    auth: { token_env: TEST_BREX_TOKEN }
    merchants: [{ match: "^example hosting", service: hosting }]
    personal:
      rules: [{ label: drugstore, mcc: ["5912"] }, { label: barber or beauty, mcc: ["7230"] }]
    reviewed_charges: [{ id: t-yaml, verdict: personal, note: the cardholder repaid it }]
services:
  hosting: { name: Example Hosting, category: hosting, cost_type: card, primary_connector: cards }
`;
  const config = parseConfig(configText());
  const txs = [
    brexTx("t-cvs", today, 419, "CVS/PHARMACY #01234", "5912"),
    brexTx("t-barber", today, 7200, "CORNER BARBER", "7230"),
    brexTx("t-yaml", today, 1500, "WALGREENS #9", "5912"),
    brexTx("t-rite", addDays(today, -1) >= `${today.slice(0, 7)}-01` ? addDays(today, -1) : today, 2389, "RITE AID #5521", "5912"),
    brexTx("t-host", today, 2000, "EXAMPLE HOSTING INC.", "7372"),
  ];
  const vendors: FetchLike = async (url) => {
    const u = new URL(url);
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (u.pathname === "/v2/cards") return ok({ items: CARDS, next_cursor: null });
    if (u.pathname === "/v2/users") return ok({ items: USERS, next_cursor: null });
    if (u.pathname === "/v1/expenses") return ok({ items: [], next_cursor: null });
    if (u.pathname === "/v2/transactions/card/primary") return ok({ items: txs, next_cursor: null });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  let admin: Db;
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let cookie = "";
  const withLogin = (role: string, password: string) => {
    const u = new URL(URL_!);
    u.username = role;
    u.password = password;
    return u.toString();
  };
  const held = async (id: string) => (await admin.query<{ disposition: string; reason: string | null; detail: string | null }>("select disposition, reason, detail from held_charge where external_id = $1", [id])).rows[0];
  const post = (id: string, o: { cookie?: string; origin?: string | null; type?: string; body?: string; method?: string } = {}) =>
    fetch(`${a.url}/api/charges/${encodeURIComponent(id)}/review`, {
      method: o.method ?? "POST",
      redirect: "manual",
      headers: { ...(o.cookie ?? cookie ? { cookie: o.cookie ?? cookie } : {}), ...(o.origin === null ? {} : { origin: o.origin ?? a.publicUrl }), "content-type": o.type ?? "application/json" },
      ...((o.method ?? "POST") === "POST" ? { body: o.body ?? JSON.stringify({ verdict: "business" }) } : {}),
    });
  const section = async (c = cookie) => {
    const body = await (await get(`${a.url}/`, c)).text();
    const i = body.indexOf('id="pc"');
    assert.ok(i > 0, "the personal-looking section is on the page");
    return body.slice(i);
  };

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    admin = connect(URL_!);
    await admin.query("drop schema if exists public cascade; create schema public");
    await migrate(admin, MIGRATIONS);
    for (const [role, pw] of [[RO_ROLE, RO_PASSWORD], [REVIEW_ROLE, REVIEW_PASSWORD]]) await admin.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${role}') then create role ${role} login password '${pw}'; end if; end $$`);
    // The web's read-only login, and the review login as docs/deploy.md grants it.
    await admin.query(`grant usage on schema public to ${RO_ROLE}, ${REVIEW_ROLE}; grant select on all tables in schema public to ${RO_ROLE}`);
    await admin.query(`do $$ begin if to_regclass('charge_review') is not null then grant select, insert, update on charge_review to ${REVIEW_ROLE}; grant select, update (disposition, reason, detail) on held_charge to ${REVIEW_ROLE}; end if; end $$`);
    const summary = await collectOnce({ config, db: admin, env: { TEST_BREX_TOKEN: "placeholder" }, now, fetchImpl: vendors, log: () => {}, outputs: new LogOutputs(() => {}), notion: null });
    assert.equal(summary.good, true);
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: withLogin(RO_ROLE, RO_PASSWORD), reviewDbUrl: withLogin(REVIEW_ROLE, REVIEW_PASSWORD), yaml: configText(), authorizedUsers: ["alex@example.com", "bea@example.com"], authorizedAdmins: ["alex@example.com"] });
    const { res } = await login(a);
    cookie = cookieHeader({ [SESSION]: cookiesOf(res)[SESSION] });
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await admin?.end();
  });

  it("E0: each personal-looking row has an [X] labelled for screen readers, with the tooltip Mark as company", async () => {
    const s = await section();
    assert.ok(s.includes("CVS/PHARMACY") && s.includes("CORNER BARBER") && s.includes("WALGREENS"), s.slice(0, 2000));
    assert.match(s, /<button type="button" class="pcx" data-review="t-cvs" title="Mark as company" aria-label="Mark as company: CVS\/PHARMACY #01234, \$4\.19">/);
    assert.ok(!s.includes('data-review="t-yaml"'), "a charge the config decides has no [X]");
  });

  it("E1: an admin's click stores the review, reclassifies the charge and drops it from the section", async () => {
    const res = await post("t-cvs");
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await res.json(), { ok: true, id: "t-cvs", verdict: "business", reason: "reviewed business" });
    const row = (await admin.query("select verdict, category, reviewed_by from charge_review where id = 't-cvs'")).rows[0];
    assert.deepEqual(row, { verdict: "business", category: null, reviewed_by: "alex@example.com" });
    assert.deepEqual(await held("t-cvs"), { disposition: "excluded", reason: "reviewed business", detail: "reviewed: marked company in the dashboard by alex@example.com" });
    const s = await section();
    assert.ok(!s.includes("CVS/PHARMACY"), "gone from the section");
    assert.ok(s.includes("CORNER BARBER"), "the other charges stay");
    assert.match(s, /data-reviewed="1">1 charge in [^<]* reviewed as business/);
    assert.ok(a.logs.some((l) => l.event === "charge_reviewed" && l.id === "t-cvs" && l.verdict === "business"));
  });

  it("E2: anyone but an admin is refused, and nothing is stored", async () => {
    const bea = await signIn(a, issuer, "bea@example.com");
    const res = await post("t-barber", { cookie: bea });
    assert.equal(res.status, 404);
    const anon = await post("t-barber", { cookie: "" });
    assert.equal(anon.status, 401);
    assert.equal((await admin.query("select count(*)::int as n from charge_review where id = 't-barber'")).rows[0].n, 0);
    assert.equal((await held("t-barber")).reason, PERSONAL_REASON);
    // A non-admin never sees the section, so never the button.
    assert.ok(!(await (await get(`${a.url}/`, bea)).text()).includes('class="pcx"'));
  });

  it("E3: a request from another site, or not as JSON, is refused (CSRF); only POST", async () => {
    assert.equal((await post("t-barber", { origin: "https://evil.example" })).status, 403);
    assert.equal((await post("t-barber", { origin: null })).status, 403);
    assert.equal((await post("t-barber", { type: "text/plain" })).status, 415);
    assert.equal((await post("t-barber", { body: JSON.stringify({ verdict: "maybe" }) })).status, 400);
    assert.equal((await post("t-barber", { body: "{" })).status, 400);
    const g = await post("t-barber", { method: "GET" });
    assert.equal(g.status, 405);
    assert.equal(g.headers.get("allow"), "POST");
    assert.equal((await held("t-barber")).reason, PERSONAL_REASON);
  });

  it("E4: a charge the config's reviewed_charges decide is not changed by a click (409); an unknown one is 404", async () => {
    const res = await post("t-yaml");
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /reviewed_charges/);
    assert.equal((await admin.query("select count(*)::int as n from charge_review where id = 't-yaml'")).rows[0].n, 0);
    assert.equal((await post("t-nope")).status, 404);
  });

  it("E5: the review survives a rederive, even of a held charge rebuilt from nothing", async () => {
    await admin.query("truncate held_charge");
    const results = await rederive({ config, db: admin, now, log: () => {} });
    assert.equal(results.find((r) => r.connector === "cards")?.state, "ok");
    assert.equal((await held("t-cvs")).reason, "reviewed business");
    assert.equal((await held("t-barber")).reason, PERSONAL_REASON);
    assert.equal((await held("t-yaml")).reason, PERSONAL_REASON);
    assert.ok(!(await section()).includes("CVS/PHARMACY"), "still gone after the rederive");
  });

  it("E6: readPersonal leaves out a stored business review even before the held charge is rewritten, unless the config decides it", async () => {
    await admin.query("insert into charge_review (id, verdict, category, note, reviewed_by) values ('t-barber', 'business', null, 'marked company', 'cli'), ('t-yaml', 'business', null, 'marked company', 'cli')");
    assert.equal((await held("t-barber")).reason, PERSONAL_REASON, "the held charge still says personal-looking");
    const ids = (await readPersonal(admin, addDays(today, -1), addDays(today, 1), ["t-yaml"])).map((p) => p.id);
    assert.ok(!ids.includes("t-barber"), "a stored business review leaves it out");
    assert.ok(ids.includes("t-yaml"), "the config decides t-yaml: still listed");
    await admin.query("delete from charge_review where id in ('t-barber', 't-yaml')");
  });

  it("E7: without a review login the [X] is not drawn and the endpoint does not exist", async () => {
    const plain = await app(issuer, { dbUrl: withLogin(RO_ROLE, RO_PASSWORD), yaml: configText() });
    try {
      const { res } = await login(plain);
      const c = cookieHeader({ [SESSION]: cookiesOf(res)[SESSION] });
      const body = await (await get(`${plain.url}/`, c)).text();
      assert.ok(body.includes("CORNER BARBER") && !body.includes('class="pcx"'));
      const r = await fetch(`${plain.url}/api/charges/t-barber/review`, { method: "POST", headers: { cookie: c, origin: plain.publicUrl, "content-type": "application/json" }, body: "{}" });
      assert.equal(r.status, 404);
    } finally {
      await plain.close();
    }
  });

  it("E8: in a real browser, the [X] removes the row; it stays gone after a reload and after a rederive; a click that fails keeps the row and says why", async (t) => {
    const { pw, why } = await playwright();
    if (!pw) return t.skip(why);
    if (SHOTS) await mkdir(SHOTS, { recursive: true });
    const session = cookie.slice(SESSION.length + 1);
    const shot = async (p: PwPage, name: string) => {
      if (!SHOTS) return;
      // The section's table just under the sticky top bar and control row.
      await p.evaluate(`window.scrollTo(0, document.querySelector("#pc .scroll").getBoundingClientRect().top + window.scrollY - document.querySelector(".ctl").getBoundingClientRect().bottom - 40)`);
      await p.screenshot({ path: join(SHOTS, `${name}.png`) });
    };
    const rowCount = (p: PwPage, id: string) => p.evaluate<number>(`document.querySelectorAll('#pc button.pcx[data-review="${id}"]').length`);
    const { browser, p } = await signedInPage(pw, `${SESSION}=${session}`, undefined, "light", "localhost");
    try {
      const logs: string[] = [];
      p.on("console", (m) => logs.push(m.text()));
      await p.goto(`${a.publicUrl}/`);
      assert.equal(await rowCount(p, "t-barber"), 1, "the barber charge is listed");
      assert.equal(await p.evaluate<string>(`document.querySelector('#pc button.pcx[data-review="t-barber"]').title`), "Mark as company");
      await shot(p, "1440x900-light-before");
      // The review cannot be stored (the review login lost its grant): the row stays and says why.
      await admin.query(`revoke insert on charge_review from ${REVIEW_ROLE}`);
      try {
        await p.click('#pc button.pcx[data-review="t-rite"]');
        await p.waitForFunction((id) => !!document.querySelector(`#pc button.pcx[data-review="${id}"]`)?.parentElement?.querySelector(".pcx-err"), "t-rite", { timeout: 5000 });
      } finally {
        await admin.query(`grant insert on charge_review to ${REVIEW_ROLE}`);
      }
      assert.match(await p.evaluate<string>(`document.querySelector('#pc button.pcx[data-review="t-rite"]').parentElement.querySelector(".pcx-err").textContent`), /^Not marked: the review could not be stored/);
      assert.equal(await rowCount(p, "t-rite"), 1, "the failed row stays");
      assert.equal(await p.evaluate<boolean>(`document.querySelector('#pc button.pcx[data-review="t-rite"]').disabled`), false, "its [X] works again");
      assert.equal((await held("t-rite")).reason, PERSONAL_REASON);
      await shot(p, "1440x900-light-failed");
      // Mark the barber charge as company: the row goes at once.
      await p.click('#pc button.pcx[data-review="t-barber"]');
      await p.waitForFunction((id) => !document.querySelector(`#pc button.pcx[data-review="${id}"]`) && !!document.querySelector("#pc"), "t-barber", { timeout: 5000 });
      assert.ok(logs.some((l) => l.startsWith("highwater mark_company ") && l.includes("t-barber")), logs.join("\n"));
      await shot(p, "1440x900-light-after");
      assert.equal((await held("t-barber")).reason, "reviewed business");
      await p.reload();
      assert.equal(await rowCount(p, "t-barber"), 0, "still gone after a reload");
      assert.equal(await rowCount(p, "t-rite"), 1, "the others stay");
      await rederive({ config, db: admin, now: new Date(), log: () => {} });
      await p.reload();
      assert.equal(await rowCount(p, "t-barber"), 0, "still gone after a rederive");
      assert.equal((await held("t-barber")).reason, "reviewed business");
    } finally {
      await browser.close();
    }
    // The section at each size, light and dark, as it is now.
    for (const scheme of ["light", "dark"] as const)
      for (const vp of [{ width: 375, height: 667 }, { width: 430, height: 932 }, { width: 1440, height: 900 }]) {
        const s = await signedInPage(pw, `${SESSION}=${session}`, vp, scheme, "localhost");
        try {
          await s.p.goto(`${a.publicUrl}/`);
          assert.equal(await rowCount(s.p, "t-rite"), 1);
          // The [X] is in view at the right edge even where the table scrolls.
          const inView = await s.p.evaluate<boolean>(`(() => { const r = document.querySelector('#pc button.pcx[data-review="t-rite"]').getBoundingClientRect(); return r.width > 0 && r.right <= document.documentElement.clientWidth; })()`);
          assert.ok(inView, `[X] in view at ${vp.width}x${vp.height} ${scheme}`);
          await shot(s.p, `${vp.width}x${vp.height}-${scheme}`);
        } finally {
          await s.browser.close();
        }
      }
  });
});

describe("the review login in the config", () => {
  const base = `
version: 1
org: { name: Example Co }
connectors:
  cards: { type: brex, auth: { token_env: T } }
services: {}
`;
  it("needs web.auth: a review is a signed-in admin's", () => {
    assert.throws(() => parseConfig(`${base}web:\n  review_database_url_env: REVIEW_DATABASE_URL\n`), /web\.review_database_url_env.*needs web\.auth/s);
  });
});
