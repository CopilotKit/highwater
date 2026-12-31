/**
 * The overview's spend chart reads the same way under Accrued and Cash. Over real HTTP behind the real login gate,
 * reading a real local Postgres seeded with SYNTHETIC data (a usage-billed service paid the month after, one paid
 * only long ago, one never paid, and card services):
 *  - C1 the y-axis is the same under both bases for the same period (the higher of the two peaks, server-side);
 *  - C2 a service keeps its color across bases and periods (by who it is, never by its rank in the view);
 *  - C3 "No payment data" names only a service that was never paid; a service paid before (even long before the
 *    window read) whose usage this period is not charged yet is under "Paid later", with its unpaid amount;
 *  - C4 the cash subtitle says why the bases differ;
 *  - C5 the x-axis labels never overlap: month names on a 12-month daily chart (pure, axisLabels);
 *  - C6 in a real headless Chromium (skipped when Playwright is not installed): the 12-month daily chart at 1440x900
 *    under both bases has no overlapping axis label boxes. With HW_SHOTS_DIR set it saves both screenshots there.
 */
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { axisLabels, LABEL_CHAR_W, LABEL_GAP } from "../src/dashboard/v2/html.ts";
import { syncRegistry, upsertFacts, type Db } from "../src/db.ts";
import { denseDays } from "../src/spend/series.ts";
import { addDays, daysInMonth, isoDay } from "../src/time.ts";
import { dashboard, playwright, signedInPage, type Dashboard } from "./web-helpers.ts";

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const SHOTS = process.env.HW_SHOTS_DIR;

const YAML = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
  builds: { type: depot, price_per_minute: { default: 0.004 } }
  cards: { type: brex, merchants: [{ match: "example hosting", service: hosting }] }
services:
  ci-runner: { name: CI runner, category: ci, primary_connector: ci }
  build-cache: { name: Build cache, category: ci, primary_connector: builds }
  old-paid: { name: Old paid, category: ci, primary_connector: builds }
  never-paid: { name: Never paid, category: ci, primary_connector: builds }
  hosting: { name: Hosting, category: cloud, cost_type: card, primary_connector: cards }
  seats: { name: Seats, category: cloud, cost_type: card, primary_connector: cards }
  mail: { name: Mail, category: cloud, cost_type: card, primary_connector: cards }
`;

const first = (day: string) => `${day.slice(0, 7)}-01`;
const prev = (m: string) => first(addDays(m, -1));

const fact = (service: string, date: string, basis: "usage" | "charge" | "invoice", net: number): FactInput => ({
  service,
  date,
  kind: "usage",
  basis,
  path: [{ kind: "other", id: `${service}-${basis}`, name: `${service} ${basis}` }],
  list: net,
  discount: 0,
  net,
  currency: "USD",
  quantity: null,
  unit: null,
});

/**
 * Fourteen months of SYNTHETIC spend to `today`: CI runner $100 a day (spikes on the 20th of every third month), paid
 * by card on the 27th for the month before; Build cache $60 a day, invoiced (paid by card) on the 3rd for the month before; Old paid
 * $8 a day, paid once 300 days ago; Never paid $5 a day, never paid; card services charged on fixed days.
 */
async function seed(db: Db, today: string): Promise<void> {
  await syncRegistry(db, parseConfig(YAML));
  const from = first(addDays(first(today), -400));
  const ci: FactInput[] = [];
  const builds: FactInput[] = [];
  const cards: FactInput[] = [];
  const ciMonth = new Map<string, number>();
  const buildMonth = new Map<string, number>();
  for (const d of denseDays(from, today)) {
    const m = first(d);
    const ciNet = 100 + (d.endsWith("-20") && Number(d.slice(5, 7)) % 3 === 0 ? 2500 : 0);
    ci.push(fact("ci-runner", d, "usage", ciNet));
    ciMonth.set(m, (ciMonth.get(m) ?? 0) + ciNet);
    builds.push(fact("build-cache", d, "usage", 60), fact("old-paid", d, "usage", 8), fact("never-paid", d, "usage", 5));
    buildMonth.set(m, (buildMonth.get(m) ?? 0) + 60);
    if (d.endsWith("-27") && ciMonth.has(prev(m))) cards.push(fact("ci-runner", d, "charge", ciMonth.get(prev(m)) ?? 0));
    if (d.endsWith("-03") && buildMonth.has(prev(m))) cards.push(fact("build-cache", d, "invoice", buildMonth.get(prev(m)) ?? 0));
    if (d.endsWith("-03")) cards.push(fact("hosting", d, "charge", 450));
    if (d.endsWith("-05") || d.endsWith("-11")) cards.push(fact("seats", d, "charge", 400));
    if (d.endsWith("-07")) cards.push(fact("mail", d, "charge", 30));
  }
  cards.push(fact("old-paid", addDays(today, -300), "charge", 2400));
  await upsertFacts(db, "ci", "metered", ci, 2, today);
  await upsertFacts(db, "builds", "metered", builds, 2, today);
  await upsertFacts(db, "cards", "card", cards, 2, today);
}

/** The chart card. */
const chartCard = (body: string) => {
  const card = body.slice(body.indexOf('id="chart"'));
  return card.slice(0, card.indexOf("</details>"));
};
/** The chart's y-axis labels, bottom to top. */
const yTicks = (body: string) => [...chartCard(body).matchAll(/<text [^>]*text-anchor="end" class="tick">([^<]*)<\/text>/g)].map((x) => x[1]);
/** The chart legend: name -> color. */
const legendOf = (body: string) => new Map([...chartCard(body).slice(0, chartCard(body).indexOf("<svg")).matchAll(/<span><i style="background:([^";]*)[^"]*"><\/i>([^<]*)<\/span>/g)].map((x) => [x[2].replaceAll("&amp;", "&"), x[1]]));
const paidLaterOf = (body: string) => /<span data-paidlater>([^<]*)<\/span>/.exec(body)?.[1] ?? "";
const noPayOf = (body: string) => /<span data-nopay>No payment data: ([^<]*) \(left out, not estimated\)/.exec(body)?.[1] ?? "";

describe("the spend chart under Accrued and Cash", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  // A fixed clock: late in a month longer than the one before it, Build cache's usage passes the bill it paid on the
  // 3rd, and the page rightly lists the rest as paid later (C3).
  const now = new Date("2026-12-12T20:00:00Z");
  const today = isoDay(now);
  const m1 = prev(first(today));
  const month = `month=${m1.slice(0, 7)}`;
  let d: Dashboard;
  before(async () => {
    mock.timers.enable({ apis: ["Date"], now });
    d = await dashboard(URL_!, MIGRATIONS, YAML, (db) => seed(db, today));
  });
  after(async () => {
    await d?.close();
    mock.timers.reset();
  });

  const views = ["", "&span=3", `&${month}&span=12&grain=day`, `&${month}&span=12&grain=week`, `&${month}&span=12&grain=month`, `&${month}`];

  it("C1: the y-axis is the same under Accrued and Cash for the same period", async () => {
    for (const v of views) {
      const acc = await d.page(`/?basis=accrued${v}`);
      const csh = await d.page(`/?basis=cash${v}`);
      assert.equal(acc.status, 200);
      assert.equal(csh.status, 200);
      const a = yTicks(acc.body);
      const c = yTicks(csh.body);
      assert.ok(a.length >= 2, `${v}: y ticks drawn (${a.join(",")})`);
      assert.deepEqual(c, a, `${v}: cash axis ${c.join(",")} vs accrued ${a.join(",")}`);
    }
  });

  it("C2: a service keeps its color under both bases and across periods", async () => {
    const seen = new Map<string, Map<string, string>>();
    for (const v of views)
      for (const basis of ["accrued", "cash"]) {
        const where = `${basis}${v}`;
        for (const [name, color] of legendOf((await d.page(`/?basis=${where}`)).body)) {
          if (name === "Everything else") continue;
          seen.set(name, (seen.get(name) ?? new Map<string, string>()).set(where, color));
        }
      }
    assert.ok(seen.size >= 4, `services in the legends: ${[...seen.keys()].join(", ")}`);
    for (const [name, by] of seen) assert.equal(new Set(by.values()).size, 1, `${name}: ${JSON.stringify(Object.fromEntries(by))}`);
    // Two services in one legend never share a color.
    for (const v of views) {
      const colors = [...legendOf((await d.page(`/?basis=cash${v}`)).body).values()];
      assert.equal(new Set(colors).size, colors.length, `${v}: distinct colors ${colors.join(",")}`);
    }
  });

  it("C3: no payment data only when never paid; paid before but not yet this period is 'Paid later' with its amount", async () => {
    const csh = (await d.page("/?basis=cash")).body;
    const nopay = noPayOf(csh);
    assert.ok(nopay.includes("Never paid"), `never paid is named: "${nopay}"`);
    assert.ok(!nopay.includes("CI runner"), `paid the month after is not 'no payment data': "${nopay}"`);
    assert.ok(!nopay.includes("Old paid"), `paid before the window read is not 'no payment data': "${nopay}"`);
    const later = paidLaterOf(csh);
    assert.match(later, /^Paid later \(usage this period, bill not yet charged\): /, `the line: "${later}"`);
    assert.match(later, /CI runner \$[\d.,]+K?/, `CI runner and its unpaid amount: "${later}"`);
    assert.ok(later.includes("Old paid"), `old paid: "${later}"`);
    assert.ok(later.indexOf("CI runner") < later.indexOf("Old paid"), "largest first");
    for (const n of ["Hosting", "Seats", "Never paid", "Build cache"]) assert.ok(!later.includes(n), `${n} is not paid later: "${later}"`);
    assert.ok(!(await d.page("/?basis=accrued")).body.includes("data-paidlater"), "accrued has no paid-later line");
  });

  it("C4: the cash subtitle says the bases differ by billing lag", async () => {
    const csh = (await d.page("/?basis=cash")).body;
    assert.ok(csh.includes("Cash and Accrued differ mostly by billing lag: usage-billed services (GitHub, Depot, AWS) are paid the month after."));
  });

  it("C6: headless Chromium at 1440x900: the 12-month daily axis labels never overlap, under both bases", async (t) => {
    const { pw, why } = await playwright();
    if (!pw) return t.skip(why);
    const { browser, p } = await signedInPage(pw, d.session);
    try {
      for (const basis of ["accrued", "cash"]) {
        await p.goto(`${d.a.url}/?${month}&span=12&grain=day&basis=${basis}`);
        const boxes = await p.evaluate<{ x: number; r: number; t: string }[]>(`[...document.querySelectorAll('#chart svg.bars text.tick[text-anchor="middle"]')].map((e) => { const b = e.getBoundingClientRect(); return { x: b.left, r: b.right, t: e.textContent }; })`);
        assert.ok(boxes.length >= 10, `${basis}: month labels (${boxes.map((b) => b.t).join(",")})`);
        for (let i = 1; i < boxes.length; i++) assert.ok(boxes[i].x > boxes[i - 1].r, `${basis}: "${boxes[i - 1].t}" and "${boxes[i].t}" overlap`);
        await p.evaluate("document.getElementById('chart').scrollIntoView({ block: 'center' })");
        if (SHOTS) await p.screenshot({ path: join(SHOTS, `overview-${m1.slice(0, 7)}-12mo-daily-${basis}.png`) });
      }
    } finally {
      await browser.close();
    }
  });
});

describe("x-axis labels (axisLabels)", () => {
  /** Each kept label's extent in plot units, given `n` columns over `plotW`. */
  const extents = (labels: (string | null)[], plotW: number) => {
    const slot = plotW / labels.length;
    return labels.flatMap((l, i) => (l == null ? [] : [{ l, lo: (i + 0.5) * slot - (l.length * LABEL_CHAR_W) / 2, hi: (i + 0.5) * slot + (l.length * LABEL_CHAR_W) / 2 }]));
  };
  const noOverlap = (labels: (string | null)[], plotW: number) => {
    const e = extents(labels, plotW);
    for (let i = 1; i < e.length; i++) assert.ok(e[i].lo >= e[i - 1].hi + LABEL_GAP - 1e-9, `"${e[i - 1].l}" and "${e[i].l}" overlap`);
  };
  const days = (from: string, n: number) => Array.from({ length: n }, (_, i) => addDays(from, i));

  it("C5: 365 daily bars at 1200 wide: month names only, one per month, none overlapping", () => {
    const d = days("2025-12-01", 365);
    for (const w of [1200, 1024]) {
      const l = axisLabels(d, w);
      const kept = l.filter((x): x is string => x != null);
      assert.ok(kept.length >= 11 && kept.length <= 13, `${w}: ${kept.join(",")}`);
      for (const k of kept) assert.match(k, /^[A-Z][a-z]{2}( \d{4})?$/, `a month name: ${k}`);
      noOverlap(l, w);
      for (const [i, x] of l.entries()) if (x != null) assert.ok(i === 0 || d[i].slice(0, 7) !== d[i - 1].slice(0, 7), `${x} on a month's first column`);
    }
  });

  it("C5: 30–90 days are weekly (Mondays); under 30 every few days; nothing overlaps at any width", () => {
    const sixty = days("2026-10-01", 61);
    const l = axisLabels(sixty, 1024);
    for (const [i, x] of l.entries()) if (x != null && i > 0) assert.equal(new Date(`${sixty[i]}T00:00:00Z`).getUTCDay(), 1, `${x} is a Monday`);
    noOverlap(l, 1024);
    const month = days("2026-02-01", daysInMonth("2026-02-01"));
    const wide = axisLabels(month, 1024).filter((x) => x != null);
    assert.ok(wide.length >= 10, `a 28-day month at full width labels every few days: ${wide.join(",")}`);
    for (const n of [7, 12, 31, 45, 92, 180, 365, 400]) for (const w of [300, 600, 1024, 1200]) noOverlap(axisLabels(days("2026-01-01", n), w), w);
    // Weekly buckets: 53 weeks are labeled by month, 9 weeks each.
    const weeks = Array.from({ length: 53 }, (_, i) => addDays("2025-12-01", i * 7));
    const wl = axisLabels(weeks, 1024, 7).filter((x) => x != null);
    for (const k of wl) assert.match(k, /^[A-Z][a-z]{2}( \d{4})?$/, `weekly over a year: month names (${k})`);
    noOverlap(axisLabels(weeks, 1024, 7), 1024);
    assert.equal(axisLabels(weeks.slice(0, 9), 1024, 7).filter((x) => x != null).length, 9, "nine weeks: each labeled");
  });
});
