/**
 * Month by month: the overview and the drill-downs for any month with data (?month=YYYY-MM), full months against
 * full months, the current month against the same days of the last, and "n/a" instead of a multiple when the
 * earlier window starts before a source's first day of data. Over real HTTP behind the real login gate, reading a
 * real local Postgres seeded with SYNTHETIC data through a read-only login.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { compactUsd, dayRange } from "../src/dashboard/v2/html.ts";
import { connect, migrate, upsertFacts, type Db } from "../src/db.ts";
import { localDayOf, localToday } from "../src/local-day.ts";
import { denseDays } from "../src/spend/series.ts";
import { addDays, daysInMonth, fmtDay, isoDay } from "../src/time.ts";
import { DASH_YAML, seedDashboard, type Seeded } from "./dashboard-seed.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";
import { app, cookieHeader, cookiesOf, fakeIssuer, get, login, SESSION, type FakeIssuer } from "./web-helpers.ts";

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const RO_ROLE = "highwater_month_ro_test";
const RO_PASSWORD = "placeholder-ro-password";
const TZ = "America/Los_Angeles";

/** The synthetic set, no budgets, plus a source that started reading on the 2nd of last month. */
const YAML = DASH_YAML.replace("services:\n", "  late: { type: depot, price_per_minute: { default: 0.004 } }\nservices:\n") + "  late-tool: { name: Late tool, category: ci, primary_connector: late }\n";

const first = (day: string) => `${day.slice(0, 7)}-01`;
const prev = (m: string) => first(addDays(m, -1));
const last = (m: string) => addDays(m, daysInMonth(m) - 1);
const monthName = (m: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long" }).format(new Date(`${m}T00:00:00Z`));

describe("month by month (?month=YYYY-MM)", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let admin: Db;
  let cookie = "";
  let seeded: Seeded;
  const now = new Date();
  const today = isoDay(now);
  const localNow = localToday(now, TZ);
  const local = (d: string) => localDayOf(d, TZ, localNow);
  const m0 = first(localNow);
  const m1 = prev(m0);
  const m2 = prev(m1);
  const config = parseConfig(YAML);
  /** The late source's first day: the 2nd of last month. */
  const lateFrom = addDays(m1, 1);

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    admin = connect(URL_!);
    await admin.query("drop schema if exists public cascade; create schema public");
    await migrate(admin, MIGRATIONS);
    await admin.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${RO_ROLE}') then create role ${RO_ROLE} login password '${RO_PASSWORD}'; end if; end $$`);
    await admin.query(`grant usage on schema public to ${RO_ROLE}; grant select on all tables in schema public to ${RO_ROLE}`);
    seeded = await seedDashboard(admin, config, today, now);
    const late = denseDays(lateFrom, today).map((d) => ({ service: "late-tool", date: d, kind: "usage" as const, basis: "usage" as const, path: [{ kind: "project" as const, id: "p", name: "p" }], list: 7, discount: 0, net: 7, currency: "USD", quantity: null, unit: null }));
    await upsertFacts(admin, "late", "metered", late, 2, today);
    seeded.facts.push(...late.map((fact) => ({ connector: "late", fact })));
    const ro = new URL(URL_!);
    ro.username = RO_ROLE;
    ro.password = RO_PASSWORD;
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: ro.toString(), yaml: YAML });
    const { res } = await login(a);
    cookie = cookieHeader({ [SESSION]: cookiesOf(res)[SESSION] });
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await admin?.end();
  });

  const page = async (path: string) => {
    const res = await get(`${a.url}${path}`, cookie);
    return { status: res.status, body: await res.text() };
  };
  /** Counted spend (primary source only) of a service, or of every service, over local days [from, to]. */
  const total = (from: string, to: string, service?: string) => {
    const primary = new Map(config.services.map((s) => [s.id, s.primary_connector]));
    return seeded.facts
      .filter((x) => primary.get(x.fact.service) === x.connector && (!service || x.fact.service === service))
      .filter((x) => local(x.fact.date) >= from && local(x.fact.date) <= to)
      .reduce((t, x) => t + x.fact.net, 0);
  };
  /** The overview's service table, from its heading on. */
  const svcTable = (body: string) => body.slice(body.indexOf('id="svc"'));
  const rowOf = (body: string, name: string) => {
    const t = svcTable(body);
    const i = t.indexOf(`>${name}</a>`);
    assert.ok(i > 0, `${name} row`);
    return t.slice(i, t.indexOf("</tr>", i));
  };

  it("M1: a past month shows its full-month totals against the full month before, and says so", async () => {
    const o = await page(`/?month=${m1.slice(0, 7)}`);
    assert.equal(o.status, 200);
    assert.match(o.body, new RegExp(`Spend by service, ${monthName(m1)}<`), "the table is the month, not 'so far'");
    assert.ok(o.body.includes(`>${dayRange(m1, last(m1))}<`), `column ${dayRange(m1, last(m1))}`);
    assert.ok(o.body.includes(`vs ${monthName(m2)} (full month)`), "the comparison is the whole month before");
    assert.ok(o.body.includes(compactUsd(total(m1, last(m1)))), `hero tile is the full month, ${compactUsd(total(m1, last(m1)))}`);
    assert.ok(!o.body.includes(", projected"), "no projection for a month that is over");
    // The seed starts on the 21st or so of the month before last: that comparison is incomplete for every service.
    const since = fmtDay(local(seeded.facts.map((x) => x.fact.date).sort()[0]));
    assert.ok(rowOf(o.body, "CI runner").includes(`n/a (no data before ${since})`), `CI runner row: ${rowOf(o.body, "CI runner")}`);
  });

  it("M2: the current month is the default and keeps the same-days comparison, labeled", async () => {
    const o = await page("/");
    assert.equal(o.status, 200);
    const end = localNow;
    const sameEnd = [addDays(m1, Number(end.slice(8)) - 1), last(m1)].sort()[0];
    assert.match(o.body, new RegExp(`Spend by service, ${monthName(m0)} so far`));
    assert.ok(o.body.includes(`vs ${dayRange(m1, sameEnd)} (same days)`), `vs ${dayRange(m1, sameEnd)} (same days)`);
    assert.ok(/<td class="n"><span class="(up|down|muted)">[^<]*<\/span>/.test(rowOf(o.body, "CI runner")), "CI runner keeps its change against last month");
  });

  it("M3: a source with no data at the start of the earlier window shows n/a with its first day, never a multiple", async () => {
    const o = await page("/");
    const row = rowOf(o.body, "Late tool");
    assert.ok(row.includes(`n/a (no data before ${fmtDay(local(lateFrom))})`), `Late tool row: ${row}`);
    assert.doesNotMatch(row, /\d×|[+-]\d+%/, "no multiple and no percentage");
  });

  it("M4: the month selector: previous, the month, next, and a list of the months with data; links keep the page", async () => {
    const o = await page(`/?month=${m1.slice(0, 7)}`);
    assert.ok(o.body.includes('class="mnav"'), "selector on the overview");
    const nav = o.body.slice(o.body.indexOf('class="mnav"'), o.body.indexOf("</nav>", o.body.indexOf('class="mnav"')));
    assert.match(nav, new RegExp(`href="/\\?month=${m2.slice(0, 7)}"[^>]*>‹ ${monthName(m2)}`), "previous month");
    assert.match(nav, new RegExp(`href="/"[^>]*>${monthName(m0)} ›`), "next month is the current one: the default address");
    assert.match(nav, new RegExp(`${monthName(m1)} ${m1.slice(0, 4)}`));
    for (const m of [m0, m1, m2]) assert.ok(nav.includes(`${monthName(m)} ${m.slice(0, 4)}`), `${m} in the list`);
    assert.ok(!nav.includes(`${monthName(prev(m2))} ${prev(m2).slice(0, 4)}<`), "no month without data");
    // The current month: no next.
    const cur = await page("/");
    const cnav = cur.body.slice(cur.body.indexOf('class="mnav"'));
    assert.doesNotMatch(cnav.slice(0, cnav.indexOf("</nav>")), /›<\/a>/, "no next month after the current one");
    // A month with no data, or not a month, falls back to the current month.
    for (const q of ["?month=1999-01", "?month=nope", "?month=2999-01"]) assert.match((await page(`/${q}`)).body, new RegExp(`Spend by service, ${monthName(m0)} so far`), q);
    // Service links carry the month.
    assert.ok(svcTable(o.body).includes(`href="/service?id=ci-runner&amp;month=${m1.slice(0, 7)}"`), "service link keeps the month");
  });

  it("M5: the service drill-down follows the month, with the vs column on every line item", async () => {
    const s = await page(`/service?id=ci-runner&month=${m1.slice(0, 7)}`);
    assert.equal(s.status, 200);
    assert.ok(s.body.includes('class="mnav"'), "selector on the drill-down");
    assert.match(s.body, new RegExp(`href="/service\\?id=ci-runner&amp;month=${m2.slice(0, 7)}"`), "previous month keeps the service");
    assert.match(s.body, new RegExp(`By repo, ${monthName(m1)}<`));
    const webM1 = seeded.facts.filter((x) => x.connector === "ci" && x.fact.path[0].id === "web" && local(x.fact.date) >= m1 && local(x.fact.date) <= last(m1)).reduce((t, x) => t + x.fact.net, 0);
    const rt = s.body.slice(s.body.indexOf('id="rt"'));
    assert.ok(rt.includes(`vs ${monthName(m2)}`), "a vs column on the repos");
    assert.match(rt, /n\/a \(no data before/, "line items say why there is no change");
    assert.ok(rt.includes(new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(webM1)), `web's ${monthName(m1)} total`);
    const ch = s.body.slice(s.body.indexOf('id="ch"'));
    assert.ok(ch.includes(`vs ${monthName(m2)}`), "a vs column on the SKUs");
    // The current month: same days.
    const cur = await page("/service?id=ci-runner");
    const sameEnd = [addDays(m1, Number(localNow.slice(8)) - 1), last(m1)].sort()[0];
    assert.ok(cur.body.includes(`vs ${dayRange(m1, sameEnd)} (same days)`), "current month tile compares the same days");
    assert.ok(cur.body.slice(cur.body.indexOf('id="rt"')).includes(`vs ${dayRange(m1, sameEnd)}`), "and the repos too");
  });

  it("M6: no budget configured: no budget column anywhere, and no 'no budget set' on every row", async () => {
    const o = await page("/");
    assert.ok(!o.body.includes("Month budget"), "no budget column on the overview");
    assert.ok(!o.body.includes("no budget set"));
    const c = await page("/contributors?service=ci-runner");
    assert.equal(c.status, 200);
    assert.ok(!c.body.includes("no limit set"), "no budget column on the contributors page");
    assert.ok(c.body.includes("(same days)"), "line items keep their change against last month");
  });
});

describe("overview counts and the month-end projection", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  /** Three ways a service is billed: metered daily, one charge a month on a card, prepaid top-ups on a card. */
  const PYAML = `
version: 1
org: { name: Example Co, time_zone: UTC }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
  cards: { type: brex, merchants: [{ match: "example", service: monthly-tool }] }
services:
  metered-svc: { name: Metered svc, category: ci, primary_connector: ci }
  monthly-tool: { name: Monthly tool, category: ci, cost_type: card, primary_connector: cards }
  topups: { name: Top-ups, category: ci, cost_type: card, primary_connector: cards }
`;
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let admin: Db;
  let cookie = "";
  const now = new Date();
  const today = isoDay(now);
  const m0 = first(today);
  const m1 = prev(m0);
  const d = Number(today.slice(8));
  const D = daysInMonth(m0);
  /** One fact; `service` decides the path kind. */
  const fact = (service: string, date: string, net: number, path: { kind: "repo" | "sku" | "other"; id: string; name: string }[]) => ({ service, date, kind: "usage" as const, basis: service === "metered-svc" ? ("usage" as const) : ("charge" as const), path, list: net, discount: 0, net, currency: "USD", quantity: null, unit: null });

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    admin = connect(URL_!);
    await admin.query("drop schema if exists public cascade; create schema public");
    await migrate(admin, MIGRATIONS);
    await admin.query(`grant usage on schema public to ${RO_ROLE}; grant select on all tables in schema public to ${RO_ROLE}`);
    const config = parseConfig(PYAML);
    const { syncRegistry } = await import("../src/db.ts");
    await syncRegistry(admin, config);
    // Metered: $10 a day from last month on, split over two repos that share one SKU.
    const metered = denseDays(m1, today).flatMap((day) => ["web", "docs"].map((repo) => fact("metered-svc", day, 5, [{ kind: "repo", id: repo, name: repo }, { kind: "sku", id: "linux", name: "linux" }])));
    await upsertFacts(admin, "ci", "metered", metered, 2, today);
    // A $700 monthly charge, two days ago (inside the last 7 days) and on the same day last month.
    const charge = addDays(today, -2);
    const monthly = [charge, addDays(m1, Number(charge.slice(8)) - 1)].map((day) => fact("monthly-tool", day, 700, [{ kind: "other", id: "plan", name: "Plan" }]));
    // Top-ups: $100 on five days of last month, and on day 1 and 2 of this month.
    const topups = [1, 5, 10, 15, 20].map((n) => addDays(m1, n - 1)).concat([m0, addDays(m0, 1)]).map((day) => fact("topups", day, 100, [{ kind: "other", id: "topup", name: "Top-up" }]));
    await upsertFacts(admin, "cards", "card", [...monthly, ...topups], 2, today);
    const ro = new URL(URL_!);
    ro.username = RO_ROLE;
    ro.password = RO_PASSWORD;
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: ro.toString(), yaml: PYAML });
    const { res } = await login(a);
    cookie = cookieHeader({ [SESSION]: cookiesOf(res)[SESSION] });
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await admin?.end();
  });

  it("P1: line-item counts are distinct names: one SKU under two repos is 1 SKU", { skip: d < 3 ? "needs day 3 of the month" : false }, async () => {
    const body = await (await get(`${a.url}/`, cookie)).text();
    const t = body.slice(body.indexOf('id="svc"'));
    const row = t.slice(t.indexOf(">Metered svc</a>"), t.indexOf("</td>", t.indexOf(">Metered svc</a>")));
    assert.match(row, /2 repos · 1 SKU</, row);
  });

  it("P2: the projection goes by how each service is billed: metered at the last 7 days' rate, a monthly charge at last month's level, top-ups at this month's rate", { skip: d < 3 ? "needs day 3 of the month" : false }, async () => {
    const body = await (await get(`${a.url}/`, cookie)).text();
    const expected = 10 * D + 700 + (200 / d) * D;
    const row = body.slice(body.indexOf(", projected</td>"), body.indexOf("</tr>", body.indexOf(", projected</td>")));
    assert.ok(row.includes(`>${new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Math.round(expected)).replace(/^/, "$")}<`), `projected ${Math.round(expected)}: ${row}`);
  });
});

describe("the one Excluded row", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  const XYAML = `
version: 1
org: { name: Example Co, time_zone: UTC }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
services:
  metered-svc: { name: Metered svc, category: ci, primary_connector: ci }
`;
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let admin: Db;
  let cookie = "";
  const now = new Date();
  const today = isoDay(now);
  const m0 = first(today);
  const m1 = prev(m0);
  const usage = (date: string, net: number, path: { kind: "repo" | "other" | "account"; id: string; name: string }[]) => ({ service: "metered-svc", date, kind: "usage" as const, basis: "usage" as const, path, list: net, discount: 0, net, currency: "USD", quantity: null, unit: null });
  /** Excluded facts (an account pattern) and held card charges, this month and last; one unclassified charge that is not excluded. */
  const excludedFacts = [
    usage(m0, 40, [{ kind: "other", id: "northwind", name: 'Matches "Northwind"' }, { kind: "account", id: "a1", name: "Northwind GRI 1" }]),
    usage(today, 2.5, [{ kind: "other", id: "northwind", name: 'Matches "Northwind"' }, { kind: "account", id: "a2", name: "Northwind GRI 2" }]),
    usage(m1, 99, [{ kind: "other", id: "northwind", name: 'Matches "Northwind"' }, { kind: "account", id: "a1", name: "Northwind GRI 1" }]),
  ];
  const held = [
    { id: "h1", day: m0, merchant: "SPACESHIP.COM", amount: 1500, disposition: "excluded", reason: "asset purchase" },
    { id: "h2", day: today, merchant: "EXAMPLE AIR", amount: 450, disposition: "excluded", reason: "travel" },
    { id: "h3", day: m1, merchant: "EXAMPLE AIR", amount: 300, disposition: "excluded", reason: "travel" },
    { id: "h4", day: today, merchant: "MYSTERY LLC", amount: 77, disposition: "unclassified", reason: null },
  ];
  const sumFor = (from: string, to: string) =>
    excludedFacts.filter((f) => f.date >= from && f.date <= to).reduce((t, f) => t + f.net, 0) + held.filter((h) => h.disposition === "excluded" && h.day >= from && h.day <= to).reduce((t, h) => t + h.amount, 0);

  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    admin = connect(URL_!);
    await admin.query("drop schema if exists public cascade; create schema public");
    await migrate(admin, MIGRATIONS);
    await admin.query(`grant usage on schema public to ${RO_ROLE}; grant select on all tables in schema public to ${RO_ROLE}`);
    const { syncRegistry } = await import("../src/db.ts");
    await syncRegistry(admin, parseConfig(XYAML));
    await upsertFacts(admin, "ci", "metered", denseDays(m1, today).map((d) => usage(d, 10, [{ kind: "repo", id: "web", name: "web" }])), 2, today);
    await upsertFacts(admin, "ci/excluded", "metered", excludedFacts, 2, today);
    for (const h of held) await admin.query("insert into held_charge (connector, external_id, day, merchant, amount, disposition, reason) values ('cards', $1, $2, $3, $4, $5, $6)", [h.id, h.day, h.merchant, h.amount, h.disposition, h.reason]);
    const ro = new URL(URL_!);
    ro.username = RO_ROLE;
    ro.password = RO_PASSWORD;
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: ro.toString(), yaml: XYAML });
    const { res } = await login(a);
    cookie = cookieHeader({ [SESSION]: cookiesOf(res)[SESSION] });
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await admin?.end();
  });
  const body = async (path: string) => (await get(`${a.url}${path}`, cookie)).text();
  const excludedOf = (b: string) => [...b.matchAll(/data-excluded="([^"]+)"/g)].map((x) => Number(x[1]));

  it("X1: one Excluded row at the bottom of Spend by service, equal to every excluded fact and charge of the month shown, not in the totals", async () => {
    const o = await body("/");
    assert.deepEqual(excludedOf(o), [sumFor(m0, today)], "exactly one row, this month's sum");
    const t = o.slice(o.indexOf('id="svc"'));
    assert.ok(t.indexOf('<summary>Excluded <span class="tag adm"><span aria-hidden="true">[admin]</span>') > t.indexOf(">Metered svc</a>"), "under the services");
    for (const k of ["asset purchase", "travel", 'Matches "Northwind"', "SPACESHIP.COM", "Northwind GRI 2"]) assert.ok(t.includes(k.replace(/"/g, "&quot;")), `breakdown names ${k}`);
    assert.ok(!t.includes("MYSTERY LLC"), "an unclassified charge is not excluded spend");
    // Not counted: the month total is the metered service's alone.
    assert.ok(o.includes(`>${compactUsd(10 * Number(today.slice(8)))}<`), "hero tile has no excluded spend");
    const past = await body(`/?month=${m1.slice(0, 7)}`);
    assert.deepEqual(excludedOf(past), [sumFor(m1, addDays(m0, -1))], "the month selected");
  });

  it("X2: no Excluded row or excluded source anywhere else", async () => {
    for (const p of ["/service?id=metered-svc", "/contributors?service=metered-svc", "/alerts"]) {
      const b = await body(p);
      assert.ok(!/excluded/i.test(b.replace(/<style>[\s\S]*?<\/style>/, "")), `${p} names no excluded spend`);
    }
  });
});
