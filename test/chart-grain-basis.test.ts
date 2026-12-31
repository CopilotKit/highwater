/**
 * The spend chart's grain (?grain=day|week|month) and basis (?basis=accrued|cash), over real HTTP behind the real login
 * gate, reading a real local Postgres seeded with SYNTHETIC data:
 *  - G1 weeks are Monday to Sunday on the org's local calendar, never by UTC day;
 *  - G2 cash is what cards and invoices charged on their posted days (payment-only facts included), accrued is the
 *    counted spend; a service with spend but no charge is named under "No payment data", never estimated;
 *  - G3 the monthly grain shows each month with data, its totals the accrued month totals;
 *  - G4 grain and basis are real links, and the month links keep them (and they keep the month);
 *  - G5 the open month (or week) is "(so far)" through its last local day, and not once that day is over.
 */
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { dayRange, money } from "../src/dashboard/v2/html.ts";
import { calendar, chartBuckets, periodFor } from "../src/dashboard/v2/model.ts";
import { connect, migrate, syncRegistry, upsertFacts, type Db } from "../src/db.ts";
import { localDayOf, localToday } from "../src/local-day.ts";
import { addDays, daysInMonth, fmtDay, isoDay } from "../src/time.ts";
import { CI_CHARGE, DASH_YAML, seedDashboard, type Seeded } from "./dashboard-seed.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";
import { app, cookieHeader, cookiesOf, fakeIssuer, get, login, SESSION, type FakeIssuer } from "./web-helpers.ts";

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const first = (day: string) => `${day.slice(0, 7)}-01`;
const prev = (m: string) => first(addDays(m, -1));
const last = (m: string) => addDays(m, daysInMonth(m) - 1);
const monthName = (m: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long" }).format(new Date(`${m}T00:00:00Z`));
const dow = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
const dollars = (s: string) => Number(s.replace(/[$,]/g, ""));

/** The chart card's table view: each row's first cell and its total. */
function chartRows(body: string): { label: string; total: number }[] {
  const card = body.slice(body.indexOf('id="chart"'));
  const tv = card.slice(card.indexOf('<details class="tv">'), card.indexOf("</details>"));
  return [...tv.matchAll(/<tr><td>([^<]*)<\/td>(?:<td class="n">[^<]*<\/td>)*<td class="n"><b>([^<]*)<\/b><\/td><\/tr>/g)].map((x) => ({ label: x[1].replaceAll("&amp;", "&"), total: dollars(x[2]) }));
}
const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 0.6, `${what}: ${a} vs ${b}`);

/** A fresh database, a login, and a page reader. */
async function setup(yaml: string, seed: (db: Db) => Promise<void>) {
  refuseUnlessTestDatabase(URL_!);
  const admin = connect(URL_!);
  await admin.query("drop schema if exists public cascade; create schema public");
  await migrate(admin, MIGRATIONS);
  await seed(admin);
  const issuer = await fakeIssuer();
  const a = await app(issuer, { dbUrl: URL_!, yaml });
  const { res } = await login(a);
  const cookie = cookieHeader({ [SESSION]: cookiesOf(res)[SESSION] });
  const page = async (path: string) => {
    const r = await get(`${a.url}${path}`, cookie);
    return { status: r.status, body: await r.text() };
  };
  return { admin, issuer, a, page };
}
type Setup = Awaited<ReturnType<typeof setup>>;

describe("weeks on the local calendar (?grain=week)", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  // Auckland is UTC+12/+13: a UTC day's midpoint (12:00 UTC) is the next local day, so a vendor Sunday is a local Monday.
  const TZ = "Pacific/Auckland";
  const YAML = `
version: 1
org: { name: Example Co, time_zone: ${TZ} }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
services:
  metered-svc: { name: Metered svc, category: ci, primary_connector: ci }
`;
  const now = new Date();
  const today = isoDay(now);
  // A vendor (UTC) Sunday about three weeks back, and the Saturday before it.
  const sunday = addDays(today, -((dow(today) + 7) % 7) - 21);
  const saturday = addDays(sunday, -1);
  let s: Setup;
  before(async () => {
    s = await setup(YAML, async (db) => {
      await syncRegistry(db, parseConfig(YAML));
      const fact = (date: string, net: number) => ({ service: "metered-svc", date, kind: "usage" as const, basis: "usage" as const, path: [{ kind: "repo" as const, id: "web", name: "web" }], list: net, discount: 0, net, currency: "USD", quantity: null, unit: null });
      await upsertFacts(db, "ci", "metered", [fact(saturday, 1), fact(sunday, 100)], 2, today);
    });
  });
  after(async () => {
    await s?.a.close();
    s?.issuer.server.close();
    await s?.admin.end();
  });

  it("G1: a vendor Sunday that is a local Monday starts the next local week; weeks run Monday to Sunday locally", async () => {
    const localToday_ = localToday(now, TZ);
    const localSun = localDayOf(sunday, TZ, localToday_);
    const localSat = localDayOf(saturday, TZ, localToday_);
    assert.equal(dow(localSun), 1, `the vendor Sunday ${sunday} is local Monday ${localSun}`);
    const o = await s.page("/?grain=week&span=3");
    assert.equal(o.status, 200);
    const rows = chartRows(o.body);
    const weeks = chartBuckets(periodFor(calendar(localToday_), 3), "week").length;
    assert.equal(rows.length, weeks, `${weeks} weeks over three months: ${rows.map((r) => r.label).join(" | ")}`);
    for (const r of rows) assert.match(r.label, /^Week of /);
    const weekOf = (monday: string) => rows.find((r) => r.label.startsWith(`Week of ${dayRange(monday, addDays(monday, 6))}`));
    // By UTC both days are one week (Mon..Sun ending on the vendor Sunday); locally the $100 opens the next week.
    const sunWeek = weekOf(localSun);
    const satWeek = weekOf(addDays(localSat, -6));
    assert.ok(sunWeek && satWeek, "both local weeks are shown");
    near(sunWeek.total, 100, `week of ${localSun}`);
    near(satWeek.total, 1, `week of ${addDays(localSat, -6)}`);
  });
});

describe("the last day of a month or week is still so far", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  const newest = async (at: string, path: string): Promise<string[]> => {
    const now = new Date(at);
    mock.timers.enable({ apis: ["Date"], now });
    let s: Setup | undefined;
    try {
      s = await setup(DASH_YAML, async (db) => {
        await seedDashboard(db, parseConfig(DASH_YAML), isoDay(now), now);
      });
      return chartRows((await s.page(path)).body).map((r) => r.label).slice(0, 2);
    } finally {
      await s?.a.close();
      s?.issuer.server.close();
      await s?.admin.end();
      mock.timers.reset();
    }
  };
  const MONTHS = "/?span=3&grain=month";

  it("G5: Dec 31 at noon Pacific: December is so far", async () => {
    assert.deepEqual(await newest("2026-12-31T20:00:00Z", MONTHS), ["December 2026 (so far)", "November 2026"]);
  });

  it("G5: Dec 31 at 5 PM Pacific, already January in UTC: December is so far", async () => {
    assert.deepEqual(await newest("2027-01-01T01:00:00Z", MONTHS), ["December 2026 (so far)", "November 2026"]);
  });

  it("G5: Jan 1 at 12:30 AM Pacific: December is whole, January is so far", async () => {
    assert.deepEqual(await newest("2027-01-01T08:30:00Z", MONTHS), ["January 2027 (so far)", "December 2026"]);
  });

  it("G5: a Sunday, the week's last day: the week is so far", async () => {
    assert.match((await newest("2026-12-27T20:00:00Z", "/?grain=week"))[0], /^Week of .* \(so far\)$/);
  });
});

describe("cash and accrued, monthly grain, and the links (?basis=, ?grain=)", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  const TZ = "America/Los_Angeles";
  const now = new Date();
  const today = isoDay(now);
  const localNow = localToday(now, TZ);
  const local = (d: string) => localDayOf(d, TZ, localNow);
  const m0 = first(localNow);
  const m1 = prev(m0);
  const config = parseConfig(DASH_YAML);
  let seeded: Seeded;
  let s: Setup;
  before(async () => {
    s = await setup(DASH_YAML, async (db) => {
      seeded = await seedDashboard(db, config, today, now);
    });
  });
  after(async () => {
    await s?.a.close();
    s?.issuer.server.close();
    await s?.admin.end();
  });

  const primary = new Map(config.services.map((x) => [x.id, x.primary_connector]));
  const inDays = (from: string, to: string) => (x: Seeded["facts"][number]) => local(x.fact.date) >= from && local(x.fact.date) <= to;
  type Fact = Seeded["facts"][number];
  const isAccrued = (x: Fact) => primary.get(x.fact.service) === x.connector;
  const isCash = (x: Fact) => x.fact.basis === "charge" || x.fact.basis === "invoice";
  const accrued = (from: string, to: string) => seeded.facts.filter(isAccrued).filter(inDays(from, to)).reduce((t, x) => t + x.fact.net, 0);
  const cash = (from: string, to: string) => seeded.facts.filter(isCash).filter(inDays(from, to)).reduce((t, x) => t + x.fact.net, 0);
  // Each daily row shows its local day's total as money() does (whole dollars from $100), so the rows' sum drifts from
  // the exact month total by the rounding of every row. Compare each row with its local day, rounded the same way.
  const shownDays = (pick: (x: Fact) => boolean, from: string, to: string) => {
    const days = new Map<string, number>();
    for (const x of seeded.facts.filter(pick).filter(inDays(from, to))) {
      const d = fmtDay(local(x.fact.date));
      days.set(d, (days.get(d) ?? 0) + x.fact.net);
    }
    return new Map([...days].map(([d, n]) => [d, dollars(money(n))]));
  };
  const sameDays = (rows: { label: string; total: number }[], days: Map<string, number>, what: string) => {
    for (const d of days.keys()) assert.ok(rows.some((r) => r.label === d), `${what}: a row for ${d}`);
    for (const r of rows) near(r.total, days.get(r.label) ?? 0, `${what} ${r.label}`);
  };

  it("G2: cash is the charges on their posted days (payment-only ones too); accrued is the counted spend; no payment data is named", async () => {
    for (const m of [m1, m0]) {
      const to = m === m0 ? localNow : last(m);
      const q = m === m0 ? "" : `&month=${m.slice(0, 7)}`;
      const acc = await s.page(`/?basis=accrued${q}`);
      const csh = await s.page(`/?basis=cash${q}`);
      assert.equal(csh.status, 200);
      sameDays(chartRows(acc.body), shownDays(isAccrued, m, to), `${monthName(m)} accrued`);
      sameDays(chartRows(csh.body), shownDays(isCash, m, to), `${monthName(m)} cash`);
      assert.ok(cash(m, to) !== accrued(m, to), "the fixture month tells them apart");
      assert.match(csh.body, /Cash \(as charged\)<\/b>: what was actually charged and when/, "the subtitle says what cash is");
      assert.match(acc.body, /<b>Accrued<\/b>: spend on the day it happened/, "and what accrued is");
      const nopay = /<span data-nopay>No payment data: ([^<]*) \(left out, not estimated\)/.exec(csh.body)?.[1] ?? "";
      assert.ok(nopay.includes("Build cache"), `metered with no charge is named: "${nopay}"`);
      assert.ok(!nopay.includes("Hosting"), "a service with charges is not");
    }
    // The CI runner's card charge (today, payment-only: never in accrued) is in this month's cash.
    assert.ok(cash(m0, localNow) >= CI_CHARGE, "the payment-only charge counts as cash");
  });

  it("G3: the monthly grain shows each month of the span, to the month shown, with its accrued total; 12 months default to it", async () => {
    const o = await s.page("/?span=3&grain=month");
    const rows = chartRows(o.body);
    const months = [m0, m1, prev(m1)];
    assert.deepEqual(rows.map((r) => r.label.replace(/ \(so far\)$/, "")), months.map((m) => `${monthName(m)} ${m.slice(0, 4)}`), "newest first in the table");
    assert.match(rows[0].label, /\(so far\)$/, "the current month is marked so far");
    for (const [i, m] of months.entries()) near(rows[i].total, accrued(m, m === m0 ? localNow : last(m)), `${monthName(m)}`);
    assert.match(o.body, /<h2>Monthly spend by service<\/h2>/);
    const y = await s.page("/?span=12");
    assert.equal(chartRows(y.body).length, 12, "twelve monthly bars");
    assert.match(y.body, /data-param="grain"><a href="\/\?span=12&amp;grain=day">Daily<\/a><a href="\/\?span=12&amp;grain=week">Weekly<\/a><span class="on" aria-current="true">Monthly<\/span>/, "monthly by default, daily still reachable");
  });

  it("R1: span 1 shows the month only: no day of another month in any chart or table view", async () => {
    const q = `month=${m1.slice(0, 7)}`;
    const inMonth = (label: string) => label.startsWith(monthName(m1).slice(0, 3));
    for (const path of [`/?${q}`, `/service?id=ci-runner&${q}`]) {
      const b = (await s.page(path)).body;
      const tvs = [...b.matchAll(/<details class="tv"><summary>([^<]*)<\/summary>([\s\S]*?)<\/details>/g)];
      assert.ok(tvs.length > 0, `${path}: table views`);
      for (const [, summary, table] of tvs) {
        const days = [...table.matchAll(/<tr><td>([A-Z][a-z]{2} \d{1,2})<\/td>/g)].map((x) => x[1]);
        assert.ok(days.length > 0, `${path}: ${summary} has days`);
        for (const d of days) assert.ok(inMonth(d), `${path}: ${summary} shows ${d}, outside ${monthName(m1)}`);
        assert.doesNotMatch(summary, /last \d+ days/, `${path}: the label is the period, not "${summary}"`);
      }
      const svgDays = [...b.matchAll(/class="tick">([A-Z][a-z]{2} \d{1,2})</g)].map((x) => x[1]);
      for (const d of svgDays) assert.ok(inMonth(d), `${path}: axis label ${d} outside ${monthName(m1)}`);
      assert.doesNotMatch(b, /stroke-dasharray="3 3"/, `${path}: no month divider in one month`);
    }
    const sv = (await s.page(`/service?id=ci-runner&${q}`)).body;
    assert.match(sv, new RegExp(`Table view \\(${dayRange(m1, last(m1)).replace(/[()]/g, "\\$&")}, ${daysInMonth(m1)} days\\)`), "the table view names the month");
  });

  it("R2: span 3 covers three months: dividers, one column per earlier month (the month shown first), a range tile", async () => {
    const m2 = prev(m1);
    const sv = (await s.page(`/service?id=ci-runner&month=${m1.slice(0, 7)}&span=3`)).body;
    assert.match(sv, /stroke-dasharray="3 3"/, "month dividers on the daily chart");
    const rt = sv.slice(sv.indexOf('id="rt"'));
    const heads = [...rt.slice(0, rt.indexOf("</tr>")).matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((x) => x[1]);
    assert.ok(heads.indexOf(monthName(m2)) > heads.indexOf(`vs ${monthName(m2)}`) && heads.includes(monthName(prev(m2))), `month columns after the selected month: ${heads.join(" | ")}`);
    assert.match(sv, new RegExp(`${monthName(prev(m2))} – ${monthName(m1)}, 3 months`), "a range tile");
    assert.match(sv, /n\/a \(no data before/, "a range that starts before the data says so");
    const ov = (await s.page(`/?month=${m1.slice(0, 7)}&span=3`)).body;
    const svc = ov.slice(ov.indexOf('id="svc"'));
    assert.ok(svc.slice(0, svc.indexOf("</tr>")).includes(`<th class="n">${monthName(m2)}</th><th class="n">${monthName(prev(m2))}</th>`), "the services table gains the earlier months");
  });

  it("G4: grain and basis are real links in the bar; the month links keep them, and they keep the month; no 'other grains' stub", async () => {
    const o = await s.page("/?grain=week&basis=cash");
    const bar = o.body.slice(o.body.indexOf('class="ctl"'), o.body.indexOf('id="hw-live"') > 0 ? o.body.indexOf("</div></div>", o.body.indexOf('class="ctl"')) : undefined);
    assert.ok(!o.body.includes("other grains"), "the not-yet chip is gone");
    assert.match(bar, /data-param="grain"><a href="\/\?basis=cash">Daily<\/a><span class="on" aria-current="true">Weekly<\/span><a href="\/\?grain=month&amp;basis=cash">Monthly<\/a>/, "grain links keep the basis");
    assert.match(bar, /data-param="basis"><a href="\/\?grain=week">Accrued<\/a><span class="on" aria-current="true">Cash \(as charged\)<\/span>/, "basis links keep the grain");
    const prevHref = /data-step="prev" href="([^"]+)"/.exec(bar)?.[1]?.replaceAll("&amp;", "&");
    assert.equal(prevHref, `/?grain=week&basis=cash&month=${m1.slice(0, 7)}`, "the month link keeps grain and basis");
    const p = await s.page(prevHref);
    assert.match(p.body, /<span class="on" aria-current="true">Weekly<\/span>/);
    assert.match(p.body, /<span class="on" aria-current="true">Cash \(as charged\)<\/span>/);
    assert.match(p.body, new RegExp(`<a href="/\\?basis=cash&amp;month=${m1.slice(0, 7)}">Daily</a>`), "and the grain links keep the month");
    assert.equal(/data-step="next" href="([^"]+)"/.exec(p.body)?.[1]?.replaceAll("&amp;", "&"), "/?grain=week&basis=cash", "next is the current month, still weekly and cash");
    const sv = await s.page(`/service?id=ci-runner&grain=month&basis=cash`);
    assert.equal(sv.status, 200);
    assert.match(sv.body, /<h2>Monthly spend, as charged, /, "the service page follows grain and basis");
    assert.match(sv.body, /<span class="on" aria-current="true">Monthly<\/span>/);
    // money() of the seeded charge, on the service page's table view.
    assert.ok(sv.body.includes(money(CI_CHARGE)), "the service's card charge is its cash");
  });
});
