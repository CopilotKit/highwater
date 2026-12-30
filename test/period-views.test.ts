/**
 * One period model feeds every view. Over real HTTP behind the real login gate, reading a real local Postgres seeded
 * with SYNTHETIC data:
 *  - V1 Top movers compare the period shown (the month, or the span's months) with the equal period before it, say
 *    so ("Nov vs Oct", "Sep–Nov vs Jun–Aug"), and draw their trend over the period;
 *  - V2 "By week and by month" lists only the weeks and months of the period, ending at the month shown, with the
 *    projection row only when the period includes the current month;
 *  - V3 Contributors honors ?span=, ?grain= and ?basis= like the other pages, and every link between the pages
 *    keeps them;
 *  - V4 no visible section of Overview, the service drill-down or Contributors uses a fixed window unless it is
 *    labeled: every "N days" names its days, every trend and axis day is inside the period;
 *  - V5, V6 in a real headless Chromium (skipped without Playwright): the by-repo name column keeps about 40% of its
 *    table, and a month switch keeps the element at the top of the view where it was (not the raw scroll).
 */
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { dayRange } from "../src/dashboard/v2/html.ts";
import { calendar, chartBuckets, periodFor, type Span } from "../src/dashboard/v2/model.ts";
import { localDayOf, localToday } from "../src/local-day.ts";
import { addDays, daysInMonth, isoDay } from "../src/time.ts";
import type { HeldChargeInput } from "../src/connectors/types.ts";
import { PERSONAL_REASON } from "../src/connectors/spend-source/classify.ts";
import { upsertFacts, upsertHeldCharges } from "../src/db.ts";
import { DASH_YAML, seedDashboard, type Seeded } from "./dashboard-seed.ts";
import { dashboard, playwright, signedInPage, type Dashboard, type PwPage } from "./web-helpers.ts";

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const TZ = "America/Los_Angeles";

/**
 * The days the suites run on, at noon in TZ, and what Top movers say then for the current month. A whole month goes by
 * its name, part of one by its days (model.ts windowName): from the 30th, "the same days" of November are all of it.
 */
const CLOCKS = [
  { now: "2026-12-15T20:00:00Z", movers: "Dec 1–15 vs Nov 1–15" },
  { now: "2026-12-30T20:00:00Z", movers: "Dec 1–30 vs Nov" },
  { now: "2026-12-31T20:00:00Z", movers: "Dec vs Nov" },
  { now: "2027-01-01T20:00:00Z", movers: "Jan 1–1 vs Dec 1–1" },
];
type Clock = (typeof CLOCKS)[number];
/** Set this process's Date (the test's and the web server's) to the clock's; timers stay real. */
const setClock = (c: Clock) => mock.timers.enable({ apis: ["Date"], now: new Date(c.now) });

const first = (day: string) => `${day.slice(0, 7)}-01`;
const prev = (m: string) => first(addDays(m, -1));
const last = (m: string) => addDays(m, daysInMonth(m) - 1);
const monthName = (m: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long" }).format(new Date(`${m}T00:00:00Z`));
const short = (m: string) => monthName(m).slice(0, 3);
const dollars = (s: string) => Number(s.replace(/[$,]/g, ""));
const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 0.6, `${what}: ${a} vs ${b}`);
const unescape = (s: string) => s.replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'");
const text = (body: string) => unescape(body.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A card's markup, from the element with `marker` to the next card. */
function card(body: string, marker: string): string {
  const i = body.indexOf(marker);
  assert.ok(i >= 0, `the page has ${marker}`);
  const next = body.indexOf('<div class="card', i + marker.length);
  return body.slice(i, next < 0 ? undefined : next);
}

const periodViews = (clock: Clock) => describe(`one period model feeds every view, on ${clock.now.slice(0, 10)}`, { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  const now = new Date(clock.now);
  const today = isoDay(now);
  const localNow = localToday(now, TZ);
  const local = (d: string) => localDayOf(d, TZ, localNow);
  const m0 = first(localNow);
  const m1 = prev(m0);
  const config = parseConfig(DASH_YAML);
  let seeded: Seeded;
  let s: Dashboard;
  before(async () => {
    setClock(clock);
    s = await dashboard(URL_!, MIGRATIONS, DASH_YAML, async (db) => {
      seeded = await seedDashboard(db, config, today, now);
    });
  });
  after(async () => {
    await s?.close();
    mock.timers.reset();
  });

  /** A chart over the period starts at its first day, or at the first day of data when that is later. */
  const shown = (from: string) => {
    const firstData = seeded.facts.map((x) => local(x.fact.date)).sort()[0];
    return firstData > from ? firstData : from;
  };
  /** The CI runner repo's counted spend over local days [from, to]. */
  const repo = (name: string, from: string, to: string) =>
    seeded.facts.filter((x) => x.connector === "ci" && x.fact.service === "ci-runner" && x.fact.path[0].name === name && local(x.fact.date) >= from && local(x.fact.date) <= to).reduce((t, x) => t + x.fact.net, 0);
  /** A Top movers row: the period's amount and the earlier one's. */
  const moverRow = (body: string, name: string, where: string) => {
    const r = new RegExp(`<td class="k">${esc(name)}<br><small>${esc(where)}</small></td><td class="n">([^<]*)</td><td class="n muted">([^<]*)</td>`).exec(card(body, 'id="mov"'));
    assert.ok(r, `a mover row for ${name}`);
    return { now: dollars(r[1]), before: dollars(r[2]) };
  };

  it("V1: Top movers compare the period with the equal period before it, labeled, the trend over the period", async () => {
    const cases: { q: string; span: Span; month?: string; label: string }[] = [
      { q: `/?month=${m1.slice(0, 7)}`, span: 1, month: m1, label: `${short(m1)} vs ${short(prev(m1))}` },
      { q: `/?month=${m1.slice(0, 7)}&span=3`, span: 3, month: m1, label: `${short(prev(prev(m1)))}–${short(m1)} vs ${short(prev(prev(prev(prev(prev(m1))))))}–${short(prev(prev(prev(m1))))}` },
      { q: "/", span: 1, label: clock.movers },
    ];
    for (const k of cases) {
      const p = periodFor(calendar(localNow, k.month), k.span);
      const b = (await s.page(k.q)).body;
      const mov = card(b, 'id="mov"');
      assert.ok(text(mov).includes(`Top movers, ${k.label} Contributors`), `${k.q}: Top movers say "${k.label}": ${text(mov).slice(0, 200)}`);
      const web = moverRow(b, "web", "CI runner · repo");
      near(web.now, repo("web", p.from, p.to), `${k.q}: web, ${dayRange(p.from, p.to)}`);
      near(web.before, repo("web", p.prior.from, p.prior.to), `${k.q}: web, ${dayRange(p.prior.from, p.prior.to)}`);
      // One day has no trend to draw: no sparkline at all.
      if (p.from === p.to) assert.ok(!mov.includes('class="spark"'), `${k.q}: no sparkline for one day`);
      else assert.match(mov, new RegExp(`aria-label="web, ${esc(dayRange(p.from, p.to))}"`), `${k.q}: the sparkline covers the period`);
    }
  });

  it("V2: By week and by month list only the period's weeks and months; the projection only with the current month", async () => {
    for (const [q, month, span] of [
      [`/?month=${m1.slice(0, 7)}`, m1, 1],
      [`/?month=${m1.slice(0, 7)}&span=3`, m1, 3],
      ["/?span=3", m0, 3],
      ["/", m0, 1],
    ] as const) {
      const p = periodFor(calendar(localNow, month), span);
      const wk = card((await s.page(q)).body, "<h2>By week and by month</h2>");
      const [weeks, months] = wk.split("</table>").map((t) => [...t.matchAll(/<tr><td>([^<]*)/g)].map((x) => x[1].trim()));
      const want = chartBuckets(p, "week").reverse().map((w) => dayRange(w.from, w.to));
      assert.deepEqual(weeks, want, `${q}: the weeks of ${dayRange(p.from, p.to)}`);
      const names = [...p.months].reverse().map((m) => (m === m0 ? `${monthName(m)} ${dayRange(m, localNow).slice(4)}` : monthName(m)));
      if (month === m0) names.push(`${monthName(m0)}, projected`);
      assert.deepEqual(months, names, `${q}: the months of the period${month === m0 ? " and the projection" : ", no projection"}`);
    }
  });

  it("V3: Contributors honors span, grain and basis, and the links between the pages keep them", async () => {
    const q = `month=${m1.slice(0, 7)}&span=3&grain=week&basis=cash`;
    const p = periodFor(calendar(localNow, m1), 3);
    const c = await s.page(`/contributors?service=ci-runner&${q}`);
    assert.equal(c.status, 200);
    const bar = c.body.slice(c.body.indexOf('class="ctl"'), c.body.indexOf("</div></div>", c.body.indexOf('class="ctl"')));
    assert.match(bar, /data-param="span">[^]*?<span class="on" aria-current="true">3 mo<\/span>/, "the span control, 3 months on");
    assert.match(bar, /<span class="on" aria-current="true">Weekly<\/span>/, "weekly on");
    assert.match(bar, /<span class="on" aria-current="true">Cash \(as charged\)<\/span>/, "cash on");
    assert.match(c.body, new RegExp(`<h2>Weekly spend, as charged, ${esc(dayRange(p.from, p.to))}</h2>`), "the chart is the period's, weekly, as charged");
    const li = card(c.body, 'id="li"');
    assert.ok(li.slice(0, li.indexOf("</tr>")).includes(`<th class="n">${monthName(p.months[1])}</th><th class="n">${monthName(p.months[2])}</th>`), "one column per earlier month");
    assert.match(c.body, new RegExp(`${monthName(p.from)} – ${monthName(m1)}, 3 months`), "the range tile");
    const keep = `month=${m1.slice(0, 7)}&amp;span=3&amp;grain=week&amp;basis=cash`;
    assert.ok(c.body.includes(`<a href="/service?id=ci-runner&amp;${keep}">CI runner</a>`), "the breadcrumb to the service keeps the period");
    assert.ok(c.body.includes(`<a href="/?${keep}">Overview</a>`), "and to the overview");
    const sv = await s.page(`/service?id=ci-runner&${q}`);
    assert.ok(sv.body.includes(`<a href="/contributors?service=ci-runner&amp;${keep}">Contributors</a>`), "the service page's Contributors link keeps the period");
    const ov = await s.page(`/?${q}`);
    assert.ok(ov.body.includes(`<a href="/service?id=ci-runner&amp;${keep}">CI runner</a>`), "the overview's service links keep it");
    // Daily, accrued: the per-day chart covers the period (from the first day of data), not a fixed 30 days.
    const d = (await s.page(`/contributors?service=ci-runner&month=${m1.slice(0, 7)}&span=3`)).body;
    const from = shown(p.from);
    const days = Math.round((Date.parse(p.to) - Date.parse(from)) / 86_400_000) + 1;
    assert.ok(d.includes(`Table view (${dayRange(from, p.to)}, ${days} days)`), `the per-day table view is the period's ${days} days with data`);
  });

  it("V4: no visible section uses a fixed window unless it is labeled", async () => {
    // Fixed windows that say what they are: the usual day, the last 7 days and the day before, Slack's last 30 days.
    const LABELED = [/Median of the last \d+ days/, /Last 7 days \([A-Z][a-z]{2} \d/, /vs prior 7 days/, /in the last 30 days/, /Flagged by the spike check \(\d+ days?\)/];
    for (const [q, month, span] of [
      [`/?month=${m1.slice(0, 7)}&span=3`, m1, 3],
      [`/service?id=ci-runner&month=${m1.slice(0, 7)}&span=3`, m1, 3],
      [`/contributors?service=ci-runner&month=${m1.slice(0, 7)}&span=3`, m1, 3],
      [`/?month=${m1.slice(0, 7)}`, m1, 1],
      [`/contributors?service=ci-runner&month=${m1.slice(0, 7)}`, m1, 1],
      [`/contributors?service=ci-runner`, m0, 1],
      ["/", m0, 1],
    ] as const) {
      const p = periodFor(calendar(localNow, month), span);
      const counts = [p.from, shown(p.from)].map((f) => Math.round((Date.parse(p.to) - Date.parse(f)) / 86_400_000) + 1);
      const ranges = [dayRange(p.from, p.to), dayRange(shown(p.from), p.to)];
      const b = (await s.page(q)).body;
      const t = text(b.slice(b.indexOf('<main id="main"'), b.indexOf("</main>")));
      // Every "N days" / "N d" is the period's own count or a labeled window.
      for (const x of t.matchAll(/\b(\d+)\s*(?:days|d)\b/g)) {
        const around = t.slice(Math.max(0, (x.index ?? 0) - 40), (x.index ?? 0) + x[0].length + 20);
        const ok = counts.includes(Number(x[1])) || LABELED.some((r) => r.test(around));
        assert.ok(ok, `${q}: a fixed window, unlabeled: "…${around}…"`);
      }
      // Every trend line is over the period, and says so.
      for (const x of b.matchAll(/<svg class="spark"[^>]*aria-label="([^"]*)"/g)) assert.ok(unescape(x[1]).includes(dayRange(p.from, p.to)), `${q}: trend "${x[1]}" is not over ${dayRange(p.from, p.to)}`);
      // Every table view names the period's days.
      for (const x of b.matchAll(/<details class="tv"><summary>([^<]*)<\/summary>/g)) assert.ok(ranges.some((r) => x[1].startsWith(`Table view (${r},`)), `${q}: "${x[1]}" is not the period ${ranges.join(" or ")}`);
    }
  });

  /** A signed-in headless page at 1440x900, closed after `fn`; the test is skipped without Playwright. */
  const inBrowser = async (t: { skip(why: string): void }, fn: (p: PwPage) => Promise<void>) => {
    const { pw, why } = await playwright();
    if (!pw) return t.skip(why);
    const { browser, p } = await signedInPage(pw, s.session);
    try {
      await fn(p);
    } finally {
      await browser.close();
    }
  };
  const showing = (p: PwPage, m: string) =>
    p.waitForFunction((want: string) => (document.querySelector(".mnav summary")?.textContent ?? "").startsWith(want) && !document.querySelector('main[aria-busy="true"]'), `${monthName(m)} ${m.slice(0, 4)}`, { timeout: 10_000 });
  const hasCloseup = `[...document.querySelectorAll("h2")].some((h) => h.textContent.startsWith("The same days up close") && h.textContent.includes(":"))`;

  it("V5: in a browser, the by-repo names keep about 40% of the table, an ellipsis only past that", (t) =>
    inBrowser(t, async (p) => {
      await p.goto(`${s.a.url}/service?id=ci-runner&month=${m1.slice(0, 7)}&span=3`);
      const share = await p.evaluate<number>(`(() => { const t = document.querySelector("#rt table"); const td = t.querySelector("tr:nth-child(2) td"); return td.getBoundingClientRect().width / t.getBoundingClientRect().width; })()`);
      assert.ok(share >= 0.38, `the name column is ${Math.round(share * 100)}% of the table`);
      const cut = await p.evaluate<string[]>(`[...document.querySelectorAll("#rt td:first-child, #ch td:first-child")].filter((td) => [td, ...td.querySelectorAll(".nm")].some((e) => e.scrollWidth > e.clientWidth + 1)).map((td) => td.title || td.textContent)`);
      assert.deepEqual(cut, [], `no short name is cut: ${cut.join(", ")}`);
    }));

  it("V6: in a browser, a month switch keeps the element at the top of the view in place, not the raw scroll", (t) =>
    inBrowser(t, async (p) => {
      // The current month has the spike close-up card; the month before does not, so the page above #rt shrinks.
      await p.goto(`${s.a.url}/service?id=ci-runner`);
      assert.ok(await p.evaluate<boolean>(hasCloseup), "the current month shows the close-up card");
      await p.evaluate(`window.scrollTo(0, document.getElementById("rt").getBoundingClientRect().top + scrollY - 160)`);
      const before = await p.evaluate<number>(`document.getElementById("rt").getBoundingClientRect().top`);
      await p.click(`.ctl a[data-step="prev"]`);
      await showing(p, m1);
      assert.ok(!(await p.evaluate<boolean>(hasCloseup)), "the month before has no close-up card");
      const afterTop = await p.evaluate<number>(`document.getElementById("rt").getBoundingClientRect().top`);
      assert.ok(Math.abs(afterTop - before) <= 2, `#rt stays where it was in the view (${before} -> ${afterTop})`);
    }));
});

/**
 * The overview's other sections over a span, with a source that started this month (a new connector):
 *  - V7 Personal-looking charges cover the period, grouped by person, and say its days;
 *  - V8 the Excluded row covers the period, with a column per month like the service rows;
 *  - V9 "no data before" marks only a service that has no data before the window, never a total or month row that
 *    other sources cover;
 *  - V10 the projection is the sum of each service's share, each projected the way it is billed, and is logged;
 *  - V11 "Spend by service" over a span: the span's total, the change against the equal span before, a column per month.
 */
const spanSections = (clock: Clock) => describe(`the overview's sections over the span, on ${clock.now.slice(0, 10)}`, { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  const now = new Date(clock.now);
  const today = isoDay(now);
  const localNow = localToday(now, TZ);
  const local = (d: string) => localDayOf(d, TZ, localNow);
  const m0 = first(localNow);
  const m1 = prev(m0);
  const m2 = prev(m1);
  // A source that starts today: its first fact is today's.
  const YAML = DASH_YAML.replace("connectors:\n", "connectors:\n  late: { type: depot, price_per_minute: { default: 0.004 } }\n") + "  late-svc: { name: Late svc, category: ci, primary_connector: late }\n";
  const config = parseConfig(YAML);
  const held = (id: string, date: string, merchant: string, amount: number, last4: string, holder: string | null, reason: string, detail: string): HeldChargeInput => ({
    externalId: id, date, merchant, mcc: null, card: last4, amount, currency: "USD", disposition: "excluded", reason, detail, cardLast4: last4, cardholder: holder,
  });
  /** Day `n` (from 0) of the current month, or today when that is still to come: no charge is dated in the future. */
  const soFar = (n: number) => [addDays(m0, n), localNow].sort()[0];
  // Personal-looking charges in the month shown and the two before it, and two excluded (non-personal) charges.
  const PERSONAL = [
    held("p0", soFar(1), "CVS/PHARMACY #01234", 4.19, "4242", "Ada Lovelace", PERSONAL_REASON, "drugstore (MCC 5912)"),
    held("p1", addDays(m1, 9), "CORNER BARBER", 72, "1111", "Ada Lovelace", PERSONAL_REASON, "barber or beauty (MCC 7230)"),
    held("p2", addDays(m1, 14), "MAPLE DRY CLEANERS", 64.30, "5858", "Grace Hopper", PERSONAL_REASON, "dry cleaning (MCC 7216)"),
    held("p3", addDays(m1, 20), "TRADER JOE S #123", 96.12, "5858", "Grace Hopper", PERSONAL_REASON, "groceries (MCC 5411)"),
  ];
  const EXCLUDED = [held("x0", soFar(2), "WEWORK", 900, "7777", "Ada Lovelace", "coworking and rent", ""), held("x1", addDays(m1, 2), "WEWORK", 850, "7777", "Ada Lovelace", "coworking and rent", "")];
  let s: Dashboard;
  before(async () => {
    setClock(clock);
    s = await dashboard(URL_!, MIGRATIONS, YAML, async (db) => {
      await seedDashboard(db, config, today, now);
      await upsertFacts(db, "late", "metered", [{ service: "late-svc", date: today, kind: "usage", basis: "usage", path: [{ kind: "project", id: "l1", name: "late project" }], list: 50, discount: 0, net: 50, currency: "USD", quantity: null, unit: null }], 2, today);
      await upsertHeldCharges(db, "cards", [...PERSONAL, ...EXCLUDED]);
    });
  });
  after(async () => {
    await s?.close();
    mock.timers.reset();
  });
  const inPeriod = (p: { from: string; to: string }) => (h: HeldChargeInput) => local(h.date) >= p.from && local(h.date) <= p.to;
  const sum = (hs: HeldChargeInput[]) => hs.reduce((t, h) => t + h.amount, 0);

  it("V7: Personal-looking charges cover the period, by person, and the header says its days", async () => {
    for (const span of [1, 3] as const) {
      const p = periodFor(calendar(localNow), span);
      const b = (await s.page(span === 1 ? "/" : "/?span=3")).body;
      const pc = card(b, 'id="pc"');
      assert.match(pc, new RegExp(`<h2>Personal-looking charges, ${esc(dayRange(p.from, p.to))} <span class="tag adm"><span aria-hidden="true">\\[admin\\]</span><span class="sr">admin only</span></span></h2>`), `span ${span}: the header names the days`);
      const want = PERSONAL.filter(inPeriod(p));
      for (const h of PERSONAL) assert.equal(pc.includes(h.merchant.replaceAll("&", "&amp;")), want.includes(h), `span ${span}: ${h.merchant} ${want.includes(h) ? "listed" : "not listed"}`);
      const totals = [...pc.matchAll(/data-personal-total="([\d.]+)"/g)].map((x) => Number(x[1]));
      near(totals.reduce((t, x) => t + x, 0), sum(want), `span ${span}: the holders' totals`);
      assert.equal(totals.length, new Set(want.map((h) => h.cardholder)).size, `span ${span}: one group per person`);
    }
  });

  it("V8: the Excluded row covers the period, with a column per month", async () => {
    const p = periodFor(calendar(localNow), 3);
    const b = (await s.page("/?span=3")).body;
    const row = b.slice(b.indexOf('<tr class="exrow"'), b.indexOf("</tr>", b.lastIndexOf("</details>", b.indexOf('data-excluded="')) ));
    const total = Number(/data-excluded="([\d.]+)"/.exec(row)?.[1]);
    // Personal-looking charges are excluded spend too.
    near(total, sum([...PERSONAL, ...EXCLUDED].filter(inPeriod(p))), "the period's excluded total");
    const cells = [...row.slice(row.indexOf("data-excluded")).matchAll(/<td class="n muted">(\$[\d,.]+)<\/td>/g)].map((x) => dollars(x[1]));
    const want = p.months.map((m) => sum([...PERSONAL, ...EXCLUDED].filter(inPeriod({ from: m, to: last(m) }))));
    assert.equal(cells.length, want.length, "one cell per month");
    want.forEach((w, i) => near(cells[i], w, `${monthName(p.months[i])}, the newest first`));
  });

  it("V9: 'no data before' marks only the service without data, never a total or month that other sources cover", async () => {
    for (const q of ["/", "/?span=3", `/?month=${m1.slice(0, 7)}&span=3`]) {
      const b = (await s.page(q)).body;
      // Every mark for the late source, anywhere on the page (tiles, month rows, service rows), is in Late svc's row.
      const main = b.slice(b.indexOf('<main id="main"'), b.indexOf("</main>"));
      const mark = `no data before ${fmtDayOf(localNow)}`;
      const marks = main.split(mark).length - 1;
      const own = main.split("<tr>").filter((r) => r.includes("Late svc")).reduce((n, r) => n + r.split(mark).length - 1, 0);
      const where = main.split(mark).slice(0, -1).map((x) => text(x.slice(-160)).slice(-70));
      assert.equal(marks, own, `${q}: only Late svc's own row is marked: ${where.join(" | ")}`);
    }
  });

  it("V10: the projection is each service's share summed, each projected the way it is billed, and logged", async () => {
    s.a.logs.length = 0;
    const b = (await s.page("/")).body;
    const tile = /title="Each service projected the way it is billed: ([^"]*)"><div class="l">[^<]*, projected<\/div><div class="v">([^<]*)</.exec(b);
    assert.ok(tile, "the projected tile says what it is made of");
    const logged = s.a.logs.find((l) => l.event === "web_projection") as { total: number; top: { id: string; how: string; projected: number }[]; services: number } | undefined;
    assert.ok(logged, "the projection is logged");
    assert.ok(logged.top.some((x) => x.id === "hosting" && x.how === "last month's bill"), `a monthly card bill is never extrapolated daily: ${JSON.stringify(logged.top)}`);
    assert.ok(logged.top.some((x) => x.id === "ci-runner" && x.how === "run rate"), "metered usage runs at its rate");
  });

  it("V11: 'Spend by service' over a span: the span's total, against the equal span before, a column per month", async () => {
    const p = periodFor(calendar(localNow, m1), 3);
    const b = (await s.page(`/?month=${m1.slice(0, 7)}&span=3`)).body;
    const svc = card(b, 'id="svc"');
    const name = `${short(p.months[2])}–${short(p.months[0])}`;
    const before = `${short(p.prior.months[2])}–${short(p.prior.months[0])}`;
    assert.match(svc, new RegExp(`<h2>Spend by service, ${name} \\(${esc(dayRange(p.from, p.to))}\\)</h2>`), "the title is the span");
    const heads = [...svc.slice(0, svc.indexOf("</tr>", svc.indexOf("<table"))).matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((x) => x[1]);
    assert.deepEqual(heads.slice(2, 7), [name, `vs ${before}`, ...p.months.map(monthName)], `the columns: ${heads.join(" | ")}`);
  });
});

const fmtDayOf = (d: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${d}T00:00:00Z`));

for (const clock of CLOCKS) {
  periodViews(clock);
  spanSections(clock);
}
