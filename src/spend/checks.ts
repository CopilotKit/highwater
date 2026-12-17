import type { ChecksConfig } from "../config/index.ts";
import { addDays, addMonths, daysBetween, daysInMonth, monthStart } from "../time.ts";
import { Level, type LevelValue } from "../types.ts";

/**
 * The trend checks (spec section 8), as pure replays over a daily series. Each check walks the series
 * from its first day to today and returns its episodes (an alert that opened, maybe rose, maybe closed).
 * Replaying from the start every run makes late vendor corrections and human actions simple: the
 * result is a function of the data and the actions, nothing else.
 */

export interface Scope {
  key: string;
  label: string;
  level: "company" | "category" | "service" | "contributor";
  service: string | null;
  category: string | null;
  owner: string | null;
  /** Contributor kind for contributor scopes (repo, sku, account, ...). */
  kind: string | null;
}

/** Dense daily values from `start` (index 0) to the last day. `list` for list-price checks, `net` for money checks. */
export interface DailySeries {
  start: string;
  days: string[];
  list: number[];
  net: number[];
}

export interface DayEval {
  day: string;
  value: number;
  baseline: number | null;
  /** value / baseline (or the projection / reference for month checks). */
  ratio: number | null;
  level: LevelValue;
  /** Today so far: the vendor day is not over. */
  partial: boolean;
}

export interface Episode {
  check: string;
  scope: Scope;
  openedOn: string;
  lastFlaggedOn: string;
  closedOn: string | null;
  closeReason: string | null;
  /** Level on the newest flagged day. */
  level: LevelValue;
  peakLevel: LevelValue;
  /** Frozen baseline (spike), or the reference amount (month pace, budget). */
  baseline: number | null;
  /** Flagged days only, oldest first. */
  days: DayEval[];
  /** Month pace only: how the projection was made (a monthly bill's value is its month to date). */
  billing?: Billing;
}

/** A person's decision on an open alert, on a day. */
export interface Action {
  day: string;
  action: "re-baselined" | "closed";
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Opens, extends and closes episodes. One open episode at a time per check and scope. */
class Tracker {
  readonly episodes: Episode[] = [];
  open: Episode | null = null;
  private calmDays = 0;
  private readonly check: string;
  private readonly scope: Scope;
  private readonly closeAfter: number;

  constructor(check: string, scope: Scope, closeAfter: number) {
    this.check = check;
    this.scope = scope;
    this.closeAfter = closeAfter;
  }

  flag(d: DayEval, baseline: number | null): Episode {
    if (!this.open) {
      this.open = { check: this.check, scope: this.scope, openedOn: d.day, lastFlaggedOn: d.day, closedOn: null, closeReason: null, level: d.level, peakLevel: d.level, baseline, days: [] };
      this.episodes.push(this.open);
    }
    const e = this.open;
    e.days.push(d);
    e.lastFlaggedOn = d.day;
    e.level = d.level;
    if (d.level > e.peakLevel) e.peakLevel = d.level;
    this.calmDays = 0;
    return e;
  }

  /** A day in range. Only complete days count towards closing. */
  calm(day: string, partial: boolean): void {
    if (!this.open || partial) return;
    this.calmDays++;
    if (this.calmDays >= this.closeAfter) this.close(day, `back in range for ${this.closeAfter} days`);
  }

  close(day: string, reason: string): void {
    if (!this.open) return;
    this.open.closedOn = day;
    this.open.closeReason = reason;
    this.open = null;
    this.calmDays = 0;
  }
}

/**
 * A zero baseline has no ratio: only the dollar line (`critical_over`) can make it critical. A ratio raises the level
 * only as far as the dollars reach: CRITICAL needs `critical_floor` over the baseline, URGENT `urgent_floor`, so a
 * $15 day that grows to $150 is a WARN however large the ratio.
 */
export function spikeLevel(value: number, base: number, c: ChecksConfig["spike"]): LevelValue {
  const ratio = base > 0 ? value / base : null;
  const over = value - base;
  if (over >= c.critical_over) return Level.CRITICAL;
  if (ratio != null && ratio >= c.critical_factor && over >= c.critical_floor) return Level.CRITICAL;
  if (ratio != null && ratio >= c.urgent_factor && over >= c.urgent_floor) return Level.URGENT;
  return Level.WARN;
}

/**
 * Spike: a day (or today so far) over `factor` x baseline and at least `floor` above it.
 * Baseline = median of the last `baseline_days` days that were not flagged themselves (needs
 * `min_history_days` of them). It freezes when an alert opens, so a long spike never becomes "normal".
 * Re-baselined by a person: the alert closes, the days since it opened become normal (they count towards
 * the baseline from then on) and older days no longer count. Closed by a person: the alert closes, and no
 * new episode opens until the day after (the person's local day can be a vendor day behind). An action
 * dated after the last replayed day applies on that day (a local day can also run ahead).
 */
export function replaySpike(scope: Scope, s: DailySeries, c: ChecksConfig, floor: number, actions: Action[], today: string): Episode[] {
  const k = c.spike;
  const values = k.compare === "net" ? s.net : s.list;
  const t = new Tracker("spike", scope, c.close_after_days_in_range);
  const flagged: boolean[] = [];
  let frozen: number | null = null;
  // After a re-baseline, days before this index no longer count.
  let rebaseFrom = -1;
  // After a person's close, no new episode opens on or before this day.
  let quietUntil = "";
  const lastDay = s.days.filter((d) => d <= today).at(-1) ?? today;
  const byDay = new Map(actions.map((a) => [a.day > lastDay ? lastDay : a.day, a.action]));

  for (let i = 0; i < s.days.length && s.days[i] <= today; i++) {
    const day = s.days[i];
    const act = byDay.get(day);
    if (act && t.open) {
      if (act === "re-baselined") {
        rebaseFrom = s.days.indexOf(t.open.openedOn);
        for (let j = rebaseFrom; j < i; j++) flagged[j] = false;
      } else quietUntil = addDays(day, 1);
      t.close(day, act);
      frozen = null;
    }

    let base: number | null = frozen;
    if (base == null) {
      const picks: number[] = [];
      const oldest = Math.max(0, i - k.lookback_days, rebaseFrom);
      for (let j = i - 1; j >= oldest && picks.length < k.baseline_days; j--) if (!flagged[j]) picks.push(values[j]);
      const need = rebaseFrom >= 0 ? 1 : k.min_history_days;
      base = picks.length >= need ? median(picks) : null;
    }

    const v = values[i];
    const partial = day === today;
    if (base != null && v > k.factor * base && v - base >= floor) {
      flagged[i] = true;
      if (!t.open && day <= quietUntil) continue;
      const wasOpen = t.open != null;
      t.flag({ day, value: round2(v), baseline: round2(base), ratio: base > 0 ? round2(v / base) : null, level: spikeLevel(v, base, k), partial }, round2(base));
      if (!wasOpen) frozen = base;
    } else {
      flagged[i] = false;
      t.calm(day, partial);
      if (!t.open) frozen = null;
    }
  }
  return t.episodes;
}

/** Week over week: the last 7 days over `factor` x the 7 before and at least `floor` higher. Catches slow ramps. */
export function replayWeekOverWeek(scope: Scope, s: DailySeries, c: ChecksConfig, today: string): Episode[] {
  const k = c.week_over_week;
  const values = c.spike.compare === "net" ? s.net : s.list;
  const t = new Tracker("week_over_week", scope, c.close_after_days_in_range);
  for (let i = 13; i < s.days.length && s.days[i] <= today; i++) {
    let last = 0;
    let prev = 0;
    for (let j = 0; j < 7; j++) {
      last += values[i - j];
      prev += values[i - 7 - j];
    }
    const partial = s.days[i] === today;
    if (last > k.factor * prev && last - prev >= k.floor) {
      t.flag({ day: s.days[i], value: round2(last), baseline: round2(prev), ratio: prev > 0 ? round2(last / prev) : null, level: Level.WARN, partial }, round2(prev));
    } else t.calm(s.days[i], partial);
  }
  return t.episodes;
}

/**
 * How a scope is billed, for month pace. Metered spend (usage read per day) runs at a daily rate. Card and invoice
 * services are billed a few times a month (a seat plan, a top-up, an invoice): a charge is not a daily rate, so
 * their month is never extrapolated.
 */
export type Billing = "metered" | "monthly";

/** The billing of a service's cost type (taxonomy COST_TYPES). Unknown or absent is metered. */
export function billingOf(costType: string | null | undefined): Billing {
  return costType === "card" || costType === "invoice" ? "monthly" : "metered";
}

/** Month-end projection: month to date plus the average of the recent days for the days left in `day`'s month. */
export function projectMonthEnd(mtd: number, recentSum: number, recentDays: number, day: string): number {
  const left = daysInMonth(day) - Number(day.slice(8, 10));
  return recentDays > 0 ? mtd + (recentSum / recentDays) * left : mtd;
}

/**
 * The month-end projection at index `i`, given the month to date. Monthly bills: the month to date itself.
 * Metered: plus the run rate of the last 7 days, leaving out the first day of any month, where monthly fixed fees
 * post (AWS Support, Savings Plans and RI fees): multiplied by the days left, they would read as a month running over.
 * Shared by the month pace check and every "on pace for" figure.
 */
export function paceAt(s: DailySeries, i: number, mtd: number, billing: Billing): number {
  if (billing === "monthly") return mtd;
  let sum = 0;
  let n = 0;
  for (let j = i; j >= 0 && j > i - 7; j--) {
    if (s.days[j].endsWith("-01")) continue;
    sum += s.net[j];
    n++;
  }
  return projectMonthEnd(mtd, sum, n, s.days[i]);
}

/** Sum of `values` over the calendar month of `day`, from the series start. Returns null if the series starts after the month began. */
function monthTotal(s: DailySeries, values: number[], monthFirst: string): number | null {
  if (s.start > monthFirst) return null;
  const last = addDays(monthFirst, daysInMonth(monthFirst) - 1);
  let sum = 0;
  for (let i = 0; i < s.days.length; i++) if (s.days[i] >= monthFirst && s.days[i] <= last) sum += values[i];
  return sum;
}

/**
 * Month running over (net): the month's projection (paceAt: month to date for monthly bills; month to date plus
 * the run rate for metered spend) exceeds `over_budget_factor` x the budget (or last month's total) by at least
 * `floor`. Critical at `critical_factor` x. One episode per month at most.
 */
export function replayMonthPace(scope: Scope, s: DailySeries, c: ChecksConfig, monthlyBudget: number | null, today: string, billing: Billing = "metered"): Episode[] {
  const k = c.month_pace;
  const t = new Tracker("month_pace", scope, Number.MAX_SAFE_INTEGER);
  let month = "";
  let mtd = 0;
  let ref: number | null = null;
  for (let i = 0; i < s.days.length && s.days[i] <= today; i++) {
    const day = s.days[i];
    const first = monthStart(day);
    if (first !== month) {
      t.close(addDays(first, -1), "month ended");
      month = first;
      mtd = 0;
      ref = monthlyBudget ?? monthTotal(s, s.net, addMonths(first, -1));
    }
    mtd += s.net[i];
    if (ref == null || ref <= 0) continue;
    const projected = paceAt(s, i, mtd, billing);
    const line = k.over_budget_factor * ref;
    if (projected > line && projected - line >= k.floor) {
      const level = projected >= k.critical_factor * ref ? Level.CRITICAL : Level.WARN;
      t.flag({ day, value: round2(projected), baseline: round2(ref), ratio: round2(projected / ref), level, partial: day === today }, round2(ref));
    }
  }
  for (const e of t.episodes) e.billing = billing;
  return t.episodes;
}

/** Budget (net): month to date reaches `warn_at` (warn) or 100% (critical) of the monthly budget; optional daily warning line. */
export function replayBudget(scope: Scope, s: DailySeries, c: ChecksConfig, budget: { monthly: number; dailyWarn: number | null } | null, today: string): Episode[] {
  if (!budget) return [];
  const monthly = new Tracker("budget", scope, Number.MAX_SAFE_INTEGER);
  const daily = new Tracker("daily_budget", scope, c.close_after_days_in_range);
  let month = "";
  let mtd = 0;
  for (let i = 0; i < s.days.length && s.days[i] <= today; i++) {
    const day = s.days[i];
    const first = monthStart(day);
    if (first !== month) {
      monthly.close(addDays(first, -1), "month ended");
      month = first;
      mtd = 0;
    }
    mtd += s.net[i];
    const partial = day === today;
    if (budget.monthly > 0 && mtd >= c.budget.warn_at * budget.monthly) {
      const level = mtd >= budget.monthly ? Level.CRITICAL : Level.WARN;
      monthly.flag({ day, value: round2(mtd), baseline: budget.monthly, ratio: round2(mtd / budget.monthly), level, partial }, budget.monthly);
    }
    if (budget.dailyWarn != null) {
      if (s.net[i] >= budget.dailyWarn) daily.flag({ day, value: round2(s.net[i]), baseline: budget.dailyWarn, ratio: round2(s.net[i] / budget.dailyWarn), level: Level.WARN, partial }, budget.dailyWarn);
      else daily.calm(day, partial);
    }
  }
  return [...monthly.episodes, ...daily.episodes];
}

/**
 * New spender: a contributor first seen (`firstSeen`, from all history; null = its first day with list
 * price in the series) at least `warmup_days` after history began passes `daily_floor` (list price)
 * within `within_days` of first being seen. Fires once, and closes when the contributor is no longer new.
 */
export function replayNewSpender(scope: Scope, s: DailySeries, c: ChecksConfig, historyStart: string, firstSeen: string | null, today: string): Episode[] {
  const k = c.new_spender;
  const seen = firstSeen ?? s.days[s.list.findIndex((v) => v > 0)];
  if (!seen || daysBetween(historyStart, seen) < k.warmup_days) return [];
  const ends = addDays(seen, k.within_days);
  for (let i = 0; i < s.days.length && s.days[i] <= today && s.days[i] < ends; i++) {
    if (s.days[i] < seen || s.list[i] < k.daily_floor) continue;
    const d: DayEval = { day: s.days[i], value: round2(s.list[i]), baseline: null, ratio: null, level: Level.WARN, partial: s.days[i] === today };
    const closedOn = ends <= today ? ends : null;
    return [{ check: "new_spender", scope, openedOn: d.day, lastFlaggedOn: d.day, closedOn, closeReason: closedOn ? `no longer new after ${k.within_days} days` : null, level: Level.WARN, peakLevel: Level.WARN, baseline: null, days: [d] }];
  }
  return [];
}
