/**
 * Dashboard v2 (the approved prototype's layout) at the root paths, over real HTTP behind the real login gate (fake
 * OpenID Connect issuer), reading a real local Postgres seeded with SYNTHETIC data through a read-only login.
 */
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { escapeHtml } from "../src/dashboard/html.ts";
import { money } from "../src/dashboard/v2/html.ts";
import { costSorts, list, changeOf } from "../src/dashboard/table.ts";
import { compactUsd, v2WindowStart } from "../src/dashboard/v2/model.ts";
import { connect, migrate, upsertFacts, type Db } from "../src/db.ts";
import { localDayOf, localToday } from "../src/local-day.ts";
import { addDays } from "../src/time.ts";
import { isoDay } from "../src/time.ts";
import { CI_CHARGE, DASH_YAML, HOSTILE_REPO, seedDashboard, type Seeded } from "./dashboard-seed.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";
import { app, cookieHeader, cookiesOf, fakeIssuer, get, login, SESSION, type FakeIssuer } from "./web-helpers.ts";

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const V2_ROUTES = ["/", "/service?id=ci-runner", "/contributors?service=ci-runner", "/alerts"];
const RO_ROLE = "highwater_dash_ro_test";
const RO_PASSWORD = "placeholder-ro-password";

/** The seed set plus budgets and an owner rule, so v2's budget meters and owners have something to show. */
/** Nine more small services, so the overview's service list (cap 10) has more than it shows. */
const EXTRA = Array.from({ length: 9 }, (_, i) => `extra-${i + 1}`);
const V2_YAML = `${DASH_YAML}${EXTRA.map((id, i) => `  ${id}: { name: Extra ${String.fromCharCode(73 - i)}, category: ci, primary_connector: builds }\n`).join("")}budgets:
  - { scope: { service: ci-runner }, monthly: 1000 }
  - { scope: { service: build-cache }, monthly: 5000 }
  - { scope: { service: ci-runner, kind: repo, name: web }, monthly: 900 }
contributors:
  - { match: { service: ci-runner, kind: repo, name: web }, set: { owner: alex } }
`;

async function signIn(a: { url: string }): Promise<string> {
  const { res } = await login(a);
  const session = cookiesOf(res)[SESSION];
  assert.ok(session, "signed in");
  return cookieHeader({ [SESSION]: session });
}

describe("dashboard v2 helpers", () => {
  it("V0: compact money and the v2 read window", () => {
    assert.equal(compactUsd(99_900), "$99.9K");
    assert.equal(compactUsd(272_230), "$272.2K");
    assert.equal(compactUsd(1_250_000), "$1.25M");
    assert.equal(compactUsd(9_999), "$9,999");
    assert.equal(compactUsd(950), "$950");
    assert.equal(compactUsd(12.5), "$12.50");
    assert.equal(money(548), "$548");
    assert.equal(money(31.4), "$31.40");
    // Two calendar months back, or 120 days for the spike replay, whichever is earlier.
    assert.equal(v2WindowStart("2026-12-12"), "2026-08-15");
  });
});

describe("sortable, expandable lists (table.ts)", () => {
  type Row = { name: string; cost: number; before: number; last: string | null };
  const rows: Row[] = [
    { name: "beta", cost: 30, before: 10, last: "2026-12-02" },
    { name: "alpha", cost: 50, before: 50, last: "2026-12-09" },
    { name: "Delta", cost: 5, before: 0, last: null },
    { name: "gamma", cost: 20, before: 40, last: "2026-12-11" },
  ];
  const sorts = costSorts<Row>({ cost: (r) => r.cost, name: (r) => r.name, change: (r) => changeOf(r.cost, r.before), recent: (r) => r.last });
  const spec = { key: "x", cap: 2, sorts, noun: "rows" };
  const at = (q: string) => new URL(`http://local/v2/page?id=svc${q}`);
  const names = (q: string) => list(at(q), spec, rows).rows.map((r) => r.name);

  it("L1: default is highest cost first, capped, with a Show all link that keeps the page's parameters", () => {
    const l = list(at(""), spec, rows);
    assert.deepEqual(l.rows.map((r) => r.name), ["alpha", "beta"]);
    assert.equal(l.hidden, 2);
    assert.deepEqual(l.rest.map((r) => r.name), ["gamma", "Delta"]);
    assert.match(l.toggle.value, /href="\/v2\/page\?id=svc&amp;x_all=1#x">Show all rows \(4\)</);
    assert.match(l.controls.value, /<b aria-current="true">Highest cost<\/b>/);
  });

  it("L2: each sort orders the rows", () => {
    assert.deepEqual(names("&x_all=1"), ["alpha", "beta", "gamma", "Delta"]);
    assert.deepEqual(names("&x_all=1&x_sort=cost-asc"), ["Delta", "gamma", "beta", "alpha"]);
    assert.deepEqual(names("&x_all=1&x_sort=name"), ["alpha", "beta", "Delta", "gamma"]);
    // Biggest rise first; new (nothing before) above any finite rise.
    assert.deepEqual(names("&x_all=1&x_sort=change"), ["Delta", "beta", "alpha", "gamma"]);
    // Most recent first; no date last.
    assert.deepEqual(names("&x_all=1&x_sort=recent"), ["gamma", "alpha", "beta", "Delta"]);
    assert.deepEqual(names("&x_sort=bogus"), ["alpha", "beta"], "an unknown sort falls back to the default");
  });

  it("L3: the chosen sort survives expanding and collapsing, and is marked", () => {
    const l = list(at("&x_sort=name"), spec, rows);
    assert.deepEqual(l.rows.map((r) => r.name), ["alpha", "beta"]);
    assert.match(l.toggle.value, /href="\/v2\/page\?id=svc&amp;x_sort=name&amp;x_all=1#x"/);
    assert.match(l.controls.value, /<b aria-current="true">Name A–Z<\/b>/);
    const open = list(at("&x_sort=name&x_all=1"), spec, rows);
    assert.equal(open.rows.length, 4);
    assert.match(open.toggle.value, /href="\/v2\/page\?id=svc&amp;x_sort=name#x">Show top 2</);
    // Choosing a sort keeps the expansion.
    assert.match(open.controls.value, /href="\/v2\/page\?id=svc&amp;x_sort=cost-asc&amp;x_all=1#x">Lowest cost</);
  });

  it("L4: nothing to expand under the cap, nothing to sort with one row", () => {
    const l = list(at(""), { ...spec, cap: 10 }, rows);
    assert.equal(l.toggle.value, "");
    assert.equal(list(at(""), spec, rows.slice(0, 1)).controls.value, "");
  });
});

describe("vendor days on the local calendar (local-day.ts)", () => {
  it("T1: a UTC day lands on the local date of its midpoint, and the open bucket on today so far", () => {
    // Pacific: the UTC day 12-12 runs 4 PM Dec 11 to 4 PM Dec 12; its midpoint is 4 AM Dec 12.
    assert.equal(localDayOf("2026-12-12", "America/Los_Angeles", "2026-12-12"), "2026-12-12");
    // At 5 PM Dec 12 Pacific the UTC day 12-13 has begun; its midpoint is tomorrow, so it shows as today so far.
    assert.equal(localDayOf("2026-12-13", "America/Los_Angeles", "2026-12-12"), "2026-12-12");
    // After local midnight it is its own day.
    assert.equal(localDayOf("2026-12-13", "America/Los_Angeles", "2026-12-13"), "2026-12-13");
    // Across a month end: the bucket that starts at 4 PM Dec 31 Pacific is December's until midnight.
    assert.equal(localDayOf("2027-01-01", "America/Los_Angeles", "2026-12-31"), "2026-12-31");
    // East of UTC+12 the midpoint is already the next local date.
    assert.equal(localDayOf("2026-12-12", "Pacific/Kiritimati", "2026-12-20"), "2026-12-13");
    assert.equal(localToday(new Date("2026-12-13T00:55:00Z"), "America/Los_Angeles"), "2026-12-12");
  });
});

describe("dashboard v2 routes need a login", () => {
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  before(async () => {
    issuer = await fakeIssuer();
    a = await app(issuer, { yaml: V2_YAML });
  });
  after(async () => {
    await a.close();
    issuer.server.close();
  });

  it("V1: every v2 route sends a request without a session to the login, and renders nothing", async () => {
    for (const r of V2_ROUTES) {
      const res = await get(`${a.url}${r}`);
      assert.equal(res.status, 302, r);
      assert.equal(res.headers.get("location"), `/auth/login?return_to=${encodeURIComponent(r)}`, r);
    }
    assert.equal(a.logs.filter((l) => l.event === "web_page").length, 0, "no page rendered without a login");
  });
  
  it("V1b: the old /v2 addresses move permanently to v2 at the root, query kept; nothing else is redirected (v1's /payments is gone)", async () => {
    const moved: [string, string][] = [
      ["/v2", "/"],
      ["/v2/", "/"],
      ["/v2/?svc_all=1", "/?svc_all=1"],
      ["/v2/service?id=ci-runner", "/service?id=ci-runner"],
      ["/v2/contributors?service=ci-runner", "/contributors?service=ci-runner"],
      ["/v2/alerts?state=closed&al_sort=opened", "/alerts?state=closed&al_sort=opened"],
    ];
    a.logs.length = 0;
    for (const [from, to] of moved) {
      const res = await get(`${a.url}${from}`);
      assert.equal(res.status, 301, from);
      assert.equal(res.headers.get("location"), to, from);
    }
    assert.deepEqual(a.logs.filter((l) => l.event === "web_moved").map((l) => [l.path, l.to]), moved.map(([f, t]) => [f.split("?")[0], t.split("?")[0]]));
    // Not a known page under /v2/, or a path that would leave the site: no redirect, the login gate as usual.
    for (const r of ["/v2/nope", "/v2//evil.example.com", "/v2/v2/", "/payments"]) assert.equal((await get(`${a.url}${r}`)).status, 302, r);
    assert.equal(a.logs.filter((l) => l.event === "web_page").length, 0, "no page rendered without a login");
  });
});

describe("dashboard v2 on Postgres (read-only login, synthetic data)", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  let admin: Db;
  let cookie = "";
  let seeded: Seeded;
  // A fixed clock: the seed charges Hosting on the 3rd, so before that it has no spend this month to list or rank.
  const now = new Date("2026-12-12T20:00:00Z");
  const today = isoDay(now);
  // What the pages show is on the local calendar (local-day.ts): expected values are computed the same way.
  const localNow = localToday(now, "America/Los_Angeles");
  const inLocalMonth = (utcDay: string) => localDayOf(utcDay, "America/Los_Angeles", localNow).slice(0, 7) === localNow.slice(0, 7);
  const config = parseConfig(V2_YAML);

  before(async () => {
    mock.timers.enable({ apis: ["Date"], now });
    refuseUnlessTestDatabase(URL_!);
    admin = connect(URL_!);
    await admin.query("drop schema if exists public cascade; create schema public");
    await migrate(admin, MIGRATIONS);
    await admin.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${RO_ROLE}') then create role ${RO_ROLE} login password '${RO_PASSWORD}'; end if; end $$`);
    await admin.query(`grant usage on schema public to ${RO_ROLE}; grant select on all tables in schema public to ${RO_ROLE}`);
    const ro = new URL(URL_!);
    ro.username = RO_ROLE;
    ro.password = RO_PASSWORD;
    issuer = await fakeIssuer();
    a = await app(issuer, { dbUrl: ro.toString(), yaml: V2_YAML });
    cookie = await signIn(a);
  });
  after(async () => {
    await a?.close();
    issuer?.server.close();
    await admin?.end();
    mock.timers.reset();
  });

  const page = async (path: string) => {
    const res = await get(`${a.url}${path}`, cookie);
    return { status: res.status, body: await res.text(), headers: res.headers };
  };

  it("V2: empty database: every v2 page renders its sections with empty states", async () => {
    const o = await page("/");
    assert.equal(o.status, 200);
    assert.match(o.body, /Spend overview/);
    assert.match(o.body, /No spend recorded yet/);
    const al = await page("/alerts");
    assert.equal(al.status, 200);
    assert.match(al.body, /No open spend alerts\./);
    assert.equal((await page("/service?id=ci-runner")).status, 404);
    assert.equal((await page("/contributors?service=ci-runner")).status, 404);
  });

  it("V3: overview: the prototype's sections in its order, totals from the primary source only", async () => {
    seeded = await seedDashboard(admin, config, today, now);
    // The extra services: a few dollars a day each, different amounts, so cost order is known.
    const extra = EXTRA.flatMap((id, i) => [0, 1, 2].map((d) => ({ service: id, date: addDays(today, -d), kind: "usage" as const, basis: "usage" as const, path: [{ kind: "project" as const, id: "p", name: "p" }], list: 1 + i, discount: 0, net: 1 + i, currency: "USD", quantity: null, unit: null })));
    await upsertFacts(admin, "builds", "metered", extra, 2, today);
    seeded.facts.push(...extra.map((fact) => ({ connector: "builds", fact })));
    const o = await page("/");
    assert.equal(o.status, 200);
    assert.match(o.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const order = ["Spend overview", "Newest data:", "so far (", "Daily spend by service", "Top movers", "By week and by month", "Spend by service,", "Amounts are net"];
    let at = -1;
    for (const h of order) {
      const i = o.body.indexOf(h, at + 1);
      assert.ok(i > at, `${h} after the section before it`);
      at = i;
    }
    const primary = new Map(config.services.map((s) => [s.id, s.primary_connector]));
    const mtd = seeded.facts
      .filter((x) => primary.get(x.fact.service) === x.connector && inLocalMonth(x.fact.date))
      .reduce((t, x) => t + x.fact.net, 0);
    assert.ok(o.body.includes(money(mtd)), `month so far ${money(mtd)} in the by-month table`);
    assert.ok(o.body.includes(compactUsd(mtd)), `month so far ${compactUsd(mtd)} in the hero tile`);
    assert.ok(!o.body.includes(money(CI_CHARGE)), "the card charge for the CI runner is not counted");
    assert.match(o.body, /href="\/service\?id=ci-runner"/);
    assert.match(o.body, /CI runner is 4\.1x its usual day/); // the alert banner
    // CI runner's status counts its contributor's acknowledged alert too: its key (contributorKey) names CI runner exactly.
    assert.match(o.body, /open since [^<]*\(\+1\)/);
    // Top level is services only: how they are paid (cards, payment problems) lives on the payment health page.
    for (const k of ["Ops card", "Dev card", "payment failing", "above 90% of limit", "Card at", "Payment failed"]) assert.ok(!o.body.includes(k), `no ${k} on the overview`);
    assert.match(o.body, /href="\/service\?id=hosting"/);
    assert.match(o.body, /% of \$1,000/); // CI runner's budget meter
    assert.match(o.body, /not yet/); // views the data cannot give yet are marked, not dropped
    assert.doesNotMatch(o.body, />v1<\/a>/); // no version switch: v1 is offline
  });

  it("V4: service drill-down: spike days flagged, up-close at list price, by repo with its runner types, Slack preview", async () => {
    const s = await page("/service?id=ci-runner");
    assert.equal(s.status, 200);
    for (const h of ["Overview</a>", "Daily spend,", "The same days up close, at list price", "By repo,", "By SKU", "What Slack showed"]) assert.ok(s.body.includes(h), h);
    for (const k of [">web<", ">docs<", ">api<", "linux-16core"]) assert.ok(s.body.includes(k), k);
    const webMtd = seeded.facts.filter((x) => x.connector === "ci" && x.fact.path[0].id === "web" && inLocalMonth(x.fact.date)).reduce((t, x) => t + x.fact.net, 0);
    assert.ok(s.body.includes(money(webMtd)), `repo web month so far ${money(webMtd)}`);
    assert.ok(!s.body.includes(HOSTILE_REPO), "raw markup from data never reaches the page");
    assert.ok(s.body.includes(escapeHtml(HOSTILE_REPO)));
    assert.match(s.body, /Flagged by the spike check \(\d+ days?\)/);
    assert.match(s.body, /CI runner is 4\.1x its usual day/);
    assert.equal((await page("/service?id=nope")).status, 404);
  });

  it("V5: contributors: tabs per service, contributors with owner, budget and status, line items, never cards", async () => {
    const c = await page("/contributors?service=ci-runner");
    assert.equal(c.status, 200);
    for (const h of ["Repos and SKUs", "spend by repo,", "spend per day", "Other CI runner contributors"]) assert.ok(c.body.includes(h), h);
    // Tabs: services that break out into more than one line item. Hosting is one merchant line once its card is rolled through.
    assert.ok(!c.body.includes("contributors?service=hosting\""), "a one-line service is not a tab");
    assert.match(c.body, /of \$900 · budget/); // the web repo's contributor budget
    assert.match(c.body, />Alex</); // owner from the contributors rule
    assert.match(c.body, /unassigned/);
    // A card-paid service drills into what was bought (the merchant line), never the card that paid.
    const h = await page("/contributors?service=hosting");
    assert.equal(h.status, 200);
    assert.match(h.body, />Example Hosting</);
    for (const k of ["Ops card", "Card runway", "card · pays for"]) assert.ok(!h.body.includes(k), `no ${k} in the drill-down`);
    const hs = await page("/service?id=hosting");
    assert.equal(hs.status, 200);
    assert.match(hs.body, />Example Hosting</);
    assert.ok(!hs.body.includes("Ops card"), "no card in the service drill-down");
  });

  it("V6: alerts and payment health: tiles, anomalies, budgets, sources, payments, cards", async () => {
    const al = await page("/alerts");
    assert.equal(al.status, 200);
    for (const h of ["Alerts &amp; payment health", "Open spend alerts", "Spend anomalies", "Budget breaches", "Data sources", "Payments failing, declined or past due", "Vendor cards against their monthly limits"]) assert.ok(al.body.includes(h), h);
    assert.match(al.body, /Open \(1\)/);
    assert.match(al.body, /Acknowledged \(1\)/);
    assert.match(al.body, /CI runner is 4\.1x its usual day/);
    assert.match(al.body, /card declined: limit reached/);
    assert.ok(al.body.includes("EXAMPLE*SUITE"), "control: a card decline that tried money is listed");
    // A $0.00 card check is not a payment problem: not listed (no green "Watch" row among the failures).
    assert.ok(!al.body.includes("EXAMPLE*CARDCHECK"), "no $0.00 card check among the payment problems");
    assert.match(al.body, /HTTP 503 from the card API/);
    assert.match(al.body, /92%/); // Ops card: 4,600 of 5,000
    assert.match(al.body, /Ops card/); // cards live here, on the payment health page
    assert.ok(!al.body.includes("new repo api spent"), "the acknowledged alert is on its own tab");
    const ack = await page("/alerts?state=acknowledged");
    assert.match(ack.body, /new repo api spent/);
    assert.match(ack.body, /sam@example\.com/);
    const closed = await page("/alerts?state=closed");
    assert.match(closed.body, /on pace for 140% of last month/);
  });

  it("V8: overview services: top 10 by cost with Show all (12); every sort orders the rows; the sort persists when expanding", async () => {
    const svcNames = (body: string) => [...body.slice(body.indexOf('id="svc"')).matchAll(/<a href="\/service\?id=[^"]+">([^<]+)<\/a>/g)].map((x) => x[1]);
    const o = await page("/");
    const top = svcNames(o.body);
    assert.equal(top.length, 10, top.join(","));
    assert.equal(top[0], "CI runner");
    assert.ok(!top.includes("Extra I") && !top.includes("Extra H"), "the two cheapest are not in the top 10");
    assert.match(o.body, /href="\/\?svc_all=1#svc">Show all services \(12\)</);
    assert.match(o.body, /2 more services/);
    const all = svcNames((await page("/?svc_all=1")).body);
    assert.equal(all.length, 12);
    assert.ok(all.includes("Extra A") && all.includes("Extra I"));
    const byName = svcNames((await page("/?svc_sort=name&svc_all=1")).body);
    assert.deepEqual(byName, [...byName].sort((a, b) => a.localeCompare(b)));
    const cheap = await page("/?svc_sort=cost-asc");
    assert.deepEqual(svcNames(cheap.body).slice(0, 2), ["Extra I", "Extra H"]); // $1 and $2 a day
    assert.match(cheap.body, /<b aria-current="true">Lowest cost<\/b>/);
    assert.match(cheap.body, /href="\/\?svc_sort=cost-asc&amp;svc_all=1#svc">Show all services \(12\)/);
  });

  it("V9: alerts page: budgets default to the breaches with Show all; anomalies sort by opened", async () => {
    const al = await page("/alerts");
    assert.match(al.body, /Show all budgets \(3\)/);
    const all = await page("/alerts?bud_all=1");
    assert.match(all.body, /Build cache/);
    assert.match(all.body, /Show breaches only/);
    const ack = await page("/alerts?state=acknowledged&al_sort=opened");
    assert.equal(ack.status, 200);
    assert.match(ack.body, /new repo api spent/);
  });

  it("V7: v2 is the dashboard at the root with no version switch, v1 is deleted; renders logged, nothing written", async () => {
    const root = await page("/");
    assert.equal(root.status, 200);
    assert.match(root.body, /Spend overview/);
    assert.doesNotMatch(root.body, /<h1>Overview<\/h1>/, "not v1's overview");
    assert.doesNotMatch(root.body, /Dashboard version|href="\/v2/, "no v1/v2 switch and no /v2 links");
    assert.doesNotMatch((await page("/alerts")).body, /href="\/v2/, "no /v2 links on alerts");
    // v1 is deleted: its own page (/payments) is an unknown path.
    const pay = await page("/payments");
    assert.equal(pay.status, 404);
    a.logs.length = 0;
    const before_ = (await admin.query<{ n: number }>("select (select count(*) from spend_fact) + (select count(*) from alert) + (select count(*) from collector_run) as n")).rows[0].n;
    for (const r of V2_ROUTES) assert.equal((await page(r)).status, 200, r);
    const after_ = (await admin.query<{ n: number }>("select (select count(*) from spend_fact) + (select count(*) from alert) + (select count(*) from collector_run) as n")).rows[0].n;
    assert.equal(after_, before_);
    const renders = a.logs.filter((l) => l.event === "web_page");
    assert.deepEqual(renders.map((l) => l.path), ["/", "/service", "/contributors", "/alerts"]);
    for (const l of renders) assert.ok(typeof l.rows === "number" && l.rows > 0, JSON.stringify(l));
    assert.ok(!JSON.stringify(a.logs).includes(cookie.split("=")[1]), "no session in the logs");
    // Nothing on any v2 page is in UTC: dates and times are local.
    for (const r of [...V2_ROUTES, "/alerts?state=closed", "/service?id=hosting", "/?svc_all=1"]) assert.ok(!(await page(r)).body.includes("UTC"), `${r} shows no UTC`);
  });
});
