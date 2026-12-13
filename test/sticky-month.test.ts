/**
 * The sticky month bar and the in-place month switch. Over real HTTP behind the real login gate, reading a real
 * local Postgres seeded with SYNTHETIC data:
 *  - K1 the control row (‹ prev | Month ▾ | next ›, grains, basis) is one sticky bar on the overview and the
 *    service drill-down, with the period's label, inside the region the script swaps, with a live region outside it;
 *  - K2 the page loads one same-origin script (no inline script), the CSP allows exactly that and fetch to self,
 *    and the script is served behind the login;
 *  - K3 without script, the month links are plain links that render that month and keep the page's other parameters;
 *  - K4 in a real headless Chromium (skipped when Playwright is not installed): clicking "‹ <month>" swaps the
 *    content in place (no reload), keeps the scroll position and an open Excluded row, updates the URL, and
 *    back/forward and the ← → keys work.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { connect, migrate, type Db } from "../src/db.ts";
import { localToday } from "../src/local-day.ts";
import { addDays, isoDay } from "../src/time.ts";
import { DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";
import { app, cookieHeader, cookiesOf, fakeIssuer, get, login, playwright, SESSION, signedInPage, type FakeIssuer, type PwPage } from "./web-helpers.ts";

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const TZ = "America/Los_Angeles";

const first = (day: string) => `${day.slice(0, 7)}-01`;
const prev = (m: string) => first(addDays(m, -1));
const monthName = (m: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long" }).format(new Date(`${m}T00:00:00Z`));
const label = (m: string) => `${monthName(m)} ${m.slice(0, 4)}`;

describe("the sticky month bar and the in-place month switch", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let admin: Db;
  let cookie = "";
  let session = "";
  const now = new Date();
  const today = isoDay(now);
  const m0 = first(localToday(now, TZ));
  const m1 = prev(m0);
  const m2 = prev(m1);
  const config = parseConfig(DASH_YAML);

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    admin = connect(URL_!);
    await admin.query("drop schema if exists public cascade; create schema public");
    await migrate(admin, MIGRATIONS);
    await seedDashboard(admin, config, today, now);
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: URL_!, yaml: DASH_YAML });
    const { res } = await login(a);
    session = cookiesOf(res)[SESSION];
    cookie = cookieHeader({ [SESSION]: session });
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await admin?.end();
  });

  const page = async (path: string) => {
    const res = await get(`${a.url}${path}`, cookie);
    return { status: res.status, headers: res.headers, body: await res.text() };
  };
  /** The sticky bar's markup, from its opening tag to the end of its row. */
  const bar = (body: string) => {
    const i = body.indexOf('class="ctl"');
    assert.ok(i > 0, "a sticky control bar");
    return body.slice(i, body.indexOf("</nav>", i));
  };

  for (const [name, path] of [
    ["overview", "/"],
    ["service drill-down", "/service?id=ci-runner"],
  ] as const) {
    it(`K1: the ${name} has one sticky bar with the month selector, its period label and the toggles, inside #main`, async () => {
      const o = await page(`${path}${path.includes("?") ? "&" : "?"}month=${m1.slice(0, 7)}`);
      assert.equal(o.status, 200);
      assert.equal(o.body.split('class="ctl"').length - 1, 1, "exactly one bar");
      const b = bar(o.body);
      assert.ok(b.includes('class="mnav"'), "the month selector is in the bar");
      assert.match(b, new RegExp(`<summary[^>]*>${label(m1)}</summary>`), `the period label ${label(m1)}`);
      assert.match(b, new RegExp(`data-step="prev"[^>]*>‹ ${monthName(m2)}`), "previous month marked for the script and keys");
      assert.match(b, new RegExp(`data-step="next"[^>]*>${monthName(m0)} ›`), "next month marked");
      const row = o.body.slice(o.body.indexOf('class="ctl"'), o.body.indexOf("</div></div>", o.body.indexOf('class="ctl"')));
      assert.ok(row.includes(">Daily<"), "the grain toggle is in the bar");
      if (path === "/") assert.ok(row.includes(">Accrued<"), "the accrued/cash toggle is in the bar");
      const main = o.body.indexOf('<main id="main"');
      assert.ok(main > 0 && main < o.body.indexOf('class="ctl"'), "the bar is inside the swapped region");
      const live = o.body.indexOf('id="hw-live"');
      assert.ok(live > 0 && (live < main || live > o.body.indexOf("</main>")), "the live region is outside the swapped region");
      assert.match(o.body, /id="hw-live"[^>]*aria-live="polite"/);
    });
  }

  it("K2: one same-origin script, no inline script, the CSP allows it and fetch to self; served behind the login", async () => {
    const o = await page("/");
    const csp = o.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self'(;|$)/, `CSP: ${csp}`);
    assert.match(csp, /connect-src 'self'(;|$)/, `CSP: ${csp}`);
    assert.doesNotMatch(csp, /unsafe-inline'[^;]*;?\s*$|script-src[^;]*unsafe/, "no unsafe script");
    const tags = [...o.body.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.equal(tags.length, 1, "one script");
    assert.equal(tags[0][2], "", "it has no inline body");
    const src = /src="([^"]+)"/.exec(tags[0][1])?.[1] ?? "";
    assert.match(src, /^\/assets\/v2\.js\?v=[0-9a-f]{8,}$/, `versioned same-origin src: ${src}`);
    assert.match(tags[0][1], /\bdefer\b/);
    const js = await get(`${a.url}${src}`, cookie);
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type") ?? "", /^text\/javascript/);
    const text = await js.text();
    assert.ok(text.includes("pushState") && text.includes("popstate"), "it is the month-switch script");
    const anon = await get(`${a.url}${src}`);
    assert.equal(anon.status, 302, "behind the login");
  });

  it("K3: without script, the month links are plain links that render that month and keep the page's parameters", async () => {
    const o = await page(`/service?id=ci-runner&rt_sort=name`);
    const href = /<a class="step" data-step="prev" href="([^"]+)"/.exec(bar(o.body))?.[1]?.replaceAll("&amp;", "&") ?? "";
    assert.equal(href, `/service?id=ci-runner&rt_sort=name&month=${m1.slice(0, 7)}`, "the previous link keeps the service and the sort");
    const p = await page(href);
    assert.equal(p.status, 200);
    assert.match(bar(p.body), new RegExp(`<summary[^>]*>${label(m1)}</summary>`), "the linked page is that month");
    const back = /data-step="next" href="([^"]+)"/.exec(bar(p.body))?.[1]?.replaceAll("&amp;", "&");
    assert.equal(back, "/service?id=ci-runner&rt_sort=name", "next goes back to the current month's address");
  });

  /** Wait until the page shows `period` and is not loading (a function, not a string: the page's CSP forbids eval). */
  const showing = (p: PwPage, period: string) =>
    p.waitForFunction((want: string) => (document.querySelector(".mnav summary")?.textContent ?? "").startsWith(want) && !document.querySelector('main[aria-busy="true"]'), period, { timeout: 10_000 });

  it("K4: in a browser, ‹ swaps the month in place, keeps the scroll and open rows, updates the URL; back and ← → work", async (t) => {
    const { pw, why } = await playwright();
    if (!pw) return t.skip(why);
    const { browser, p } = await signedInPage(pw, session);
    try {
      const logs: string[] = [];
      p.on("console", (m) => logs.push(m.text()));
      await p.goto(`${a.url}/`);
      assert.match(await p.evaluate<string>(`document.querySelector(".mnav summary").textContent`), new RegExp(`^${label(m0)}`));
      // A marker that a full reload would lose; open the Excluded row; scroll halfway.
      await p.evaluate(`(window.__kept = 1, document.querySelector("details.excl") && (document.querySelector("details.excl").open = true), window.scrollTo(0, (document.documentElement.scrollHeight - innerHeight) / 2))`);
      const y0 = await p.evaluate<number>("scrollY");
      assert.ok(y0 > 200, `scrolled (${y0})`);
      await p.click(`.ctl a[data-step="prev"]`);
      await showing(p, label(m1));
      assert.equal(await p.evaluate<number>("window.__kept"), 1, "no full reload");
      assert.equal(new URL(p.url()).search, `?month=${m1.slice(0, 7)}`, "the URL names the month");
      const y1 = await p.evaluate<number>("scrollY");
      assert.ok(Math.abs(y1 - y0) <= 2, `the scroll position is kept (${y0} -> ${y1}, page ${await p.evaluate<number>("document.documentElement.scrollHeight")})`);
      assert.match(await p.evaluate<string>(`document.querySelector("#svc h2").textContent`), new RegExp(`Spend by service, ${monthName(m1)}$`), "the lists redrew for the month");
      assert.equal(await p.evaluate<boolean>(`!!document.querySelector("details.excl")?.open || !document.querySelector("details.excl")`), true, "an open Excluded row stays open");
      assert.match(await p.evaluate<string>(`document.getElementById("hw-live").textContent`), new RegExp(label(m1)), "the change is announced");
      // ← goes one month further back; focus is not in an input.
      await p.keyboard.press("ArrowLeft");
      await showing(p, label(m2));
      // → comes forward again.
      await p.keyboard.press("ArrowRight");
      await showing(p, label(m1));
      // Back returns to the month before, in place.
      await p.goBack();
      await showing(p, label(m2));
      assert.equal(await p.evaluate<number>("window.__kept"), 1, "back is in place too");
      // Weekly, in place, then ←: the month switch keeps the grain (and the grain link kept the month).
      await p.click(`.ctl [data-param="grain"] a[href*="grain=week"]`);
      await p.waitForFunction(() => location.search.includes("grain=week") && !document.querySelector('main[aria-busy="true"]'), null, { timeout: 10_000 });
      assert.equal(await p.evaluate<number>("window.__kept"), 1, "the grain switch is in place");
      assert.equal(new URL(p.url()).searchParams.get("month"), m2.slice(0, 7), "the grain link kept the month");
      await p.keyboard.press("ArrowRight");
      await showing(p, label(m1));
      assert.equal(new URL(p.url()).searchParams.get("grain"), "week", "the month switch kept the grain");
      assert.match(await p.evaluate<string>(`document.querySelector("#chart h2").textContent`), /^Weekly spend by service/);
      assert.ok(logs.some((l) => l.includes("month_swap")), `the script logs its swaps: ${logs.join(" | ")}`);
      // The server logged the swapped fetches as such.
      assert.ok(a.logs.some((l) => l.event === "web_page" && l.via === "swap"), "the server logs swapped fetches");
    } finally {
      await browser.close();
    }
  });
});
