/**
 * The bar tooltip: one shared component for every bar chart (the overview's stacked chart and the service pages'
 * column charts), at every grain. Over real HTTP behind the real login gate, reading a real local Postgres seeded with
 * SYNTHETIC data:
 *  - T1 every column is a focusable group (one tab stop per chart) carrying what its tooltip shows: the period label,
 *    the total as the page formats it, the raw total, the per-series breakdown (largest first, no $0 series) and the
 *    basis when it is cash; the totals match the chart's table view; no native <title> hover text is left;
 *  - T2 in a real headless Chromium (skipped when Playwright is not installed): hovering a column, anywhere in its
 *    full height, shows the tag with the period and the bold total, inside the viewport; arrow keys move between
 *    columns (and do not switch the month); it keeps working after the in-place month switch, at the weekly grain and
 *    on the service drill-down. With HW_SHOTS_DIR set it saves screenshots of each there.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config/index.ts";
import { money } from "../src/dashboard/v2/html.ts";
import { localToday } from "../src/local-day.ts";
import { isoDay } from "../src/time.ts";
import { DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { dashboard, playwright, signedInPage, type Dashboard, type PwPage } from "./web-helpers.ts";

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const TZ = "America/Los_Angeles";
const SHOTS = process.env.HW_SHOTS_DIR;

const unescape = (s: string) => s.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const dollars = (s: string) => Number(s.replace(/[$,]/g, ""));

interface Bar {
  tabindex: string;
  label: string;
  total: string;
  value: number;
  rows: [string, string, string][];
  basis: string | null;
}

/** The chart card's columns, as the server rendered them. */
function bars(body: string): Bar[] {
  const card = body.slice(body.indexOf('id="chart"'));
  const svg = card.slice(card.indexOf("<svg"), card.indexOf("</svg>"));
  return [...svg.matchAll(/<g class="bar"([^>]*)>/g)].map((m) => {
    const attr = (n: string) => {
      const a = m[1].match(new RegExp(` ${n}="([^"]*)"`));
      return a ? unescape(a[1]) : null;
    };
    return { tabindex: attr("tabindex") ?? "", label: attr("data-tip") ?? "", total: attr("data-total") ?? "", value: Number(attr("data-value")), rows: JSON.parse(attr("data-rows") ?? "[]"), basis: attr("data-basis") };
  });
}

/** The chart card's table view: each row's first cell and its last (total) cell. */
function tableTotals(body: string): Map<string, number> {
  const card = body.slice(body.indexOf('id="chart"'));
  const tv = card.slice(card.indexOf('<details class="tv">'), card.indexOf("</details>"));
  return new Map([...tv.matchAll(/<tr><td>([^<]*)<\/td>(?:<td class="n">[^<]*<\/td>)*<td class="n">(?:<b>)?([^<]*)(?:<\/b>)?<\/td><\/tr>/g)].map((x) => [unescape(x[1]), dollars(x[2])]));
}

describe("the bar tooltip", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let d: Dashboard;
  const now = new Date();
  const today = isoDay(now);

  before(async () => {
    d = await dashboard(URL_!, MIGRATIONS, DASH_YAML, async (db) => void (await seedDashboard(db, parseConfig(DASH_YAML), today, now)));
  });
  after(async () => {
    await d?.close();
  });

  for (const [name, path, labelRe] of [
    ["overview, daily", "/", /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} \d{1,2}$/],
    ["overview, weekly", "/?grain=week", /^Week of /],
    ["overview, monthly over 3 months", "/?span=3&grain=month", /^[A-Z][a-z]+ \d{4}/],
    ["overview, cash", "/?basis=cash", /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) /],
    ["service drill-down, daily", "/service?id=ci-runner", /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} \d{1,2}$/],
    ["service drill-down, weekly", "/service?id=ci-runner&grain=week", /^Week of /],
  ] as const) {
    it(`T1: ${name}: every column carries its tooltip's data, matching the table view`, async () => {
      const o = await d.page(path);
      assert.equal(o.status, 200);
      const bs = bars(o.body);
      assert.ok(bs.length > 0, "the chart's columns are groups with tooltip data");
      assert.equal(bs.filter((b) => b.tabindex === "0").length, 1, "one tab stop per chart (the rest are reached with the arrow keys)");
      assert.ok(bs.every((b) => b.tabindex === "0" || b.tabindex === "-1"), "every column is focusable");
      const table = tableTotals(o.body);
      for (const b of bs) {
        assert.match(b.label, labelRe, `the period label (${b.label})`);
        assert.equal(b.total, money(b.value), `the total is formatted as the page formats money (${b.label})`);
        // A daily table row names the day without its weekday ("Dec 11").
        const t = table.get(b.label) ?? table.get(b.label.replace(/^[A-Z][a-z]{2} (?=[A-Z])/, ""));
        // The table shows whole dollars from $100 up (money()).
        if (t !== undefined) assert.ok(Math.abs(t - b.value) <= 0.5, `${b.label}: tooltip total ${b.value} = table total ${t}`);
        const amounts = b.rows.map((r) => dollars(r[2]));
        assert.ok(amounts.every((a) => a !== 0), `no $0 series (${b.label})`);
        assert.deepEqual(amounts, [...amounts].sort((x, y) => y - x), `largest first (${b.label})`);
        assert.ok(b.rows.every((r) => /^#[0-9a-f]{6}$/i.test(r[1])), "each series has its swatch color");
        if (b.rows.length) assert.ok(Math.abs(amounts.reduce((x, y) => x + y, 0) - b.value) <= 0.5 * b.rows.length + 0.01, `the breakdown adds up to the total (${b.label})`);
        assert.equal(b.basis, path.includes("basis=cash") ? "Cash (as charged)" : null, "the basis is noted when it is cash");
      }
      assert.ok(table.size === 0 || bs.some((b) => table.has(b.label) || table.has(b.label.replace(/^[A-Z][a-z]{2} (?=[A-Z])/, ""))), "the tooltip labels are the table view's labels");
      if (path === "/") assert.ok(bs.some((b) => b.rows.length > 1), "the overview breaks a column down by service");
      const card = o.body.slice(o.body.indexOf('id="chart"'));
      assert.ok(!card.slice(0, card.indexOf("</svg>")).includes("<title>"), "no native <title> hover text (it lags and duplicates the tag)");
    });
  }

  it("T2: in a browser, hovering or focusing a column shows its total and breakdown, at every grain, after a month switch and on a drill-down", async (t) => {
    const { pw, why } = await playwright();
    if (!pw) return t.skip(why);
    const { browser, p } = await signedInPage(pw, d.session);
    const tipText = () => p.evaluate<string>(`(() => { const t = document.getElementById("hw-tip"); return t && !t.hidden ? t.innerText : ""; })()`);
    const tipBox = () => p.evaluate<{ left: number; right: number; top: number; bottom: number; w: number; h: number }>(`(() => { const r = document.getElementById("hw-tip").getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: innerWidth, h: innerHeight }; })()`);
    /** Move the mouse to a point inside column `i` of the chart: `frac` of the way down its full height. */
    const hover = async (pg: PwPage, i: number, frac: number) => {
      const pt = await pg.evaluate<{ x: number; y: number }>(`(() => { const b = document.querySelectorAll("#chart g.bar")[${i}]; b.scrollIntoView({ block: "center" }); const r = b.querySelector(".hit").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * ${frac} }; })()`);
      await pg.mouse.move(pt.x, pt.y);
    };
    const barData = (i: number) => p.evaluate<{ label: string; total: string }>(`(() => { const b = document.querySelectorAll("#chart g.bar")[${i}]; return { label: b.dataset.tip, total: b.dataset.total }; })()`);
    const shot = async (file: string) => {
      if (SHOTS) await p.screenshot({ path: join(SHOTS, file) });
    };
    try {
      const logs: string[] = [];
      p.on("console", (m) => logs.push(m.text()));
      await p.goto(`${d.a.url}/`);
      const n = await p.evaluate<number>(`document.querySelectorAll("#chart g.bar").length`);
      // The last column with spend (today's), hovered just under the top of its slot: above its segments.
      const i = n - 1;
      const want = await barData(i);
      await hover(p, i, 0.04);
      const text = await tipText();
      assert.ok(text.includes(want.label), `the tag names the period: ${JSON.stringify(text)}`);
      assert.ok(text.includes(want.total), `the tag shows the total ${want.total}: ${JSON.stringify(text)}`);
      assert.equal(await p.evaluate<string>(`getComputedStyle(document.querySelector("#hw-tip .tot")).fontWeight`), "700", "the total is bold");
      const box = await tipBox();
      assert.ok(box.left >= 0 && box.right <= box.w && box.top >= 0 && box.bottom <= box.h, `inside the viewport: ${JSON.stringify(box)}`);
      assert.ok(box.right <= (await p.evaluate<number>(`document.querySelectorAll("#chart g.bar")[${i}].querySelector(".hit").getBoundingClientRect().left`)) + 1, "the last column's tag flips to its left");
      assert.equal(await p.evaluate<boolean>(`document.querySelectorAll("#chart g.bar")[${i}].classList.contains("on")`), true, "the hovered column is highlighted");
      await shot("overview-daily.png");
      // Middle of an earlier column, then off the chart: the tag follows and then goes.
      const mid = Math.floor(n / 2);
      await hover(p, mid, 0.9);
      assert.ok((await tipText()).includes((await barData(mid)).label), "the tag follows the pointer to another column");
      await p.mouse.move(5, 5);
      assert.equal(await tipText(), "", "the tag goes when the pointer leaves the chart");
      // Keyboard: focus the chart's tab stop, → moves to the next column, and does not switch the month.
      const month0 = await p.evaluate<string>(`document.querySelector(".mnav summary").textContent`);
      await p.evaluate(`document.querySelector('#chart g.bar[tabindex="0"]').focus()`);
      const k0 = await p.evaluate<string>(`document.activeElement.dataset.tip`);
      assert.ok((await tipText()).includes(k0), "focus shows the tag");
      await p.keyboard.press("ArrowRight");
      const k1 = await p.evaluate<string>(`document.activeElement.dataset.tip`);
      assert.notEqual(k1, k0, "→ moves to the next column");
      assert.ok((await tipText()).includes(k1), "the tag follows the focus");
      assert.equal(await p.evaluate<string>(`document.querySelector(".mnav summary").textContent`), month0, "→ on a column does not switch the month");
      await p.keyboard.press("Escape");
      assert.equal(await tipText(), "", "Escape hides the tag");
      // The in-place month switch: the new month's columns work too.
      await p.click(`.ctl a[data-step="prev"]`);
      await p.waitForFunction((m0: string) => document.querySelector(".mnav summary")?.textContent !== m0 && !document.querySelector('main[aria-busy="true"]'), month0, { timeout: 10_000 });
      const nPrev = await p.evaluate<number>(`document.querySelectorAll("#chart g.bar").length`);
      const wantPrev = await barData(nPrev - 2);
      await hover(p, nPrev - 2, 0.5);
      assert.ok((await tipText()).includes(wantPrev.total) && (await tipText()).includes(wantPrev.label), `after the month switch: ${await tipText()}`);
      // Weekly, in place.
      await p.click(`.ctl [data-param="grain"] a[href*="grain=week"]`);
      await p.waitForFunction(() => location.search.includes("grain=week") && !document.querySelector('main[aria-busy="true"]'), null, { timeout: 10_000 });
      const wk = await barData(1);
      await hover(p, 1, 0.5);
      const wkText = await tipText();
      assert.ok(wkText.startsWith("Week of") && wkText.includes(wk.total), `weekly: ${wkText}`);
      await shot("overview-weekly.png");
      // The service drill-down's column chart.
      await p.goto(`${d.a.url}/service?id=ci-runner`);
      const sn = await p.evaluate<number>(`document.querySelectorAll("#chart g.bar").length`);
      const sv = await barData(sn - 3);
      await hover(p, sn - 3, 0.5);
      const svText = await tipText();
      assert.ok(svText.includes(sv.label) && svText.includes(sv.total), `drill-down: ${svText}`);
      await shot("drilldown.png");
      assert.ok(logs.some((l) => l.includes("bar_tips")), `the script logs its charts: ${logs.join(" | ")}`);
    } finally {
      await browser.close();
    }
  });
});
