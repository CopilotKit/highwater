/**
 * Access: SSO authenticates, web.auth.authorized_users authorizes, web.auth.authorized_admins adds the admin-only
 * parts of the dashboard for authorized users. A non-admin's pages carry no trace of the admin-only parts (no
 * section, row, heading, note, style, data attribute or number), in a full load and in the in-place swap fetch; an
 * admin-only route is a plain 404 for them, the same as an unknown path. Anyone not authorized, admin or not, gets a
 * bare 403 page on every route. Read over real HTTP behind the real login gate from a real local Postgres seeded with
 * SYNTHETIC data.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isAdmin, isAuthorized, unauthorizedAdmins } from "../src/auth/policy.ts";
import { PERSONAL_REASON } from "../src/connectors/spend-source/classify.ts";
import type { HeldChargeInput } from "../src/connectors/types.ts";
import { parseConfig } from "../src/config/index.ts";
import { connect, migrate, upsertHeldCharges, type Db } from "../src/db.ts";
import { saveAlert } from "../src/spend/alert-store.ts";
import { UNSEEN_CHECK } from "../src/spend/alerts.ts";
import { Level } from "../src/types.ts";
import { localToday } from "../src/local-day.ts";
import { addDays, isoDay } from "../src/time.ts";
import { DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";
import { app, configWith, fakeIssuer, signIn, SESSION, WEB, type FakeIssuer } from "./web-helpers.ts";

const PUBLIC = "https://spend.example.com";
const lists = (users: string, admins: string) => configWith(WEB(PUBLIC, `    authorized_users: ${users}\n    authorized_admins: ${admins}\n`)).web.auth;

describe("web.auth.authorized_users and authorized_admins in the config", () => {
  it("A1: emails are trimmed and lowercased, duplicates dropped; matching is exact on the normalized email", () => {
    const auth = lists(`["  ada@example.org ", "bea@example.org", "ADA@example.org"]`, `[" ADA@example.org"]`);
    assert.deepEqual(auth?.authorized_users, ["ada@example.org", "bea@example.org"]);
    assert.deepEqual(auth?.authorized_admins, ["ada@example.org"]);
    assert.ok(auth && isAdmin(" ADA@example.org", auth) && isAuthorized("BEA@example.org ", auth), "the claim is normalized the same way");
    assert.ok(auth && !isAuthorized("ada@example.org.evil.com", auth), "exact match, not a prefix");
    assert.ok(auth && !isAuthorized("da@example.org", auth), "exact match, not a suffix");
    assert.ok(auth && !isAuthorized("sam@example.org", auth), "an allowed domain alone is not enough");
    assert.ok(auth && !isAuthorized("", auth) && !isAdmin("", auth));
  });

  it("A2: authorization and admin are separate: an admin not in authorized_users is neither authorized nor an admin", () => {
    const auth = lists(`[bea@example.org]`, `[ada@example.org]`);
    assert.ok(auth && !isAuthorized("ada@example.org", auth) && !isAdmin("ada@example.org", auth));
    assert.ok(auth && isAuthorized("BEA@example.org", auth) && !isAdmin("BEA@example.org", auth), "authorized does not imply admin");
    assert.equal(auth && unauthorizedAdmins(auth), 1, "the startup warning's count");
  });

  it("A3: no keys means nobody; something that is not an email, or not a list, is refused", () => {
    assert.deepEqual(configWith(WEB(PUBLIC)).web.auth?.authorized_users, []);
    assert.deepEqual(configWith(WEB(PUBLIC)).web.auth?.authorized_admins, []);
    assert.throws(() => lists(`[ada]`, `[]`), /web\.auth\.authorized_users\[0\].*an email address/s);
    assert.throws(() => lists(`[]`, `[bea]`), /web\.auth\.authorized_admins\[0\].*an email address/s);
    assert.throws(() => lists(`"ada@example.org"`, `[]`), /web\.auth\.authorized_users.*must be a list/s);
  });
});

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const TZ = "America/Los_Angeles";
/** Authorized and an admin. */
const ADMIN = "alex@example.com";
/** Authorized, not an admin. */
const MEMBER = "sam@example.com";
/** In authorized_admins but not authorized_users: a config mistake; gets in nowhere. */
const STRAY_ADMIN = "kim@example.com";
/** Signed in through SSO at an allowed domain, on no list. */
const OUTSIDER = "olly@example.com";

/** Strings that only the admin-only parts put on a page: none may appear in a non-admin's HTML. */
const ADMIN_MARKERS = [
  "Personal-looking",
  "personal-looking",
  'id="pc"',
  "pc_sort",
  "pgrp",
  "data-personal-total",
  "data-reviewed",
  "reviewed as business",
  "Cardholder",
  "Ada Lovelace",
  "Grace Hopper",
  "CVS/PHARMACY",
  "CORNER BARBER",
  "WEWORK",
  "coworking",
  "Excluded",
  "excluded",
  "exrow",
  "excl",
  "data-excluded",
  "not counted in any total",
  // The [admin] tag (v2/html.ts adminTag) and its style.
  'class="tag adm"',
  ".tag.adm",
];

/** The denial page names who is signed in and nothing else: no app chrome, no nav, no data. */
const DENIAL = /^<!doctype html><html lang="en"><head><meta charset="utf-8"><title>No access<\/title><\/head><body><p>You're signed in as [^<]+, which doesn't have access to this site\. Ask an admin\.<\/p><\/body><\/html>$/;

describe("access over HTTP", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let db: Db;
  const cookies: Record<string, string> = {};
  const now = new Date();
  const today = isoDay(now);
  const m0 = `${localToday(now, TZ).slice(0, 7)}-01`;
  const m1 = `${addDays(m0, -1).slice(0, 7)}-01`;
  const lists = { authorizedUsers: [ADMIN, MEMBER], authorizedAdmins: [ADMIN, STRAY_ADMIN] };
  const held = (id: string, date: string, merchant: string, amount: number, holder: string, reason = PERSONAL_REASON): HeldChargeInput => ({
    externalId: id,
    date,
    merchant,
    mcc: null,
    card: "4242",
    amount,
    currency: "USD",
    disposition: "excluded",
    reason,
    detail: reason === PERSONAL_REASON ? "drugstore (MCC 5912)" : null,
    cardLast4: "4242",
    cardholder: holder,
  });

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await seedDashboard(db, parseConfig(DASH_YAML), today, now);
    await upsertHeldCharges(db, "cards", [
      held("x1", m0, "CVS/PHARMACY #01234", 4.19, "Ada Lovelace"),
      held("x2", m0, "CORNER BARBER", 72, "Ada Lovelace"),
      held("x3", addDays(m1, 4), "CVS/PHARMACY #01234", 9.99, "Grace Hopper"),
      held("x4", m0, "WEWORK", 900, "Ada Lovelace", "coworking and rent"),
    ]);
    // A card paying a vendor account highwater can't see: its card and holder are admin only on /alerts (SYNTHETIC).
    await saveAlert(db, {
      id: null, alertKey: "unseen|unseen:hosting:4242|a", check: UNSEEN_CHECK, scopeKey: "unseen:hosting:4242", scopeLabel: "Example Hosting · card ••4242", level: Level.WARN, peakLevel: Level.WARN, sentLevel: Level.OK,
      state: "open", openedOn: addDays(today, -2), lastFlaggedOn: today, closedOn: null, closeReason: null, actionOn: null, actionBy: null, owner: null, notionPageId: null, lastSentDay: null,
      evidence: { vendor: "Example Hosting", service: "hosting", card: "Eng card", cardLast4: "4242", cardholder: "Robin Example", total: 120, since: addDays(today, -2), charges: [{ id: "u1", day: addDays(today, -2), amount: 120 }], paidFor: "credits" },
    });
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: URL_!, yaml: DASH_YAML, ...lists });
    for (const who of [ADMIN, MEMBER, STRAY_ADMIN, OUTSIDER]) cookies[who] = await signIn(a, issuer, who);
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await db?.end();
  });

  const page = async (who: string, path: string, swap = false) => {
    const res = await fetch(`${a.url}${path}`, { redirect: "manual", headers: { cookie: cookies[who], ...(swap ? { "X-Highwater-Swap": "1" } : {}) } });
    return { status: res.status, type: res.headers.get("content-type"), setCookie: res.headers.getSetCookie(), body: await res.text() };
  };
  // A parameter the viewer typed is echoed back in the page's own links (that is their input, not admin data).
  const leaks = (body: string, asked = "") => ADMIN_MARKERS.filter((s) => !asked.includes(s) && body.includes(s));
  const OVERVIEWS = ["/", `/?month=${m1.slice(0, 7)}`, "/?span=3", `/?month=${m1.slice(0, 7)}&span=3`, "/?pc_sort=name&pc_all=1"];

  it("A4: an authorized non-admin's overview has no admin-only section, row, note, style or data: full loads and the month-switch swap", async () => {
    for (const path of OVERVIEWS) {
      for (const swap of [false, true]) {
        const o = await page(MEMBER, path, swap);
        assert.equal(o.status, 200, path);
        assert.match(o.body, /Spend overview/, `${path}: the overview itself is there`);
        assert.deepEqual(leaks(o.body, path), [], `${path}${swap ? " (swap)" : ""}: nothing admin-only`);
      }
    }
    assert.ok(a.logs.filter((l) => l.event === "web_page" && l.path === "/" && l.admin === false).length >= OVERVIEWS.length * 2, "each render logs that the viewer is not an admin");
  });

  it("A5: an authorized admin sees the personal-looking charges, their cardholders and the Excluded row, also in the swap fetch", async () => {
    for (const swap of [false, true]) {
      const o = await page(ADMIN, "/?span=3", swap);
      assert.equal(o.status, 200);
      for (const s of ['id="pc"', "Personal-looking charges", "Ada Lovelace", "Grace Hopper", "CVS/PHARMACY", "data-personal-total", "Excluded", "data-excluded", "WEWORK", "coworking and rent"]) assert.ok(o.body.includes(s), `admin sees ${s}${swap ? " (swap)" : ""}`);
    }
    assert.ok(a.logs.some((l) => l.event === "web_page" && l.path === "/" && l.admin === true));
  });

// The [admin] tag (v2/html.ts adminTag): on the label of each admin-only part, and nowhere else. Its brackets are for
// the eye only; a screen reader hears "admin only". It has no title of its own (the Excluded row's tooltip wins).
const TAG = ' <span class="tag adm"><span aria-hidden="true">[admin]</span><span class="sr">admin only</span></span>';
const tags = (body: string) => body.split('class="tag adm"').length - 1;

it("AT1: an admin's overview and /personal tag each admin-only part's label with [admin], in a full load and the swap fetch", async () => {
  for (const swap of [false, true]) {
    const o = await page(ADMIN, "/?span=3", swap);
    assert.equal(o.status, 200);
    assert.ok(o.body.includes(`<summary>Excluded${TAG}</summary>`), `the Excluded row's label${swap ? " (swap)" : ""}`);
    assert.match(o.body, /<tr class="exrow" title="[^"]+">/, "the Excluded row keeps its breakdown tooltip");
    assert.ok(o.body.includes(`${TAG}</h2>`) && /<h2>Personal-looking charges, [^<]*<span class="tag adm">/.test(o.body), `the personal-looking charges' heading${swap ? " (swap)" : ""}`);
    assert.equal(tags(o.body), 2, "one tag per admin-only part");
    const p = await page(ADMIN, "/personal?span=3", swap);
    assert.ok(p.body.includes(`<h1>Personal-looking charges${TAG}</h1>`), `the /personal page's own heading${swap ? " (swap)" : ""}`);
    assert.equal(tags(p.body), 2, "the /personal page: its heading and its section");
  }
});

it("AT2: the parts every viewer sees carry no tag, for an admin too; on /alerts the admin-only card and holder columns are tagged", async () => {
  const o = await page(ADMIN, "/?span=3");
  for (const h of o.body.match(/<h2>.*?<\/h2>/g) ?? []) if (!h.startsWith("<h2>Personal-looking charges")) assert.ok(!h.includes("tag adm"), `shared heading untagged: ${h}`);
  for (const path of ["/service?id=hosting", "/contributors?service=hosting"]) assert.equal(tags((await page(ADMIN, path)).body), 0, `${path}: nothing admin-only, no tag`);
  for (const swap of [false, true]) {
    const al = (await page(ADMIN, "/alerts", swap)).body;
    assert.ok(al.includes("••4242") && al.includes("Robin Example"), "the admin sees the card and its holder");
    assert.ok(al.includes(`<th>What happened</th><th class="n">Amount</th><th>Card${TAG}</th>`), `payment problems: the Card column is tagged${swap ? " (swap)" : ""}`);
    assert.ok(al.includes(`<th>Vendor</th><th>Card${TAG}</th><th>What happened${TAG}</th>`), `paying an account we can't see: the Card and What happened columns are tagged${swap ? " (swap)" : ""}`);
    assert.equal(tags(al), 3, "and nothing else on /alerts");
  }
});

it("AT3: a non-admin sees neither the admin-only parts nor the tag, on any page, in a full load and the swap fetch", async () => {
  for (const path of [...OVERVIEWS, "/service?id=hosting", "/contributors?service=hosting", "/alerts"]) {
    for (const swap of [false, true]) {
      const o = await page(MEMBER, path, swap);
      assert.equal(o.status, 200, path);
      assert.equal(tags(o.body), 0, `${path}${swap ? " (swap)" : ""}: no tag`);
      assert.ok(!o.body.includes("[admin]") && !o.body.includes(".tag.adm"), `${path}${swap ? " (swap)" : ""}: no tag text or style`);
    }
  }
  const al = (await page(MEMBER, "/alerts")).body;
  assert.ok(al.includes("<th>Card</th>") && al.includes("<th>What happened</th>") && !al.includes("Robin Example"), "a member's /alerts: untagged columns, no card holder");
});

  it("A6: the other pages carry nothing admin-only for a non-admin either", async () => {
    for (const path of ["/service?id=hosting", "/contributors?service=hosting", "/alerts"]) {
      const o = await page(MEMBER, path);
      assert.equal(o.status, 200, path);
      assert.deepEqual(leaks(o.body), [], path);
    }
  });

  it("A7: an admin-only route is a plain 404 for a non-admin, the same as an unknown path; 200 for an admin", async () => {
    const unknown = await page(MEMBER, "/no-such-page");
    const denied = await page(MEMBER, "/personal?span=3");
    assert.equal(unknown.status, 404);
    assert.deepEqual(denied, unknown, "same status, type and body as an unknown path");
    const ok = await page(ADMIN, "/personal?span=3");
    assert.equal(ok.status, 200);
    assert.ok(ok.body.includes('id="pc"') && ok.body.includes("Grace Hopper"));
    assert.ok(a.logs.some((l) => l.event === "web_not_found" && l.path === "/personal" && l.reason === "admin_only"), "the refusal is logged with why");
  });

  it("U1: anyone not in authorized_users (an outsider, or an admin left out of it) gets a bare 403 on every page, swap fetch and admin route", async () => {
    for (const who of [OUTSIDER, STRAY_ADMIN]) {
      assert.ok(!cookies[who].includes(`${SESSION}=`), `${who}: no session cookie was issued`);
      for (const [path, swap] of [["/", false], ["/", true], ["/?span=3", true], ["/personal", false], ["/alerts", false], ["/service?id=hosting", false], ["/no-such-page", false]] as const) {
        const o = await page(who, path, swap);
        assert.equal(o.status, 403, `${who} ${path}`);
        assert.match(o.body, DENIAL, `${who} ${path}: the denial page only`);
        assert.ok(o.body.includes(who), "it says who is signed in");
      }
      assert.equal((await page(who, "/livez")).status, 200, "/livez stays public");
    }
    const denials = a.logs.filter((l) => l.event === "auth_not_authorized");
    assert.ok(denials.length >= 14, "each denial is logged");
    assert.ok(denials.every((l) => l.domain === "example.com" && typeof l.email_hash === "string" && !JSON.stringify(l).includes(OUTSIDER) && !JSON.stringify(l).includes(STRAY_ADMIN)), "logged by domain and hash, never the address");
    assert.ok(a.logs.some((l) => l.event === "auth_access_lists_warning" && l.admins_not_authorized === 1 && !JSON.stringify(l).includes(STRAY_ADMIN)), "the stray admin is a startup warning, by count");
  });

  it("U2: the callback itself answers 403 with the denial page and issues no session", async () => {
    issuer.state.claims = (c) => ({ ...c, email: OUTSIDER });
    try {
      const start = await fetch(`${a.url}/auth/login`, { redirect: "manual" });
      const atIssuer = await fetch(start.headers.get("location") ?? "", { redirect: "manual" });
      const cb = new URL(atIssuer.headers.get("location") ?? "");
      cb.hostname = "127.0.0.1";
      const res = await fetch(cb, { redirect: "manual", headers: { cookie: start.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") } });
      assert.equal(res.status, 403);
      assert.match(await res.text(), DENIAL);
      assert.ok(!res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION}=`) && !/Max-Age=0/i.test(c)), "no session cookie");
    } finally {
      issuer.state.claims = (c) => c;
    }
  });

  it("U3: removing a user from authorized_users ends their session on the next request", async () => {
    const before = await app(issuer, { dbUrl: URL_!, yaml: DASH_YAML, authorizedUsers: [MEMBER], authorizedAdmins: [] });
    const cookie = await signIn(before, issuer, MEMBER);
    const get = (url: string) => fetch(url, { redirect: "manual", headers: { cookie } });
    assert.equal((await get(`${before.url}/`)).status, 200, "in while listed");
    await before.close();
    // The same session secret, a config without them (as a redeploy after editing the list).
    const after = await app(issuer, { dbUrl: URL_!, yaml: DASH_YAML, authorizedUsers: [ADMIN], authorizedAdmins: [ADMIN] });
    try {
      const res = await get(`${after.url}/`);
      assert.equal(res.status, 403);
      assert.match(await res.text(), DENIAL);
      assert.ok(res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION}=;`) && /Max-Age=0/i.test(c)), "the session is cleared");
    } finally {
      await after.close();
    }
  });
});
