import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultChecks } from "../src/config/index.ts";
import { replayBudget, replayMonthPace, replayNewSpender, replaySpike, replayWeekOverWeek, spikeLevel, type DailySeries, type Scope } from "../src/spend/checks.ts";
import { Level } from "../src/types.ts";
import { addDays } from "../src/time.ts";

const C = defaultChecks();
const service: Scope = { key: "service:ci-runner", label: "CI runner", level: "service", service: "ci-runner", category: "ci", owner: null, kind: null };
const contrib: Scope = { key: "contributor:ci-runner:sku:big-runner", label: "CI runner sku big-runner", level: "contributor", service: "ci-runner", category: "ci", owner: null, kind: "sku" };

/** Days from start, with values. */
function series(start: string, list: number[], net?: number[]): DailySeries {
  return { start, days: list.map((_, i) => addDays(start, i)), list, net: net ?? list };
}

// A synthetic ramp: 40 quiet days around $110 a day at list price, then a climb, then a big spike.
const quiet = [100, 120, 90, 110, 130, 105, 115, 95, 125, 110, 100, 120, 90, 110, 130, 105, 115, 95, 125, 110, 100, 120, 90, 110, 130, 105, 115, 95, 125, 110, 100, 120, 90, 110, 130, 105, 115, 95, 125, 110];
const ramp = [300, 380, 340, 700, 500, 280, 900, 1500, 2600, 4000, 3500, 5000, 9000, 11000];
const START = "2026-09-01";
const RAMP_START = addDays(START, quiet.length); // 2026-10-11
const S = series(START, [...quiet, ...ramp]);

describe("spike check (list price, frozen baseline)", () => {
  it("opens on the first day over 2.5x the 28-day median and at least $250 above it", () => {
    const eps = replaySpike(service, S, C, C.spike.floor_service, [], addDays(RAMP_START, ramp.length - 1));
    assert.equal(eps.length, 1);
    const e = eps[0];
    // Day 1 of the ramp is $300: 2.7x a $110 baseline but only $190 above it, so not yet.
    // Day 2 is $380: 3.5x and $270 above. That is the first flagged day.
    assert.equal(e.openedOn, addDays(RAMP_START, 1));
    assert.equal(e.baseline, 110);
    assert.equal(e.days[0].level, Level.WARN);
  });

  it("keeps the baseline frozen while open, so a long spike stays flagged and rises to critical", () => {
    const [e] = replaySpike(service, S, C, C.spike.floor_service, [], addDays(RAMP_START, ramp.length - 1));
    assert.equal(e.closedOn, null);
    assert.equal(e.peakLevel, Level.CRITICAL);
    const last = e.days.at(-1)!;
    assert.equal(last.day, addDays(RAMP_START, ramp.length - 1));
    assert.equal(last.baseline, 110);
    assert.equal(last.level, Level.CRITICAL);
    // Line = $110 + $250 = $360. Every ramp day is flagged except $300 (day 1), $340 (day 3) and $280 (day 6).
    assert.equal(e.days.length, ramp.length - 3);
  });

  it("does not fire on net when a discount hides the climb, but does on list price", () => {
    const net = [...quiet.map((v) => v / 2), ...ramp.map((v, i) => (i < 3 ? 40 : v))];
    const s = series(START, [...quiet, ...ramp], net);
    const onNet = replaySpike(service, { ...s, list: s.net }, C, C.spike.floor_service, [], addDays(RAMP_START, 2));
    const onList = replaySpike(service, s, C, C.spike.floor_service, [], addDays(RAMP_START, 2));
    assert.equal(onNet.length, 0);
    assert.equal(onList.length, 1);
  });

  it("closes after three complete days back in range", () => {
    const s = series(START, [...quiet, 500, 600, 100, 110, 105, 100]);
    const [e] = replaySpike(service, s, C, C.spike.floor_service, [], addDays(START, quiet.length + 5));
    assert.equal(e.openedOn, addDays(START, quiet.length));
    assert.equal(e.closedOn, addDays(START, quiet.length + 4));
    assert.equal(e.closeReason, "back in range for 3 days");
  });

  it("does not count today (partial) as a day back in range", () => {
    const s = series(START, [...quiet, 500, 100, 100, 100]);
    const today = addDays(START, quiet.length + 3);
    const [e] = replaySpike(service, s, C, C.spike.floor_service, [], today);
    assert.equal(e.closedOn, null);
  });

  it("re-baselined by a person: the episode closes and the new normal is not flagged", () => {
    const s = series(START, [...quiet, 500, 520, 480, 510, 500, 530]);
    const rebaseDay = addDays(START, quiet.length + 2);
    const eps = replaySpike(service, s, C, C.spike.floor_service, [{ day: rebaseDay, action: "re-baselined" }], addDays(START, quiet.length + 5));
    assert.equal(eps.length, 1);
    assert.equal(eps[0].closedOn, rebaseDay);
    assert.equal(eps[0].closeReason, "re-baselined");
  });

  it("needs min_history_days before it judges anything", () => {
    const s = series(START, [10, 10, 10, 900]);
    assert.equal(replaySpike(service, s, C, C.spike.floor_service, [], addDays(START, 3)).length, 0);
  });

  it("uses the lower contributor floor", () => {
    const s = series(START, [...quiet.map(() => 20), 160]);
    assert.equal(replaySpike(contrib, s, C, C.spike.floor_service, [], addDays(START, quiet.length)).length, 0);
    assert.equal(replaySpike(contrib, s, C, C.spike.floor_contributor, [], addDays(START, quiet.length)).length, 1);
  });
});

describe("month running over (net)", () => {
  it("fires when month to date plus the 7-day pace passes 1.25x last month by $500", () => {
    // Previous month (30 days) totals $1,500; this month runs $50 a day, then $400 a day from day 8.
    const prev = Array(30).fill(50);
    const cur = [...Array(7).fill(50), ...Array(10).fill(400)];
    const s = series("2026-11-01", [...prev, ...cur]);
    const eps = replayMonthPace(service, s, C, null, addDays("2026-12-01", cur.length - 1));
    assert.equal(eps.length, 1);
    // Dec 8: mtd 750, 7-day avg 100, 23 days left -> 3,050 >= 1,875 + 500.
    assert.equal(eps[0].openedOn, "2026-12-08");
    assert.equal(eps[0].days[0].level, Level.CRITICAL);
  });

  it("R3: a monthly bill charged again at last month's amount is not running over", () => {
    // A $600 seat plan charged on the 5th of each month (Atlassian, Zoom): the 7-day average would project ~$2.7K.
    const nov = Array(30).fill(0);
    nov[4] = 600;
    const dec = Array(12).fill(0);
    dec[4] = 600;
    const s = series("2026-11-01", [...nov, ...dec]);
    assert.deepEqual(replayMonthPace(service, s, C, null, "2026-12-12", "monthly"), []);
  });

  it("R3: a monthly bill compares month to date with last month, never extrapolated", () => {
    // LangSmith-like: $4.2K last month; this month $4.2K on the 2nd, then $2K more on the 10th = $6.2K, over 1.25x by $950.
    const nov = Array(30).fill(0);
    nov[1] = 4200;
    const dec = Array(12).fill(0);
    dec[1] = 4200;
    dec[9] = 2000;
    const s = series("2026-11-01", [...nov, ...dec]);
    const eps = replayMonthPace(service, s, C, null, "2026-12-12", "monthly");
    assert.equal(eps.length, 1);
    assert.equal(eps[0].openedOn, "2026-12-10");
    assert.equal(eps[0].days[0].value, 6200);
    assert.equal(eps[0].days[0].level, Level.WARN);
    assert.equal(eps[0].billing, "monthly");
  });

  it("R3: a metered service leaves first-of-month fixed fees out of its run rate", () => {
    // AWS-like: $300 a day all November ($9K); Dec 1 adds a $1.5K support/Savings Plans fee, then $300 a day.
    const nov = Array(30).fill(300);
    const dec = [1800, 300, 300, 300, 300, 300];
    const s = series("2026-11-01", [...nov, ...dec]);
    // Old method on Dec 1: 1,800 + (1,800 + 6 x 300) / 7 x 30 = ~$17.2K, critical. Fees left out, Dec 6: 3,300 + 300 x 25 = 10,800 (< 1.25 x 9K).
    assert.deepEqual(replayMonthPace(service, s, C, null, "2026-12-06"), []);
  });

  it("is silent without a budget or a full previous month", () => {
    const s = series("2026-12-01", Array(10).fill(400));
    assert.equal(replayMonthPace(service, s, C, null, "2026-12-10").length, 0);
  });
});

describe("budget (net)", () => {
  it("warns at 80% and is critical at 100% of the monthly budget", () => {
    const s = series("2026-12-01", Array(10).fill(100));
    const [e] = replayBudget(service, s, C, { monthly: 1000, dailyWarn: null }, "2026-12-10");
    assert.equal(e.openedOn, "2026-12-08");
    assert.equal(e.days[0].level, Level.WARN);
    assert.equal(e.days.at(-1)!.level, Level.CRITICAL);
    assert.equal(e.days.at(-1)!.day, "2026-12-10");
  });
});

describe("new spender (list price)", () => {
  it("fires once when a contributor first seen after warm-up passes the daily floor", () => {
    const s = series("2026-11-20", [10, 30, 60, 80, 90]);
    const eps = replayNewSpender(contrib, s, C, "2026-10-01", null, "2026-11-24");
    assert.equal(eps.length, 1);
    assert.equal(eps[0].openedOn, "2026-11-22");
  });
  it("ignores contributors that existed when history began", () => {
    const s = series("2026-10-01", [60, 60, 60]);
    assert.equal(replayNewSpender(contrib, s, C, "2026-10-01", null, "2026-10-03").length, 0);
  });
});

describe("week over week (list price)", () => {
  it("fires when the last 7 days are over 1.5x the 7 before and $500 higher", () => {
    const s = series("2026-11-01", [...Array(7).fill(100), ...Array(7).fill(200)]);
    const eps = replayWeekOverWeek(service, s, C, "2026-11-14");
    assert.equal(eps.length, 1);
    assert.equal(eps[0].openedOn, "2026-11-14");
  });
});

describe("spike check: baselines after a person acts", () => {
  it("A6: after a re-baseline, a later separate spike's flagged days do not become the baseline", () => {
    // 40 quiet days, a 6-day step to $500 re-baselined on day 3, then $2,000 for 15 days, 3 calm days, then $1,300.
    const list = [...quiet, ...Array(6).fill(500), ...Array(15).fill(2000), 500, 500, 500, 1300];
    const s = series(START, list);
    const rebaseDay = addDays(START, quiet.length + 2);
    const today = addDays(START, list.length - 1);
    const eps = replaySpike(service, s, C, C.spike.floor_service, [{ day: rebaseDay, action: "re-baselined" }], today);
    assert.equal(eps.length, 3, eps.map((e) => `${e.openedOn}..${e.closedOn}`).join(", "));
    assert.equal(eps[2].openedOn, today);
    assert.equal(eps[2].baseline, 500);
  });

  it("A15: a person's close on their local day does not reopen the running spike the same vendor day", () => {
    // The person closes at 5 PM PST on day 42 (local); the vendor's UTC day is already day 43.
    const list = [...quiet, 500, 500, 500, 500];
    const s = series(START, list);
    const today = addDays(START, quiet.length + 3);
    const eps = replaySpike(service, s, C, C.spike.floor_service, [{ day: addDays(START, quiet.length + 2), action: "closed" }], today);
    assert.equal(eps.length, 1, eps.map((e) => `${e.openedOn}..${e.closedOn}`).join(", "));
    assert.equal(eps[0].closeReason, "closed");
  });

  it("A14: a zero baseline does not make every small day CRITICAL", () => {
    const s = series(START, [...Array(20).fill(0), 250]);
    const [e] = replaySpike(service, s, C, C.spike.floor_service, [], addDays(START, 20));
    assert.equal(e.level, Level.WARN);
    const big = replaySpike(service, series(START, [...Array(20).fill(0), 2500]), C, C.spike.floor_service, [], addDays(START, 20));
    assert.equal(big[0].level, Level.CRITICAL);
  });
});

describe("spike level: a ratio needs the dollars too", () => {
  const k = C.spike;
  it("the spikes of 2026-12-16 ($15 to $155 a day) are WARN, not CRITICAL", () => {
    assert.equal(spikeLevel(154.81, 15.28, k), Level.WARN); // egg-ops repo, 10.1x
    assert.equal(spikeLevel(138.82, 27.74, k), Level.WARN); // macOS 3-core sku, 5.0x
    assert.equal(spikeLevel(136.24, 12.46, k), Level.WARN); // OpenRouter key, 10.9x
    assert.equal(spikeLevel(138.6, 12.65, k), Level.WARN); // RDS, 11.0x
  });
  it("URGENT at urgent_factor with urgent_floor over; CRITICAL at critical_factor with critical_floor over", () => {
    assert.equal(spikeLevel(400, 50, k), Level.URGENT); // 8x, $350 over
    assert.equal(spikeLevel(600, 50, k), Level.CRITICAL); // 12x, $550 over
    assert.equal(spikeLevel(440, 40, k), Level.URGENT); // 11x, $400 over: CRITICAL by ratio, URGENT by dollars
  });
  it("the dollar line makes any ratio CRITICAL, and the floors come from config", () => {
    assert.equal(spikeLevel(5000, 2900, k), Level.CRITICAL);
    assert.equal(spikeLevel(154.81, 15.28, { ...k, urgent_floor: 0, critical_floor: 0 }), Level.CRITICAL);
  });
});

describe("new spender closes", () => {
  it("A5: the episode closes once the contributor is no longer new", () => {
    const s = series("2026-11-01", [...Array(2).fill(10), ...Array(40).fill(80)]);
    const [e] = replayNewSpender(contrib, s, C, "2026-10-01", "2026-11-01", "2026-12-12");
    assert.equal(e.openedOn, "2026-11-03");
    assert.equal(e.closedOn, addDays("2026-11-01", C.new_spender.within_days));
    const [still] = replayNewSpender(contrib, s, C, "2026-10-01", "2026-11-01", "2026-11-20");
    assert.equal(still.closedOn, null);
  });
  it("A1: uses the contributor's first seen day from all history, not the loaded window", () => {
    // The loaded window starts 2026-11-01, but the contributor has spent since history began.
    const s = series("2026-11-01", Array(30).fill(80));
    assert.equal(replayNewSpender(contrib, s, C, "2026-04-01", "2026-04-01", "2026-11-30").length, 0);
  });
});
