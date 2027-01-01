/**
 * The period model (pure): month + span + grain -> the days a v2 page covers, and the chart's buckets over them.
 * One model feeds every view (overview and service drill-down), so this is its contract.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calendar, chartBuckets, parseView, periodFor, v2WindowStart, windowName } from "../src/dashboard/v2/model.ts";

const q = (s: string) => new URLSearchParams(s);

describe("the period model", () => {
  const today = "2026-12-12";

  it("P1: span 1 is the month shown only: November is Nov 1–30, December so far is Dec 1–12", () => {
    assert.deepEqual(periodFor(calendar(today, "2026-11-01"), 1), { span: 1, from: "2026-11-01", to: "2026-11-30", months: ["2026-11-01"], prior: { from: "2026-10-01", to: "2026-10-31", months: ["2026-10-01"] } });
    assert.deepEqual(periodFor(calendar(today), 1), { span: 1, from: "2026-12-01", to: "2026-12-12", months: ["2026-12-01"], prior: { from: "2026-11-01", to: "2026-11-12", months: ["2026-11-01"] } });
  });

  it("P6: the prior period is the equal period just before, the same days while the month is under way; named short", () => {
    const nov3 = periodFor(calendar(today, "2026-11-01"), 3);
    assert.deepEqual(nov3.prior, { from: "2026-06-01", to: "2026-08-31", months: ["2026-08-01", "2026-07-01", "2026-06-01"] });
    assert.deepEqual([windowName(nov3), windowName(nov3.prior)], ["Sep–Nov", "Jun–Aug"]);
    const dec3 = periodFor(calendar(today), 3);
    assert.deepEqual([dec3.prior.from, dec3.prior.to], ["2026-07-01", "2026-09-12"]);
    assert.deepEqual([windowName(dec3), windowName(dec3.prior)], ["Oct–Dec 12", "Jul–Sep 12"]);
    assert.deepEqual([windowName(periodFor(calendar(today), 1)), windowName(periodFor(calendar(today), 1).prior)], ["Dec 1–12", "Nov 1–12"]);
    // The 1st: one day, not "Jan 1–1".
    const jan1 = periodFor(calendar("2027-01-01"), 1);
    assert.deepEqual([windowName(jan1), windowName(jan1.prior)], ["Jan 1", "Dec 1"]);
    // 12 months: the same month names on both sides, so the years tell them apart.
    const nov12 = periodFor(calendar(today, "2026-11-01"), 12);
    assert.deepEqual([windowName(nov12), windowName(nov12.prior)], ["Dec 2025–Nov 2026", "Dec 2024–Nov 2025"]);
    const dec12 = periodFor(calendar(today), 12);
    assert.deepEqual([windowName(dec12), windowName(dec12.prior)], ["Jan–Dec 12, 2026", "Jan–Dec 12, 2025"]);
    // March 31 under way: February's same days are clipped to its length.
    assert.equal(periodFor(calendar("2026-03-31"), 1).prior.to, "2026-02-28");
  });

  it("P2: a span ends at the month shown: November over 3 months is Sep 1 – Nov 30, the month shown first", () => {
    const nov3 = periodFor(calendar(today, "2026-11-01"), 3);
    assert.deepEqual([nov3.span, nov3.from, nov3.to, nov3.months], [3, "2026-09-01", "2026-11-30", ["2026-11-01", "2026-10-01", "2026-09-01"]]);
    const y = periodFor(calendar(today, "2026-02-01"), 12);
    assert.equal(y.from, "2025-03-01");
    assert.equal(y.to, "2026-02-28");
    assert.equal(y.months.length, 12);
  });

  it("P3: the view from the query: span 1 by default; six months or more default to monthly bars unless a grain is asked", () => {
    assert.deepEqual(parseView(q("")), { span: 1, grain: "day", basis: "accrued" });
    assert.deepEqual(parseView(q("span=3")), { span: 3, grain: "day", basis: "accrued" });
    assert.deepEqual(parseView(q("span=6")), { span: 6, grain: "month", basis: "accrued" });
    assert.deepEqual(parseView(q("span=12&grain=week&basis=cash")), { span: 12, grain: "week", basis: "cash" });
    assert.deepEqual(parseView(q("span=12&grain=day")), { span: 12, grain: "day", basis: "accrued" });
    assert.deepEqual(parseView(q("span=5&grain=hour&basis=x")), { span: 1, grain: "day", basis: "accrued" }, "not a span, grain or basis: the defaults");
  });

  it("P4: buckets cover exactly the period: days, Monday–Sunday weeks cut at its ends, months", () => {
    const nov = periodFor(calendar(today, "2026-11-01"), 1);
    const days = chartBuckets(nov, "day");
    assert.equal(days.length, 30);
    assert.deepEqual([days[0].from, days[29].to], ["2026-11-01", "2026-11-30"]);
    // Nov 1, 2026 is a Sunday: the first week is cut to that one day; the last runs Nov 30 (Mon) to Nov 30.
    const weeks = chartBuckets(nov, "week");
    assert.deepEqual(weeks[0], { from: "2026-11-01", to: "2026-11-01" });
    assert.deepEqual(weeks[1], { from: "2026-11-02", to: "2026-11-08" });
    assert.deepEqual(weeks[weeks.length - 1], { from: "2026-11-30", to: "2026-11-30" });
    for (const w of weeks) assert.ok(w.from >= nov.from && w.to <= nov.to, `${w.from}..${w.to} inside November`);
    const q3 = periodFor(calendar(today, "2026-11-01"), 3);
    assert.deepEqual(chartBuckets(q3, "month"), [
      { from: "2026-09-01", to: "2026-09-30" },
      { from: "2026-10-01", to: "2026-10-31" },
      { from: "2026-11-01", to: "2026-11-30" },
    ]);
    assert.equal(chartBuckets(q3, "day").length, 30 + 31 + 30);
    // The current month's last bucket ends today.
    assert.deepEqual(chartBuckets(periodFor(calendar(today), 3), "month").pop(), { from: "2026-12-01", to: "2026-12-12" });
  });

  it("P5: the read window reaches the start of the span", () => {
    assert.ok(v2WindowStart(today, "2026-11-01", 12) <= "2025-12-01");
    assert.ok(v2WindowStart(today, "2026-11-01", 3) <= "2026-06-01", "and the start of the period before it (Top movers compare with it)");
    assert.equal(v2WindowStart(today), "2026-08-15", "the default is unchanged");
  });
});
