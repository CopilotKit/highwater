import type { SourceFreshness } from "../../freshness.ts";
import type { AlertRow } from "../../spend/alerts.ts";
import { checkName } from "../../spend/messages.ts";
import { addDays, daysInMonth, fmtDay } from "../../time.ts";
import { Level, type LevelValue } from "../../types.ts";
import { html, type Html, type Part } from "../html.ts";
import { weekStart } from "../model.ts";
import { adminTag, change, COLORS, columnChart, compactUsd, dayRange, delta, fmtWhen, inlineBar, legend, LEVEL_WORDS, markOf, meter, money, monthTick, notYet, pct, seg, SERIES_COLORS, spark, st, stackedChart, type Column } from "./html.ts";
import type { CardPeopleSection } from "./card-people.ts";
import type { ClaudeCodeSection, ModelUsage } from "./claude-code.ts";
import { byValue, changeOf, costSorts, list, type ListSpec, type SortOption } from "../table.ts";
import { MAX_RECONCILE_MONTHS, type AccrualBasis, type Bridge, type MonthEnd } from "./month-end.ts";
import { BASES, CAP, cap, defaultGrain, GRAINS, jointGap, kindMany, kindOne, monthFirst, monthName, monthParam, spanMonths, windowName, type AlertsV2, type Basis, type Bucket, type Grain, type MonthCell, type SpendChart, type View, SPANS, type BudgetLine, type Calendar, type ChildLine, type ContributorsV2, type LineItem, type Mover, type OverviewV2, type AdminOverview, type Period, type PersonalGroup, type RootLine, type ServiceLineV2, type ServicePeriod, type ServiceV2, type SourceSplit } from "./model.ts";

/** v2's page bodies, from models, in the approved prototype's layout and wording. Pure: no I/O. */

export interface ViewClock {
  now: Date;
  timeZone: string;
  /** The page's URL: lists read their sort and expansion from it and build their links on it. */
  url: URL;
}

/**
 * The ?month=, ?span=, ?grain= and ?basis= a link to another page carries to stay on the period shown: only the ones
 * that are not the default (the current month, one month, the span's default grain, accrued).
 */
function withPeriod(path: string, cal?: Calendar, view?: View): string {
  const q: string[] = [];
  if (cal && !cal.partial) q.push(`month=${monthParam(cal.m0)}`);
  if (view && view.span !== 1) q.push(`span=${view.span}`);
  if (view && view.grain !== defaultGrain(view.span)) q.push(`grain=${view.grain}`);
  if (view && view.basis !== "accrued") q.push(`basis=${view.basis}`);
  return q.length ? `${path}${path.includes("?") ? "&" : "?"}${q.join("&")}` : path;
}
const serviceHref = (id: string, cal?: Calendar, view?: View) => withPeriod(`/service?id=${encodeURIComponent(id)}`, cal, view);
const contributorsHref = (id: string, cal?: Calendar, view?: View) => withPeriod(`/contributors?service=${encodeURIComponent(id)}`, cal, view);

// ---- the control bar: month (?month=YYYY-MM), grain (?grain=) and basis (?basis=) ----

/** This page with one parameter set (null: removed, the default), keeping every other one (sorts, expansions, the rest). */
function paramHref(url: URL, key: string, value: string | null): string {
  const u = new URL(url.toString());
  if (value == null) u.searchParams.delete(key);
  else u.searchParams.set(key, value);
  return `${u.pathname}${u.search}`;
}

const monthLabel = (m: string) => `${monthName(m)} ${m.slice(0, 4)}`;

/** This page for month `m` (its first day), keeping the page's other parameters; the current month has no ?month=. */
const monthHref = (url: URL, m: string, cal: Calendar) => paramHref(url, "month", m === monthFirst(cal.today) ? null : monthParam(m));

/**
 * "‹ November | December 2026 (so far) ▾ | January ›": the months before and after, and every month with data. Plain
 * links; data-step marks ‹ and › for the script's ← → keys (client.ts).
 */
function monthNav(cal: Calendar, months: string[], url: URL): Html {
  const i = months.indexOf(cal.m0);
  const older = i >= 0 ? months[i + 1] : undefined;
  const newer = i > 0 ? months[i - 1] : undefined;
  const menu = months.map((m) => (m === cal.m0 ? html`<b aria-current="true">${monthLabel(m)}</b>` : html`<a href="${monthHref(url, m, cal)}">${monthLabel(m)}</a>`));
  return html`<nav class="mnav" aria-label="Month">${older ? html`<a class="step" data-step="prev" href="${monthHref(url, older, cal)}" title="Previous month (←)">‹ ${monthName(older)}</a>` : html`<span class="step off" aria-hidden="true">‹</span>`}<details><summary>${monthLabel(cal.m0)}${cal.partial ? " (so far)" : ""}</summary><div class="menu">${menu}</div></details>${
    newer ? html`<a class="step" data-step="next" href="${monthHref(url, newer, cal)}" title="Next month (→)">${monthName(newer)} ›</a>` : html`<span class="step off" aria-hidden="true">›</span>`
  }</nav>`;
}

export const GRAIN_WORD: Record<Grain, string> = { day: "Daily", week: "Weekly", month: "Monthly" };
export const BASIS_WORD: Record<Basis, string> = { accrued: "Accrued", cash: "Cash (as charged)" };

/** 1 mo / 3 mo / 6 mo / 12 mo: months covered, ending at the month shown; one month is the default address. */
const spanSeg = (url: URL, v: View) => seg(SPANS.map((n) => ({ label: `${n} mo`, href: paramHref(url, "span", n === 1 ? null : String(n)), on: n === v.span })), "span");
/** Daily / Weekly / Monthly: links that keep the month and everything else; the span's default grain is the default address. */
const grainSeg = (url: URL, v: View) => seg(GRAINS.map((g) => ({ label: GRAIN_WORD[g], href: paramHref(url, "grain", g === defaultGrain(v.span) ? null : g), on: g === v.grain })), "grain");
/** Accrued / Cash: the same, accrued the default. */
const basisSeg = (url: URL, v: View) => seg(BASES.map((b) => ({ label: BASIS_WORD[b], href: paramHref(url, "basis", b === "accrued" ? null : b), on: b === v.basis })), "basis");

/**
 * The page's control row: the month selector and the page's own controls, in one bar that sticks under the top bar
 * while the page scrolls (.ctl). Its links swap the page in place when the script runs, and load it when it does not.
 */
const controlBar = (cal: Calendar, months: string[], url: URL, rest: Part[], id?: string): Html =>
  html`<div class="ctl"${id ? html` id="${id}"` : ""}><div class="filters">${monthNav(cal, months, url)}${rest}</div></div>`;

/** The page's view controls after the month: span, grain, basis. */
const viewSegs = (url: URL, v: View): Part[] => [spanSeg(url, v), grainSeg(url, v), basisSeg(url, v)];

/** The chart spans more than one month by day or week: its month starts are marked. */
const crossesMonths = (c: { grain: Grain; buckets: Bucket[] }) => c.grain !== "month" && c.buckets.length > 0 && c.buckets[0].from.slice(0, 7) !== c.buckets[c.buckets.length - 1].from.slice(0, 7);

/** A span's month columns, the newest first. */
const monthHeads = (months: string[]) => months.map((x) => html`<th class="n">${monthName(x)}</th>`);
/** One cell per month: its total, or "—" when the month is before any data. */
const monthTds = (cells: MonthCell[]) => cells.map((x) => (x.gap && x.total === 0 ? html`<td class="n muted" title="no data before ${fmtDay(x.gap)}">—</td>` : html`<td class="n muted">${money(x.total)}</td>`));

/**
 * A one-service page's earlier-month columns: with a span one per earlier month of the range (newest first), else last
 * month's. `heads` and `tds(row)` build them; a row brings its last month's total and its total in each earlier month.
 */
function earlierCols(m: ServicePeriod & { cal: Calendar }) {
  const spanCols = m.monthCols.length > 0;
  return {
    spanCols,
    count: spanCols ? m.monthCols.length : 1,
    heads: spanCols ? monthHeads(m.monthCols.map((x) => x.month)) : [html`<th class="n">${monthName(m.cal.m1)}</th>`],
    tds: (r: { lastMonth: number; months: number[] }) => (spanCols ? monthTds(m.monthCols.map((x, i) => ({ month: x.month, gap: x.gap, total: r.months[i] ?? 0 }))) : [html`<td class="n muted">${money(r.lastMonth)}</td>`]),
  };
}

/** The span's tile: the whole range's total, partial when it starts before the data. */
const rangeTile = (r: { from: string; to: string; total: number; gap: string | null }, span: number, fmt: (n: number) => string) =>
  tile(`${monthName(r.from)} – ${monthName(`${r.to.slice(0, 7)}-01`)}, ${span} months`, fmt(r.total), r.gap ? html`<span class="muted">n/a (no data before ${fmtDay(r.gap)}): the total is partial</span>` : `${dayRange(r.from, r.to)}, the whole range`);

/** The words for one chart bucket: its label (tooltip and table view) and, by month, its axis tick (days and weeks: the chart's axisLabels). */
function bucketWords(b: Bucket, grain: Grain, cal: Calendar): { label?: string; tick?: string } {
  if (grain === "day") return {};
  // A bucket cut at the period's ends says so: "(from Sep 1)", "(to Nov 30)". One that ends today is "(so far)", on its last day too.
  const start = grain === "week" ? weekStart(b.from) : b.from;
  const full = grain === "week" ? addDays(start, 6) : addDays(start, daysInMonth(start) - 1);
  const cut = `${b.from > start ? ` (from ${fmtDay(b.from)})` : ""}${b.to === cal.today ? " (so far)" : b.to < full ? ` (to ${fmtDay(b.to)})` : ""}`;
  if (grain === "week") return { label: `Week of ${dayRange(start, full)}${cut}` };
  return { label: `${monthLabel(b.from)}${cut}`, tick: monthTick(b.from) };
}

/** What the chart's basis means, said where the chart is. */
function basisNote(c: SpendChart): Html {
  if (c.basis === "accrued") return html`<p class="basis"><b>Accrued</b>: spend on the day it happened (net of discounts), as every total on this page counts it.</p>`;
  return html`<p class="basis"><b>Cash (as charged)</b>: what was actually charged and when: card charges and invoices on their posted dates. Usage-metered services show the card or invoice payments that paid them, not their usage. The totals (the tiles, the weekly and monthly totals and the services table) are cash too, so they tie to the card statement; the line items, Top movers and the projection stay accrued. Cash and Accrued differ mostly by billing lag: usage-billed services (GitHub, Depot, AWS) are paid the month after.${
    c.paidLater.length ? html` <span data-paidlater>Paid later (usage this period, bill not yet charged): ${c.paidLater.map((p) => `${p.name} ${compactUsd(p.amount)}`).join(", ")}.</span>` : ""
  }${c.noPayment.length ? html` <span data-nopay>No payment data: ${c.noPayment.join(", ")} (left out, not estimated).</span>` : ""}</p>`;
}

/** The chart tooltip's basis line: only when it is not the default. */
const basisTip = (c: SpendChart): { basis?: string } => (c.basis === "accrued" ? {} : { basis: BASIS_WORD[c.basis] });

/** The spend chart (stacked by service) and its table view, at its grain and basis. */
function spendChartView(c: SpendChart, cal: Calendar, empty: string): Html {
  const from = c.buckets[0]?.from ?? cal.m0;
  const to = c.buckets[c.buckets.length - 1]?.to ?? cal.end;
  if (!c.keys.length) return html`${basisNote(c)}<p class="empty">${empty}</p>`;
  const days = c.buckets.map((b) => ({ day: b.from, to: b.to, values: b.values, ...bucketWords(b, c.grain, cal) }));
  const head = c.grain === "day" ? "Day" : c.grain === "week" ? "Week" : "Month";
  return html`${basisNote(c)}${legend(c.keys)}${stackedChart({ keys: c.keys, days, dividers: crossesMonths(c), yMax: c.yMax, step: c.grain === "week" ? 7 : 1, ...basisTip(c) }, `${GRAIN_WORD[c.grain]} spend by service, ${BASIS_WORD[c.basis].toLowerCase()}, ${dayRange(from, to)}, stacked columns`)}
<details class="tv"><summary>Table view (${dayRange(from, to)}, ${c.buckets.length} ${c.grain === "day" ? "days" : c.grain === "week" ? "weeks" : "months"})</summary><div class="scroll"><table><tr><th>${head}</th>${c.keys.map((x) => html`<th class="n">${x.name}</th>`)}<th class="n">Total</th></tr>${[...days]
    .reverse()
    .map((d) => html`<tr><td>${d.label ?? fmtDay(d.day)}</td>${d.values.map((v) => html`<td class="n">${money(v)}</td>`)}<td class="n"><b>${money(d.values.reduce((a, b) => a + b, 0))}</b></td></tr>`)}</table></div></details>`;
}

/**
 * The words for the days shown and the window they are compared with: "Dec 1–12" against "Nov 1–12 (same days)"
 * while the month is under way; "Nov 1–30" against "October (full month)" once it is over.
 */
function periodWords(cal: Calendar): { range: string; vs: string; title: string } {
  const range = dayRange(cal.m0, cal.end);
  if (cal.partial) return { range, vs: `vs ${dayRange(cal.m1, cal.prevEnd)} (same days)`, title: `${monthName(cal.m0)} so far` };
  return { range, vs: `vs ${monthName(cal.m1)} (full month)`, title: monthName(cal.m0) };
}
const COST_TAG: Record<string, string> = { metered: "a", invoice: "b", card: "c" };
/** How the amount is measured (not how it is paid): card-paid services are measured from their charges. */
export const COST_WORD: Record<string, string> = { metered: "metered", invoice: "invoice", card: "charges" };

/** "Newest data: ci 12:25 PM PST · builds 11:55 AM PST · 1 source stale". */
function freshLine(sources: SourceFreshness[], k: ViewClock): Html {
  if (!sources.length) return html`<span class="fresh">No sources are enabled</span>`;
  const parts = sources.map((s) => `${s.id} ${s.okAt ? fmtWhen(s.okAt, k.now, k.timeZone) : "never"}`);
  const stale = sources.filter((s) => !s.ok).length;
  return html`<span class="fresh">Newest data: ${parts.join(" · ")}${stale ? ` · ${stale} source${stale === 1 ? "" : "s"} stale` : ""}</span>`;
}

// ---- the lists, their caps and sorts (sorted and expanded through ?<key>_sort= and ?<key>_all=1) ----

export const SERVICES: ListSpec<ServiceLineV2> = { key: "svc", cap: CAP.services, noun: "services", sorts: costSorts({ cost: (s) => s.total, name: (s) => s.name, change: (s) => (s.gap ? null : changeOf(s.total, s.before)) }) };
/** "Top movers" ranks by the size of the move by default; the cost sorts follow. */
const MOVERS: ListSpec<Mover> = {
  key: "mov",
  cap: CAP.movers,
  noun: "contributors",
  sorts: [{ id: "move", label: "Biggest move", compare: byValue((x) => Math.abs(x.now - x.before), "desc") }, ...costSorts<Mover>({ cost: (x) => x.now, name: (x) => x.name, change: (x) => (x.gap ? null : changeOf(x.now, x.before)) })],
};
export const ROOTS = (noun: string): ListSpec<RootLine> => ({ key: "rt", cap: CAP.roots, noun, sorts: costSorts({ cost: (r) => r.mtd, name: (r) => r.name, change: (r) => changeOf(r.mtd, r.prevSame), recent: (r) => r.lastSeen, recentLabel: "Last spent" }) });
export const CHILDREN = (noun: string): ListSpec<ChildLine> => ({ key: "ch", cap: CAP.children, noun, sorts: costSorts({ cost: (c) => c.mtd, name: (c) => c.name, change: (c) => changeOf(c.mtd, c.prevSame), recent: (c) => c.firstSeen, recentLabel: "Newest first" }) });
const ITEMS = (noun: string): ListSpec<LineItem> => ({ key: "li", cap: CAP.lineItems, noun, sorts: costSorts({ cost: (i) => i.row.mtd, name: (i) => i.row.name, change: (i) => changeOf(i.row.mtd, i.row.prevSame), recent: (i) => i.row.lastSeen, recentLabel: "Last spent" }) });
const TABS: ListSpec<{ id: string; name: string; mtd: number }> = { key: "tabs", cap: CAP.tabs, noun: "services", sorts: costSorts({ cost: (t) => t.mtd, name: (t) => t.name }) };
/** One personal-looking charge and its cardholder's group. Every sort keeps a holder's charges together, oldest first. */
type PersonalRow = { g: PersonalGroup; c: PersonalGroup["charges"][number]; i: number };
const inGroup = (a: PersonalRow, b: PersonalRow) => a.g.holder.localeCompare(b.g.holder) || a.i - b.i;
const PERSONAL: ListSpec<PersonalRow> = {
  key: "pc",
  cap: 10,
  noun: "charges",
  sorts: [
    { id: "cost", label: "Highest total", compare: (a, b) => b.g.total - a.g.total || inGroup(a, b) },
    { id: "cost-asc", label: "Lowest total", compare: (a, b) => a.g.total - b.g.total || inGroup(a, b) },
    { id: "name", label: "Name A–Z", compare: inGroup },
  ],
};
const BUDGET_SORTS: SortOption<BudgetLine>[] = [{ id: "used", label: "Most used", compare: byValue((b) => b.used, "desc") }, ...costSorts<BudgetLine>({ cost: (b) => b.mtd, name: (b) => b.label })];
const ALERT_SORTS: SortOption<AlertRow>[] = [
  { id: "level", label: "Level", compare: (a, b) => b.level - a.level || a.openedOn.localeCompare(b.openedOn) },
  { id: "opened", label: "Opened, newest", compare: byValue((a) => a.openedOn, "desc") },
  { id: "closed", label: "Closed, newest", compare: byValue((a) => a.closedOn, "desc") },
  { id: "name", label: "Name A–Z", compare: byValue((a) => a.scopeLabel, "asc") },
];

const tile = (label: Html | string, value: Html | string, d: Html | string, hero = false, hover?: string) =>
  html`<div class="card tile${hero ? " hero" : ""}"${hover ? html` title="${hover}"` : ""}><div class="l">${label}</div><div class="v">${value}</div><div class="d">${d}</div></div>`;

// ---- 1. overview ----

export function overviewV2View(m: OverviewV2, fresh: SourceFreshness[], k: ViewClock): Html {
  const { cal, kpi } = m;
  const month = monthName(cal.m0);
  const lastMonth = monthName(cal.m1);
  const p = periodWords(cal);
  const banners = html`<div class="alerts">${m.banners.map(
    (b) =>
      html`<div class="al${b.level === Level.CRITICAL ? "" : b.level === Level.URGENT ? " u" : b.level === Level.WARN ? " w" : " ok"}"><b>${b.title}</b><small>${b.detail}${b.more ? html` · <a href="${b.more.href}">${b.more.text}</a>` : ""}</small></div>`,
  )}</div>`;

  const ch = m.chart;
  const chartFrom = ch.buckets[0]?.from ?? cal.m0;
  const chartTo = ch.buckets[ch.buckets.length - 1]?.to ?? cal.end;
  const chart = spendChartView(ch, cal, ch.basis === "cash" ? `No card charge or invoice was posted ${dayRange(chartFrom, chartTo)}.` : `No spend recorded yet over ${dayRange(chartFrom, chartTo)}.`);
  const per = ch.grain === "day" ? "per day" : ch.grain === "week" ? "per week (Monday to Sunday)" : "per month";

  // Top movers: the period against the equal period before it ("Nov vs Oct", "Sep–Nov vs Jun–Aug").
  const nowName = windowName(m.covers);
  const beforeName = windowName(m.covers.prior);
  const covered = dayRange(m.covers.from, m.covers.to);
  const mv = list(k.url, MOVERS, m.movers);
  const movers = m.movers.length
    ? html`${mv.controls}<table><tr><th>Contributor</th><th class="n">${nowName}</th><th class="n">${beforeName}</th><th class="n">Change</th><th title="${covered}, per day">Trend</th></tr>${mv.rows.map(
        (x) =>
          html`<tr><td class="k">${x.name}<br><small>${x.where}</small></td><td class="n">${money(x.now)}</td><td class="n muted">${money(x.before)}</td><td class="n">${x.gap ? change(x.now, x.before, x.gap) : html`<span class="${x.now > x.before ? "up" : "down"}">${pct(x.now, x.before)}</span>`}</td><td>${spark(x.trend, x.now > x.before ? COLORS.crit : COLORS.s1, `${x.name}, ${covered}`)}</td></tr>`,
      )}</table>${mv.toggle}`
    : html`<p class="empty">No contributor spent in ${nowName} or ${beforeName}.</p>`;

  const wmax = Math.max(...m.weeks.map((w) => w.total), 1);
  const mmax = Math.max(...m.months.map((x) => x.total), 1);
  const weeks = html`<table><tr><th>Week</th><th class="n">Total</th><th></th><th class="n"></th></tr>${m.weeks.map(
    (w) =>
      html`<tr><td>${dayRange(w.from, w.to)}${w.to === cal.today ? html` <small>(so far)</small>` : ""}</td><td class="n">${money(w.total)}</td><td>${inlineBar(w.total / wmax)}</td><td class="n muted">${w.share == null || !m.topCategory ? "" : `${Math.round(w.share * 100)}% ${m.topCategory.name}`}</td></tr>`,
  )}</table>
<table style="margin-top:10px"><tr><th>Month</th><th class="n">Total</th><th></th></tr>${m.months.map((x) =>
    x.missing && x.total === 0
      ? html`<tr><td>${x.label}</td><td class="n muted">—</td><td><small class="muted">no data before ${fmtDay(x.missing)}</small></td></tr>`
      : html`<tr><td>${x.label}${x.missing ? html` <small class="muted">(no data before ${fmtDay(x.missing)})</small>` : ""}</td><td class="n">${money(x.total)}</td><td>${inlineBar(x.total / mmax, x.projected ? COLORS.light : COLORS.s1)}</td></tr>`,
  )}</table>`;

  const sv = list(k.url, SERVICES, m.services);
  const budgetCell = (s: ServiceLineV2) =>
    m.showBudget
      ? html`<td>${s.budget ? html`${meter(s.budget.used, s.budget.used >= 1 ? "crit" : s.budget.used >= m.budgetWarnAt ? "warn" : "ok")}<small>${Math.round(s.budget.used * 100)}% of ${compactUsd(s.budget.monthly)}</small>` : html`<small class="muted">no budget set</small>`}</td>`
      : "";
  const svcRows = sv.rows.map(
    (s) =>
      html`<tr><td class="k"><a href="${serviceHref(s.id, cal, m.view)}">${s.name}</a>${s.counts ? html`<br><small>${s.counts}</small>` : ""}</td><td><span class="tag ${COST_TAG[s.costType] ?? ""}">${COST_WORD[s.costType] ?? s.costType}</span></td><td class="n">${money(s.total)}</td><td class="n">${change(s.total, s.before, s.gap)}</td>${monthTds(s.months)}${budgetCell(s)}<td>${st(markOf(s.status.level), s.status.text)}</td></tr>`,
  );
  // Collapsed, the rest are summed into one row (as the prototype shows "48 more services"), with the link to list them.
  // Their change is "n/a" only when none of them has data before the earlier period (jointGap).
  const hidden = [...m.services].sort(SERVICES.sorts.find((x) => x === sv.sort)?.compare ?? SERVICES.sorts[0].compare).slice(sv.rows.length);
  const hiddenTotal = hidden.reduce((t, h) => t + h.total, 0);
  const more = sv.hidden
    ? html`<tr><td class="k muted">${sv.hidden} more services<br><small>${hidden.slice(0, 9).map((h) => h.name).join(", ")}${hidden.length > 9 ? " …" : ""}</small></td><td><span class="tag">mixed</span></td><td class="n">${money(hiddenTotal)}</td><td class="n muted">${change(hiddenTotal, hidden.reduce((t, h) => t + h.before, 0), jointGap(hidden.map((h) => h.gap)))}</td>${monthTds(spanMonths(m.covers).map((x, i) => ({ month: x, total: hidden.reduce((t, h) => t + (h.months[i]?.total ?? 0), 0), gap: null })))}<td colspan="${m.showBudget ? 2 : 1}">${sv.toggle}</td></tr>`
    : "";

  // The tiles: the current month so far, with yesterday, the last week and the projection; or a past month whole,
  // with its last day, last week and daily average.
  // A span over one month: the range's total in the last tile, instead of last month's (which it includes).
  const lastFinal = kpi.range ? rangeTile(kpi.range, m.covers.span, compactUsd) : tile(`${lastMonth}, final`, compactUsd(kpi.lastMonth.now), change(kpi.lastMonth.now, kpi.lastMonth.before, kpi.lastMonth.gap, `vs ${monthName(cal.m2)}`));
  const tiles = cal.partial
    ? html`${tile(`${p.title} (${p.range})`, compactUsd(kpi.period.now), change(kpi.period.now, kpi.period.before, kpi.period.gap, `vs ${dayRange(cal.m1, cal.prevEnd)}, same days (${compactUsd(kpi.period.before)})`), true)}
${tile(`Yesterday (${fmtDay(kpi.day.day)})`, compactUsd(kpi.day.now), change(kpi.day.now, kpi.day.before, kpi.day.gap, `vs ${fmtDay(addDays(kpi.day.day, -1))}`))}
${tile(`Last 7 days (${dayRange(addDays(cal.end, -6), cal.end)})`, compactUsd(kpi.week.now), change(kpi.week.now, kpi.week.before, kpi.week.gap, "vs prior 7 days"))}
${kpi.projected ? tile(`${month}, projected`, compactUsd(kpi.projected.now), change(kpi.projected.now, kpi.projected.before, kpi.projected.gap, `vs ${lastMonth}`), false, projectionHover(m)) : ""}
${lastFinal}`
    : html`${tile(`${month} (${p.range})`, compactUsd(kpi.period.now), change(kpi.period.now, kpi.period.before, kpi.period.gap, `vs ${lastMonth}, full month (${compactUsd(kpi.period.before)})`), true)}
${tile(`Last day (${fmtDay(kpi.day.day)})`, compactUsd(kpi.day.now), change(kpi.day.now, kpi.day.before, kpi.day.gap, `vs ${fmtDay(addDays(kpi.day.day, -1))}`))}
${tile(`Last 7 days (${dayRange(addDays(cal.end, -6), cal.end)})`, compactUsd(kpi.week.now), change(kpi.week.now, kpi.week.before, kpi.week.gap, "vs prior 7 days"))}
${kpi.average ? tile(`${month}, daily average`, compactUsd(kpi.average.now), change(kpi.average.now, kpi.average.before, kpi.average.gap, `vs ${lastMonth}`)) : ""}
${lastFinal}`;

  // The services table covers the period: its total, against the equal period before, and with a span each month.
  const spanned = m.covers.span > 1;
  const svcTitle = spanned ? `${nowName} (${covered})` : p.title;
  const svcVs = spanned ? `vs ${beforeName}` : p.vs;
  const svcCompares = spanned
    ? ` The change compares ${nowName} with ${beforeName}${cal.partial ? " (the same days)" : ""}.`
    : cal.partial
      ? ` The change compares ${p.range} with the same days of ${lastMonth}.`
      : ` The change compares the whole month with the whole of ${lastMonth}.`;

  return html`<h1>Spend overview</h1>
<p class="sub">Every service we track, rolled up. Open a service to see its contributors (repos, projects, keys, accounts, cards).</p>
${controlBar(cal, m.monthList, k.url, [...viewSegs(k.url, m.view), freshLine(fresh, k)])}
${banners}
<div class="row c5" id="kpi">
${tiles}
</div>
<div class="card" id="chart"><h2>${GRAIN_WORD[ch.grain]} spend by service${ch.basis === "cash" ? ", as charged" : ""}</h2>
<p class="sub">${dayRange(chartFrom, chartTo)}, US dollars ${per}.${m.topCategory ? ` ${m.topCategory.name} is ${Math.round(m.topCategory.share * 100)}% of ${p.title}.` : ""} Notes on the chart (what moved and why): ${notYet("annotations")}</p>
${chart}</div>
<div class="row c2">
<div class="card" id="mov"><h2>Top movers, ${nowName} vs ${beforeName}</h2><p class="sub">Contributors with the largest change, ${covered} against ${dayRange(m.covers.prior.from, m.covers.prior.to)}${cal.partial ? " (the same days)" : ""}. The trend is per day over ${covered}.</p>${movers}</div>
<div class="card" id="wk"><h2>By week and by month</h2><p class="sub">The same data at coarser grain, ${covered}. Weeks run Monday to Sunday.</p>${weeks}</div>
</div>
<div class="card" id="svc"><h2>Spend by service, ${svcTitle}</h2>
<p class="sub">${m.serviceCount} services tracked. <span class="tag a">metered</span> daily from the vendor's API · <span class="tag b">invoice</span> monthly, from the invoice · <span class="tag c">charges</span> from the charges billed, whatever pays them.${m.showBudget ? " Budgets come from the config." : ""}${svcCompares} Status is each service's open alerts now.</p>
${downloads("/export/overview", k.url)}
${sv.controls}${m.services.length ? html`<div class="scroll"><table><tr><th>Service</th><th>Source</th><th class="n">${spanned ? nowName : p.range}</th><th class="n">${svcVs}</th>${monthHeads(spanMonths(m.covers))}${m.showBudget ? html`<th>Month budget</th>` : ""}<th>Status</th></tr>${svcRows}${more}${m.admin ? excludedRow(m.admin.excluded, m.showBudget) : ""}</table></div>${sv.expanded ? sv.toggle : ""}` : html`<p class="empty">No service spent in ${nowName} or ${beforeName}.</p>`}
</div>
${m.admin ? adminSections(m.admin, covered, k) : ""}`;
}

/** The projected tile's hover: what the projection is made of, the biggest services first, and how each was projected. */
function projectionHover(m: OverviewV2): string {
  const top = m.kpi.projectedBy.slice(0, 6).map((x) => `${x.name} ${compactUsd(x.value)} (${x.how})`);
  const rest = m.kpi.projectedBy.slice(6).reduce((t, x) => t + x.value, 0);
  return `Each service projected the way it is billed: ${top.join(", ")}${rest ? `, the other ${m.kpi.projectedBy.length - 6} ${compactUsd(rest)}` : ""}.`;
}

/** "••4242" and the card's name when it has one (an unnamed card is named by its last four). */
function cardLabel(c: PersonalRow["c"]): string {
  const last4 = c.cardLast4 ? `••${c.cardLast4}` : "";
  const name = c.card && c.card !== c.cardLast4 ? c.card : "";
  return [last4, name].filter(Boolean).join(" ") || "—";
}

/** /personal (admin only): the personal-looking charges of the period on a page of their own. */
export function personalV2View(a: AdminOverview, covers: Period, k: ViewClock): Html {
  return html`<h1>Personal-looking charges${adminTag}</h1>
${personalSection(a, dayRange(covers.from, covers.to), k)}`;
}

/**
 * The admin-only sections at the end of the overview (m.admin is null for anyone else, so none of this is drawn or
 * read for them). The next admin-only overview section goes here, from AdminOverview. (The per-person Claude Code rows
 * are not here: they are drawn on the Claude Team service page, claudeCodeView, from ClaudeCodeSection.people.)
 */
export function adminSections(a: AdminOverview, range: string, k: ViewClock): Html {
  return personalSection(a, range, k);
}

/** "2 charges, 1 refund": a refund or credit (a negative amount) is never counted as a charge. */
const chargeWords = (charges: number, refunds: number): string =>
  [charges || !refunds ? `${charges} charge${charges === 1 ? "" : "s"}` : "", refunds ? `${refunds} refund${refunds === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");

/**
 * The [X] that marks one charge as company (client.ts markCompany posts it to dashboard/review.ts). Its tooltip says
 * what it does; its label also names the charge, so a screen reader can tell the rows' buttons apart.
 */
const markCompanyButton = (c: PersonalRow["c"]): Html =>
  html`<button type="button" class="pcx" data-review="${c.id}" title="Mark as company" aria-label="Mark as company: ${c.merchant}, ${money(c.amount)}"><span aria-hidden="true">×</span></button>`;

/**
 * The overview's last section (admin only): card charges a personal rule flagged over the days shown, by cardholder with each
 * holder's subtotal, biggest first. Never counted in any total (they are excluded as "personal-looking"). With reviews
 * on (m.reviews), each charge row ends in an [X] that marks the charge as company: it leaves the list for good. A refund
 * or credit has none (it is not a charge), nor does a charge the config's reviewed_charges decide (the config wins).
 */
function personalSection(m: AdminOverview, range: string, k: ViewClock): Html {
  const rows: PersonalRow[] = m.personal.flatMap((g) => g.charges.map((c, i) => ({ g, c, i })));
  const pl = list(k.url, PERSONAL, rows);
  let prev: PersonalGroup | null = null;
  const body = pl.rows.map((r) => {
    const head =
      r.g === prev
        ? ""
        : html`<tr class="pgrp"><td colspan="5" class="k"><b>${r.g.holder}</b> <small class="muted">${chargeWords(r.g.count, r.g.refunds)}</small></td><td class="n"><b data-personal-total="${r.g.total.toFixed(2)}">${money(r.g.total)}</b></td>${m.reviews ? html`<td class="pcxc"></td>` : ""}</tr>`;
    prev = r.g;
    return html`${head}<tr><td>${fmtDay(r.c.day)}</td><td class="k">${r.c.merchant}</td><td>${cardLabel(r.c)}</td><td>${r.g.known ? r.g.holder : html`<span class="muted">${r.g.holder}</span>`}</td><td><small>${r.c.amount < 0 ? html`<span class="tag">refund</span> ` : ""}${r.c.detail ?? "personal-looking"}</small></td><td class="n">${money(r.c.amount)}</td>${m.reviews ? html`<td class="pcxc">${m.decided.has(r.c.id) || r.c.amount < 0 ? "" : markCompanyButton(r.c)}</td>` : ""}</tr>`;
  });
  const total = m.personal.reduce((t, g) => t + g.total, 0);
  const count = m.personal.reduce((t, g) => t + g.count, 0);
  const refunds = m.personal.reduce((t, g) => t + g.refunds, 0);
  return html`<div class="card" id="pc"><h2>Personal-looking charges, ${range}${adminTag}</h2>
<p class="sub">Card charges that look personal (drugstores, groceries, barbers, dry cleaning, tobacco, liquor and the like), ${range}, and who holds the card. They are not counted in any total; an allow-list in the config clears business uses${m.reviews ? ", and × marks one charge as company" : ""}.${rows.length ? ` ${chargeWords(count, refunds)}, ${money(total)}.` : ""}</p>
${rows.length ? html`${pl.controls}<div class="scroll"><table><tr><th>Date</th><th>Merchant</th><th>Card</th><th>Cardholder</th><th>Why flagged</th><th class="n">Amount</th>${m.reviews ? html`<th class="pcxc"><span class="sr">Mark as company</span></th>` : ""}</tr>${body}</table></div>${pl.toggle}` : html`<p class="empty">No personal-looking charges in ${range}.</p>`}
${m.reviewedCount ? html`<p class="sub" data-reviewed="${m.reviewedCount}">${m.reviewedCount} charge${m.reviewedCount === 1 ? "" : "s"} in ${range} reviewed as business (marked as company, or the config's reviewed_charges), not listed here.</p>` : ""}
</div>`;
}

// ---- 2. service drill-down ----

export function serviceV2View(m: ServiceV2, k: ViewClock, bridge: Bridge | null = null, recError: string | null = null): Html {
  const s = m.service;
  const { cal } = m;
  const month = monthName(cal.m0);
  const lastMonth = monthName(cal.m1);
  const p = periodWords(cal);
  const vsShort = cal.partial ? `vs ${dayRange(cal.m1, cal.prevEnd)}` : `vs ${lastMonth}`;
  const asOf = cal.partial && m.source?.okAt ? `, as of ${fmtWhen(m.source.okAt, k.now, k.timeZone)}` : "";
  const fresh = m.source ? html`<span class="fresh">Newest data: ${m.source.okAt ? fmtWhen(m.source.okAt, k.now, k.timeZone) : "never"} · lag under ${m.source.maxLagHours} hours${m.source.ok ? "" : " · stale"}</span>` : html`<span class="fresh">No source collects this service</span>`;
  const rootOne = m.rootKind ? kindOne(m.rootKind) : "contributor";
  const rootMany = m.rootKind ? kindMany(m.rootKind) : "contributors";
  const childOne = m.childKind ? kindOne(m.childKind) : null;

  const usual = m.usual
    ? tile(
        m.usual.frozen ? "Usual day before the first alert" : cal.partial ? "Usual day" : `Usual day, end of ${month}`,
        money(m.usual.value),
        m.usual.frozen ? `At ${m.compare}. Median of the days before the first flag, frozen ${fmtDay(m.usual.since ?? cal.today)}` : `At ${m.compare}. Median of the last 28 days${cal.partial ? "" : ` to ${fmtDay(cal.end)}`}`,
      )
    : tile("Usual day", "—", "Not enough history yet");
  const after = cal.partial
    ? m.afterFirst
      ? tile("Spent after the first alert day", money(m.afterFirst.total), `${dayRange(m.afterFirst.from, cal.today)}, net, ${s.name} only`)
      : tile("Spent after the first alert day", "—", "No spike in the window")
    : m.peak && m.peak.value > 0
      ? tile(`Biggest day in ${month}`, money(m.peak.value), `${fmtDay(m.peak.day)}, net`)
      : tile(`Biggest day in ${month}`, "—", "Nothing spent that month");

  const daily = m.daily.length
    ? html`${legend([{ name: "Within expected range", color: COLORS.s1 }, { name: `Flagged by the spike check (${m.flaggedDays} day${m.flaggedDays === 1 ? "" : "s"})`, color: COLORS.crit, tri: true }])}
${columnChart(
  m.daily.map((d): Column => ({ day: d.day, value: d.net, flagged: d.flagged, notes: [`list price ${money(d.list)}`, ...(d.flagged ? ["flagged by the spike check"] : [])] })),
  { label: `${s.name} daily spend, ${dayRange(m.daily[0].day, cal.end)}`, labels: peakLabels(m.daily.map((d) => ({ day: d.day, value: d.net }))), dividers: m.daily[0].day.slice(0, 7) !== cal.end.slice(0, 7) },
)}
<details class="tv"><summary>Table view (${dayRange(m.daily[0].day, cal.end)}, ${m.daily.length} days)</summary><div class="scroll"><table><tr><th>Day</th><th class="n">Net</th><th class="n">List price</th><th>Flag</th></tr>${m.daily
        .slice()
        .reverse()
        .map((d) => html`<tr><td>${fmtDay(d.day)}</td><td class="n">${money(d.net)}</td><td class="n">${money(d.list)}</td><td>${d.flagged ? "flagged" : ""}</td></tr>`)}</table></div></details>`
    : html`<p class="empty">No spend recorded for this service in the window.</p>`;
  const dailyFrom = m.daily[0]?.day ?? cal.end;

  // The up-close view is of the current spike episode: the current month shows it.
  const closeup = !cal.partial
    ? ""
    : m.closeup
      ? html`<div class="card" id="closeup"><h2>The same days up close, at ${m.compare}: ${dayRange(m.closeup.days[0].day, m.closeup.days[m.closeup.days.length - 1].day)}</h2>
<p class="sub">The first flagged day was ${fmtDay(m.closeup.first.day)}: ${money(m.closeup.first.value)} at ${m.compare}, against a usual ${money(m.closeup.base)}. Above the line is more than ${m.spike.factor} × the usual day and at least ${money(m.spike.floor)} above it.</p>
${columnChart(
  m.closeup.days.map((d): Column => ({ day: d.day, value: d.value, flagged: d.flagged, notes: [`at ${m.compare}`, ...(d.flagged ? ["flagged by the spike check"] : [])] })),
  {
    label: `${s.name}, the days around the first alert, at ${m.compare}`,
    plotH: 200,
    marks: true,
    threshold: { value: m.closeup.threshold, note: `Alert above ${money(m.closeup.threshold)} a day at ${m.compare} (the usual ${money(m.closeup.base)}, plus at least ${money(m.spike.floor)} and at least ${m.spike.factor} ×)` },
    labels: new Map([[m.closeup.first.day, `${fmtDay(m.closeup.first.day)} · ${money(m.closeup.first.value)} · first alert`]]),
    labelAnchor: "end",
  },
)}</div>`
      : html`<div class="card" id="closeup"><h2>The same days up close, at ${m.compare}</h2><p class="empty">No spike episode in the window, so there is nothing to show up close.</p></div>`;

  const gap = m.period.gap;
  const rt = list(k.url, ROOTS(rootMany), m.roots);
  // One month column (last month), or with a span one per earlier month of the range, newest first.
  const { spanCols, heads: earlierHeads, tds: earlierTds, count: earlierCount } = earlierCols(m);
  // With a span the two tables below stack, each the full width: they gain a column per month.
  const rootCols = 6 + earlierCount;
  const trendWords = `${dayRange(m.covers.from, cal.end)}, per day`;
  const childRow = (c: { name: string; mtd: number; share: number }) =>
    html`<tr class="child"><td class="muted" title="${c.name}"><span class="nm">${c.name}</span></td><td class="n">${money(c.mtd)}</td><td>${inlineBar(c.share, COLORS.light)}</td><td class="n">${(c.share * 100).toFixed(1)}%</td><td></td>${earlierHeads.map(() => html`<td></td>`)}<td></td></tr>`;
  // The first root listed opens to its children: the top 3, or all of them once the list is expanded.
  const repoRows = rt.rows.map((r, i) => {
    const kids = i === 0 ? (rt.expanded ? r.children : r.children.slice(0, 3)) : [];
    const left = i === 0 ? r.children.length - kids.length : 0;
    return html`<tr><td class="k" title="${r.name}"><span class="nm">${r.name}</span></td><td class="n">${money(r.mtd)}</td><td>${inlineBar(r.share)}</td><td class="n">${(r.share * 100).toFixed(1)}%</td><td class="n">${change(r.mtd, r.prevSame, gap)}</td>${earlierTds(r)}<td>${spark(r.trend, COLORS.s1, `${r.name}, ${trendWords}`)}</td></tr>${kids.map(childRow)}${
      left > 0 ? html`<tr class="child"><td colspan="${rootCols}"><a class="more" href="${rt.expandHref}">Show all ${r.children.length} under ${r.name}</a></td></tr>` : ""
    }`;
  });
  const restMtd = rt.rest.reduce((t, l) => t + l.mtd, 0);
  const moreRow = rt.hidden
    ? html`<tr><td class="muted">${rt.hidden} more ${kindMany(m.rootKind ?? "other", rt.hidden)}<br>${rt.toggle}</td><td class="n">${money(restMtd)}</td><td>${inlineBar(m.period.now > 0 ? restMtd / m.period.now : 0)}</td><td class="n">${m.period.now > 0 ? ((restMtd / m.period.now) * 100).toFixed(1) : "0.0"}%</td><td class="n">${change(restMtd, rt.rest.reduce((t, l) => t + l.prevSame, 0), gap)}</td>${earlierTds({ lastMonth: rt.rest.reduce((t, l) => t + l.lastMonth, 0), months: m.monthCols.map((_, i) => rt.rest.reduce((t, l) => t + (l.months[i] ?? 0), 0)) })}<td></td></tr>`
    : "";
  const ch = list(k.url, CHILDREN(childOne ? kindMany(m.childKind ?? "other") : "items"), m.children);
  const cmax = Math.max(...m.children.map((c) => c.mtd), 1);
  const second = m.childKind
    ? html`<div id="ch"><h2>By ${childOne}, ${p.title}</h2><p class="sub">Across every ${rootOne}. A "new spender" alert fires the first day a new ${childOne} passes its daily floor.</p>${ch.controls}
<table class="nw fit"><tr><th>${cap(childOne ?? "")}</th><th class="n">${p.range}</th><th></th><th class="n">${vsShort}</th>${spanCols ? earlierHeads : html`<th class="n">${lastMonth}</th><th class="n">${monthName(cal.m2)}</th>`}</tr>${ch.rows.map(
        (c) =>
          html`<tr><td class="k" title="${c.name}"><span class="nm">${c.name}</span>${c.firstSeen && c.firstSeen >= cal.m1 ? html`<br><small>first seen ${fmtDay(c.firstSeen)}</small>` : ""}</td><td class="n">${money(c.mtd)}</td><td>${inlineBar(c.mtd / cmax)}</td><td class="n">${change(c.mtd, c.prevSame, gap)}</td>${spanCols ? earlierTds(c) : html`<td class="n muted">${money(c.lastMonth)}</td><td class="n muted">${m.lastMonthGap ? "—" : money(c.monthBefore)}</td>`}</tr>`,
      )}</table>${ch.toggle}</div>`
    : html`<h2>By the next level down</h2><p class="empty">This service's ${rootMany} have no finer breakdown.</p>`;

  const sl = m.slack;
  const slack = sl
    ? html`<div class="slack" style="margin-top:8px"><div class="av">HW</div><div><div class="hd"><b>highwater</b><span class="app">APP</span><small>${fmtDay(sl.alert.openedOn)}${sl.channel ? ` · #${sl.channel}` : ""}</small></div>
<div class="bd${sl.alert.level >= Level.CRITICAL ? "" : sl.alert.level === Level.URGENT ? " u" : " w"}"><b>${typeof sl.alert.evidence.text === "string" && sl.alert.evidence.text ? sl.alert.evidence.text : `${sl.alert.scopeLabel}: ${checkName(sl.alert.check)}`}</b><br>${checkName(sl.alert.check)} · ${LEVEL_WORDS[sl.alert.level]} · ${sl.alert.state}${sl.alert.lastFlaggedOn !== sl.alert.openedOn ? ` · last flagged ${fmtDay(sl.alert.lastFlaggedOn)}` : ""}<br><a href="${serviceHref(s.id, cal, m.view)}">Open ${s.name}</a> · <a href="/alerts">All alerts</a>${sl.owner ? ` · owner: ${sl.owner}` : ""}</div></div></div>`
    : html`<p class="empty">No alert for this service in the last 30 days.</p>`;

  return html`<div class="crumb"><a href="${withPeriod("/", cal, m.view)}">Overview</a> › ${m.categoryName} › ${s.name}</div>
<h1>${s.name}</h1>
<p class="sub">${m.repoCount} ${kindMany(m.rootKind ?? "other", m.repoCount)} with spend in ${month}${m.ownerName ? ` · owner: ${m.ownerName}` : ""} · source: ${s.primaryConnector ?? "any"}${m.otherSources.length ? ` (also seen in ${m.otherSources.join(", ")}, not counted)` : ""}, per day. Net of discounts, by day. <a href="${contributorsHref(s.id, cal, m.view)}">Contributors</a> · <a href="#rec">Reconcile with another figure</a></p>
${downloads("/export/service", k.url)}
${controlBar(cal, m.monthList, k.url, [...viewSegs(k.url, m.view), seg([{ label: `All ${rootMany}`, on: true }, ...m.roots.slice(0, 2).map((r) => ({ label: r.name, soon: true }))]), notYet("filters"), fresh])}
<div class="row c4" id="kpi">
${tile(`${cal.partial ? `${p.title} (${p.range})` : `${month} (${p.range})`}${asOf}`, money(m.period.now), change(m.period.now, m.period.before, m.period.gap, `${p.vs} (${money(m.period.before)})`))}
${m.range ? rangeTile(m.range, m.covers.span, money) : tile(`${lastMonth}, full month`, money(m.lastMonth), change(m.lastMonth, m.monthBefore, m.lastMonthGap, `vs ${monthName(cal.m2)} (${money(m.monthBefore)})`))}
${usual}
${after}
</div>
${m.chart ? serviceChartCard(m.chart, s.name, cal) : html`<div class="card" id="chart"><h2>Daily spend, ${dayRange(dailyFrom, cal.end)}</h2>
<p class="sub">Bars show what we paid (net) per day. The spike check compares ${m.compare}: a day is flagged when it is more than ${m.spike.factor} × the frozen usual day and at least ${money(m.spike.floor)} above it. Flagged days never enter the baseline, so a long ramp cannot become "normal".</p>
${daily}</div>`}
${closeup}
<div class="row${spanCols ? "" : " c2"}">
<div class="card" id="rt"><h2>By ${rootOne}, ${p.title}</h2><p class="sub">${rt.rows[0] && m.childKind ? `${rt.rows[0].name} is expanded to its ${kindMany(m.childKind)}. ` : `Every ${rootOne} that spent. `}The change compares ${cal.partial ? `the same days of ${lastMonth}` : `the whole of ${lastMonth}`}.</p>${rt.controls}
${m.roots.length ? html`<table class="nw fit"><tr><th>${cap(rootOne)}</th><th class="n">${p.range}</th><th></th><th class="n">Share</th><th class="n">${vsShort}</th>${earlierHeads}<th title="${trendWords}">Trend</th></tr>${repoRows}${moreRow}</table>${rt.expanded ? rt.toggle : ""}` : html`<p class="empty">No contributor spent in ${month} or ${lastMonth}.</p>`}</div>
<div class="card" id="side">${second}
<h2 style="margin-top:16px">What Slack showed</h2><p class="sub">The newest alert on this service, as it reads in the channel.</p>${slack}</div>
</div>
${m.splits.map((x) => splitCard(x, s.name, s.primaryConnector, p.title, p.range, lastMonth))}
${reconcileCard(m, k, bridge, recError)}`;
}

/**
 * Another source's breakdown of a card-paid service (its vendor read directly): its line items by root and the next
 * level down. Shown beside the counted spend, never added to it: the card charges stay the spend.
 */
function splitCard(x: SourceSplit, service: string, primary: string | null, title: string, range: string, lastMonth: string): Html {
  const rootOne = x.rootKind ? kindOne(x.rootKind) : "line item";
  const max = Math.max(...x.roots.map((r) => r.mtd), 1);
  const rows = x.roots.slice(0, CAP.lineItems).map(
    (r) =>
      html`<tr><td class="k" title="${r.name}"><span class="nm">${r.name}</span></td><td class="n">${money(r.mtd)}</td><td>${inlineBar(r.mtd / max)}</td><td class="n">${x.total > 0 ? ((r.mtd / x.total) * 100).toFixed(1) : "0.0"}%</td><td class="n muted">${money(r.lastMonth)}</td></tr>${r.children.slice(0, CAP.childItems).map(
        (ch) => html`<tr class="child"><td class="muted" title="${ch.name}">${ch.name}</td><td class="n muted">${money(ch.mtd)}</td><td></td><td></td><td></td></tr>`,
      )}`,
  );
  const hidden = x.roots.length - CAP.lineItems;
  const more = hidden > 0 ? html`<p class="sub">${hidden} more ${kindMany(x.rootKind ?? "other", hidden)} not shown.</p>` : "";
  return html`<div class="card" id="split-${x.source}"><h2>${x.name} breakdown by ${rootOne}${x.childKind ? ` and ${kindOne(x.childKind)}` : ""}, ${title}</h2>
<p class="sub">Read from the ${x.name} API: ${money(x.total)} ${range}. Not counted: ${service}'s spend is its ${primary ?? "card"} charges, and this shows where it goes. It need not match them (billing periods, tax, other teams paid on the same card).</p>
<table class="nw fit"><tr><th>${cap(rootOne)}</th><th class="n">${range}</th><th></th><th class="n">Share</th><th class="n">${lastMonth}</th></tr>${rows}</table>${more}</div>`;
}

/** The service page's chart at another grain or on the cash basis: this service alone, no spike marks (those are daily). */
function serviceChartCard(c: SpendChart, name: string, cal: Calendar): Html {
  const from = c.buckets[0]?.from ?? cal.m0;
  const to = c.buckets[c.buckets.length - 1]?.to ?? cal.end;
  const cols = c.buckets.map((b): Column => {
    const w = bucketWords(b, c.grain, cal);
    const v = b.values.reduce((t, x) => t + x, 0);
    return { day: b.from, to: b.to, value: v, flagged: false, ...(w.label ? { label: w.label } : {}), ...(w.tick ? { tick: w.tick } : {}) };
  });
  const body = c.keys.length
    ? html`${columnChart(cols, { label: `${name}, ${GRAIN_WORD[c.grain].toLowerCase()} spend, ${BASIS_WORD[c.basis].toLowerCase()}`, step: c.grain === "week" ? 7 : 1, dividers: crossesMonths(c), ...basisTip(c) })}
<details class="tv"><summary>Table view (${dayRange(from, to)}, ${cols.length} ${c.grain === "day" ? "days" : c.grain === "week" ? "weeks" : "months"})</summary><div class="scroll"><table><tr><th>${c.grain === "day" ? "Day" : c.grain === "week" ? "Week" : "Month"}</th><th class="n">Net</th></tr>${[...c.buckets]
        .reverse()
        .map((b) => html`<tr><td>${bucketWords(b, c.grain, cal).label ?? fmtDay(b.from)}</td><td class="n">${money(b.values.reduce((t, x) => t + x, 0))}</td></tr>`)}</table></div></details>`
    : html`<p class="empty">${c.basis === "cash" ? `No card charge or invoice for ${name} was posted ${dayRange(from, to)}.` : `No spend recorded ${dayRange(from, to)}.`}</p>`;
  return html`<div class="card" id="chart"><h2>${GRAIN_WORD[c.grain]} spend${c.basis === "cash" ? ", as charged" : ""}, ${dayRange(from, to)}</h2>${basisNote(c)}${body}</div>`;
}

/**
 * The dashboard's one Excluded row (admin only), under the services: everything an exclusion rule kept out of the totals over the
 * days shown (account patterns, asset purchases, card charges that are not operational spend). Never counted. Hover
 * for the breakdown; open it for the same breakdown by reason, then by account or merchant.
 */
function excludedRow(x: AdminOverview["excluded"], showBudget: boolean): Html | "" {
  if (!x) return "";
  const hover = x.reasons.map((r) => `${r.reason} ${money(r.total)}: ${r.items.map((i) => `${i.name} ${money(i.total)}`).join(", ")}`).join(" · ");
  const detail = html`<details class="excl"><summary>Excluded${adminTag}</summary><table class="nw">${x.reasons.map(
    (r) => html`<tr><td class="k">${r.reason}</td><td class="n">${money(r.total)}</td></tr>${r.items.map((i) => html`<tr class="child"><td class="muted">${i.name}</td><td class="n muted">${money(i.total)}</td></tr>`)}`,
  )}</table></details>`;
  return html`<tr class="exrow" title="${hover}"><td class="k">${detail}<small>not counted in any total · ${x.reasons.length} reason${x.reasons.length === 1 ? "" : "s"}</small></td><td><span class="tag">excluded</span></td><td class="n muted" data-excluded="${x.total.toFixed(2)}">${money(x.total)}</td><td class="n muted">—</td>${x.months.map((t) => html`<td class="n muted">${money(t)}</td>`)}${showBudget ? html`<td></td>` : ""}<td></td></tr>`;
}

/** Label the tallest column. */

function peakLabels(days: { day: string; value: number }[]): Map<string, string> {
  const peak = days.reduce<{ day: string; value: number } | null>((p, d) => (!p || d.value > p.value ? d : p), null);
  return peak && peak.value > 0 ? new Map([[peak.day, money(peak.value)]]) : new Map();
}

// ---- 3. contributors ----

export function contributorsV2View(m: ContributorsV2, k: ViewClock): Html {
  const s = m.service;
  const { cal } = m;
  const month = monthName(cal.m0);
  const p = periodWords(cal);
  const vsShort = cal.partial ? `vs ${dayRange(cal.m1, cal.prevEnd)}` : `vs ${monthName(cal.m1)}`;
  const rootMany = m.rootKind ? kindMany(m.rootKind) : "contributors";
  const childMany = m.childKind ? kindMany(m.childKind) : null;
  const tableTitle = childMany ? `${cap(rootMany)} and ${childMany}` : cap(rootMany);

  const split = m.split.length
    ? html`<div class="segbar" role="img" aria-label="${s.name} spend split by ${m.rootKind ? kindOne(m.rootKind) : "contributor"}">${m.split.map((x, i) => {
        const color = i < 5 ? SERIES_COLORS[i] : COLORS.other;
        const share = m.mtd > 0 ? x.mtd / m.mtd : 0;
        return html`<div class="${i === 3 || i >= 5 ? "dk" : ""}" style="flex:${Math.max(x.mtd, 0).toFixed(2)};background:${color}" title="${x.name}: ${money(x.mtd)} (${Math.round(share * 100)}%)">${share >= 0.07 ? money(x.mtd) : ""}</div>`;
      })}</div>${legend(m.split.map((x, i) => ({ name: `${x.name}${m.mtd > 0 && x.mtd / m.mtd < 0.07 ? ` ${money(x.mtd)}` : ""}`, color: i < 5 ? SERIES_COLORS[i] : COLORS.other })))}`
    : html`<p class="empty">Nothing spent in ${month}${cal.partial ? " yet" : ""}.</p>`;

  const li = list(k.url, ITEMS(rootMany), m.items);
  const budgetCell = (r: LineItem["row"]) =>
    m.showBudget ? html`<td>${r.budget ? html`${meter(r.budget.used)}<small>${money(r.mtd)} of ${money(r.budget.monthly)} · budget</small>` : r.child ? "" : html`<small class="muted">no limit set</small>`}</td>` : "";
  // With a span, one column per earlier month of the range (newest first); the trend is per day over the period.
  const spanCols = m.monthCols.length > 0;
  const covered = dayRange(m.covers.from, cal.end);
  const itemRow = (r: LineItem["row"]) =>
    html`<tr${r.child ? html` class="child"` : ""}><td${r.child ? "" : html` class="k"`}>${r.name}${r.detail ? html`<br><small>${r.detail}</small>` : ""}</td><td class="${r.owner || r.child ? "muted" : "up"}">${r.owner ?? (r.child ? "" : "unassigned")}</td><td class="n">${money(r.mtd)}</td><td class="n">${change(r.mtd, r.prevSame, m.gap)}</td>${spanCols ? monthTds(m.monthCols.map((x, i) => ({ month: x.month, gap: x.gap, total: r.months[i] ?? 0 }))) : ""}${budgetCell(r)}<td>${r.status.mark != null ? st(markOf(r.status.mark), r.status.text) : ""}</td><td>${
      r.trend ? spark(r.trend, r.status.mark != null && r.status.mark >= Level.URGENT ? COLORS.crit : COLORS.s1, `${r.name}, ${covered}`) : ""
    }</td></tr>`;
  const cols = (m.showBudget ? 7 : 6) + m.monthCols.length;
  // Each line item shows its top children; the expanded list shows all of them.
  const rows = li.rows.map((it) => {
    const kids = li.expanded ? it.children : it.children.slice(0, CAP.childItems);
    const left = it.children.length - kids.length;
    return html`${itemRow(it.row)}${kids.map(itemRow)}${
      left > 0 ? html`<tr class="child"><td colspan="${cols}"><a class="more" href="${li.expandHref}">Show all ${it.children.length} ${kindMany(m.childKind ?? "other", it.children.length)} under ${it.row.name}</a></td></tr>` : ""
    }`;
  });

  // The per-day chart covers the period (the month shown, or the span's months); another grain or the cash basis is
  // the service page's plain chart.
  const dailyFrom = m.daily[0]?.day ?? m.covers.from;
  const peak = m.daily.reduce((x, d) => (d.net > x.net ? d : x), { day: "", net: 0 });
  const dailyChart = m.daily.some((d) => d.net !== 0)
    ? html`${columnChart(
        m.daily.map((d): Column => ({ day: d.day, value: d.net, flagged: d.flagged, notes: d.flagged ? ["flagged by the spike check"] : [] })),
        { label: `${s.name} daily spend, ${dayRange(dailyFrom, cal.end)}`, plotH: 170, labels: peak.day ? new Map([[peak.day, money(peak.net)]]) : undefined, dividers: dailyFrom.slice(0, 7) !== cal.end.slice(0, 7) },
      )}<details class="tv"><summary>Table view (${dayRange(dailyFrom, cal.end)}, ${m.daily.length} days)</summary><div class="scroll"><table><tr><th>Day</th><th class="n">Spend</th></tr>${m.daily
        .slice()
        .reverse()
        .map((d) => html`<tr><td>${fmtDay(d.day)}</td><td class="n">${money(d.net)}</td></tr>`)}</table></div></details>`
    : html`<p class="empty">No spend ${dayRange(m.covers.from, cal.end)}.</p>`;
  const perDay = m.chart
    ? serviceChartCard(m.chart, s.name, cal)
    : html`<div class="card" id="chart"><h2>${s.name} spend per day, ${dayRange(dailyFrom, cal.end)}</h2><p class="sub">US dollars, all ${rootMany}.</p>${dailyChart}</div>`;

  const others = m.seats
    ? html`<table class="nw"><tr><th>Line item</th><th class="n">${p.range}</th></tr><tr><td class="k">Seats and plans<br><small>${m.seats.count} line item${m.seats.count === 1 ? "" : "s"}</small></td><td class="n">${money(m.seats.mtd)}</td></tr></table>`
    : html`<p class="empty">No seat plans or subscriptions reported for ${s.name} yet. ${notYet("subscriptions as their own line items")}</p>`;

  const biggest = m.biggest
    ? tile("Biggest line item", money(m.biggest.mtd), `${m.biggest.name} · ${Math.round(m.biggest.share * 100)}% of the service`)
    : tile("Biggest line item", "—", `Nothing spent in ${month}${cal.partial ? " yet" : ""}`);

  const tb = list(k.url, TABS, m.tabs);

  return html`<div class="crumb"><a href="${withPeriod("/", cal, m.view)}">Overview</a> › ${m.categoryName} › <a href="${serviceHref(s.id, cal, m.view)}">${s.name}</a></div>
<h1>${s.name}</h1>
<p class="sub">One service, every kind of contributor${m.rootKind ? ` (${rootMany}${childMany ? `, their ${childMany}` : ""})` : ""}: the line items it breaks out into. Each rolls up to the service total; how it is paid is on the payment health page.</p>
${controlBar(cal, m.monthList, k.url, [...viewSegs(k.url, m.view), seg([...tb.rows, ...(tb.rows.some((t) => t.id === s.id) ? [] : m.tabs.filter((t) => t.id === s.id))].map((t) => ({ label: t.name, href: contributorsHref(t.id, cal, m.view), on: t.id === s.id }))), tb.toggle, freshLine(m.sources, k)], "tabs")}
<div class="row ${m.range ? "c5" : "c4"}" id="kpi">
${tile(`${s.name}, ${p.title}`, money(m.mtd), change(m.mtd, m.prevSame, m.gap, p.vs))}
${m.range ? rangeTile(m.range, m.covers.span, money) : ""}
${tile(`${cap(rootMany)} (${m.rootCount} ${kindMany(m.rootKind ?? "other", m.rootCount)}${m.childKind ? `, ${m.childCount} ${kindMany(m.childKind, m.childCount)}` : ""})`, money(m.rootsMtd), `${m.mtd > 0 ? Math.round((m.rootsMtd / m.mtd) * 100) : 0}% of the service`)}
${m.seats ? tile("Seats and plan charges", money(m.seats.mtd), `${m.seats.count} contributor${m.seats.count === 1 ? "" : "s"}`) : tile("Seats and plan charges", "—", html`${notYet("no seat or plan charges reported for this service")}`)}
${biggest}
</div>
<div class="card" id="split"><h2>${s.name} spend by ${m.rootKind ? kindOne(m.rootKind) : "contributor"}, ${p.title}</h2><p class="sub">${money(m.mtd)} across ${m.rootCount} ${kindMany(m.rootKind ?? "other", m.rootCount)}.</p>${split}</div>
<div class="card" id="li"><h2>${tableTitle}</h2><p class="sub">${m.showBudget ? "Budgets come from the config (a contributor budget). " : ""}Owner comes from the contributors rules in the config, then what the vendor reports. The change compares ${cal.partial ? `the same days of ${monthName(cal.m1)}` : `the whole of ${monthName(cal.m1)}`}.</p>
${li.controls}${m.items.length ? html`<div class="scroll"><table><tr><th>${cap(m.rootKind ? kindOne(m.rootKind) : "contributor")}${m.childKind ? ` / ${kindOne(m.childKind)}` : ""}</th><th>Owner</th><th class="n">${p.range}</th><th class="n">${vsShort}</th>${spanCols ? monthHeads(m.monthCols.map((x) => x.month)) : ""}${m.showBudget ? html`<th>Budget</th>` : ""}<th>Status</th><th title="${covered}, per day">Trend</th></tr>${rows}</table></div>${li.toggle}` : html`<p class="empty">No contributor spent in ${month} or ${monthName(cal.m1)}.</p>`}</div>
${perDay}
<div class="card" id="other"><h2>Other ${s.name} contributors</h2><p class="sub">Seats, plans and subscriptions: not usage, but the same service and the same roll-up.</p>${others}
<p class="sub" style="margin-top:12px">Same view for every service with more than one contributor: ${m.tabs.filter((t) => t.id !== s.id).map((t, i) => html`${i ? ", " : ""}<a href="${contributorsHref(t.id, cal, m.view)}">${t.name}</a>`)}${m.tabs.length < 2 ? "none yet" : ""}.</p></div>`;
}

// ---- 4. alerts and payment health ----

const TAB_LABEL = { open: "Open", acknowledged: "Acknowledged", closed: "Closed, last 30 days" } as const;

function alertState(a: Pick<AlertRow, "state" | "openedOn" | "actionBy" | "actionOn" | "closedOn" | "closeReason">, today: string): string {
  if (a.state === "open") {
    const days = Math.round((Date.parse(today) - Date.parse(a.openedOn)) / 86_400_000);
    return `Open · ${days} day${days === 1 ? "" : "s"}`;
  }
  if (a.state === "acknowledged") return `Acknowledged${a.actionBy ? ` by ${a.actionBy}` : ""}${a.actionOn ? ` on ${fmtDay(a.actionOn)}` : ""}`;
  return `${a.state === "re-baselined" ? "Re-baselined" : "Closed"}${a.closedOn ? ` ${fmtDay(a.closedOn)}` : ""}${a.actionBy ? ` by ${a.actionBy}` : ""}${a.closeReason ? ` · ${a.closeReason}` : ""}`;
}

function sourceStatus(s: SourceFreshness): Html {
  if (!s.okAt) return st("crit", s.lastError ? `Never read · ${s.lastError}` : "Never read");
  if (s.ok) return st("ok", s.gaps ? `OK · gaps: ${s.gaps}` : "OK");
  if (s.problem) return st("warn", `Stale · ${s.problem}`);
  return st(s.hoursAgo != null && s.hoursAgo >= s.maxLagHours * 2 ? "crit" : "warn", `Stale ${Math.round(s.hoursAgo ?? 0)} h${s.lastError ? ` · ${s.lastError}` : ""}`);
}

/** What the failing payments owe: the sum of the known amounts, and how many amounts are unknown (never added as $0). */
function owedLine(t: AlertsV2["tiles"]): string {
  const known = t.failing - t.unknownAmounts;
  const parts = [...(known ? [`about ${compactUsd(t.outstanding)} outstanding`] : []), ...(t.unknownAmounts ? [`${t.unknownAmounts} amount${t.unknownAmounts === 1 ? "" : "s"} unknown`] : [])];
  return parts.join(" · ");
}

export function alertsV2View(m: AlertsV2, k: ViewClock): Html {
  const { cal } = m;
  const t = m.tiles;
  const mtdRange = dayRange(cal.m0, cal.today);
  const byLevel = t.byLevel.filter((x) => x.n).map((x) => `${x.n} ${LEVEL_WORDS[x.level].toLowerCase()}`).join(" · ");
  const al = list(k.url, { key: "al", cap: CAP.alerts, noun: "alerts", sorts: ALERT_SORTS }, m.rows);
  const anomalies = m.rows.length
    ? html`${al.controls}<div class="scroll"><table><tr><th>Level</th><th>Service · contributor</th><th>Rule</th><th>What happened</th><th class="n">Since</th><th>Owner</th><th>State</th></tr>${al.rows.map((a) => {
        const lv: LevelValue = a.state === "closed" || a.state === "re-baselined" ? a.peakLevel : a.level;
        return html`<tr><td>${st(markOf(lv), LEVEL_WORDS[lv])}</td><td class="k">${a.scopeLabel}<br><small>${a.scopeKey.split(":")[0]}</small></td><td>${checkName(a.check)}</td><td>${typeof a.evidence.text === "string" ? a.evidence.text : ""}</td><td class="n">${fmtDay(a.openedOn)}</td><td class="muted">${m.owners.get(a.alertKey) ?? ""}</td><td class="muted">${alertState(a, cal.today)}</td></tr>`;
      })}</table></div>${al.toggle}`
    : html`<p class="empty">${m.tab === "open" ? "No open spend alerts." : m.tab === "acknowledged" ? "No acknowledged spend alerts." : "Nothing closed in the last 30 days."}</p>`;

// By default the breaches only (at the warn line or over); one click lists every budget, sorted as asked.
const breaches = m.budgets.filter((b) => b.used >= m.warnAt).length;
const bud = list(k.url, { key: "bud", cap: breaches, noun: "budgets", less: "Show breaches only", sorts: BUDGET_SORTS }, m.budgets);
const budgets = m.budgets.length
  ? html`${bud.rows.length ? html`${bud.controls}<table><tr><th>Service · contributor</th><th class="n">${mtdRange}</th><th class="n">Budget</th><th></th><th>Status</th></tr>${bud.rows.map(
      (b) => html`<tr><td class="k">${b.label}</td><td class="n">${money(b.mtd)}</td><td class="n muted">${money(b.monthly)}</td><td>${meter(b.used, markOf(b.level))}</td><td>${st(markOf(b.level), `${Math.round(b.used * 100).toLocaleString("en-US")}%`)}</td></tr>`,
    )}</table>` : html`<p class="empty">Every budget is under ${Math.round(m.warnAt * 100)}%.</p>`}${bud.toggle}`
  : html`<p class="empty">No budgets are set in the config.</p>`;

  const sources = m.sources.length
    ? html`<table class="nw"><tr><th>Source</th><th>Last good read</th><th>Normal lag</th><th>Status</th></tr>${m.sources.map(
        (s) => html`<tr><td class="k">${s.id}<br><small>${s.type}</small></td><td>${s.okAt ? fmtWhen(s.okAt, k.now, k.timeZone) : "never"}</td><td class="muted">under ${s.maxLagHours} h</td><td>${sourceStatus(s)}</td></tr>`,
      )}</table>`
    : html`<p class="empty">No sources are enabled.</p>`;

  const payments = m.payments.length
    ? html`<div class="scroll"><table><tr><th>State</th><th>Vendor</th><th>What happened</th><th class="n">Amount</th><th>Card${m.admin && m.payments.some((p) => p.event.cardLast4 || p.event.cardholder) ? adminTag : ""}</th><th>Owner</th></tr>${m.payments.map(
        (p) =>
          html`<tr><td>${st(markOf(p.level), p.settled ? "Settled" : p.level === Level.CRITICAL ? "Failing" : "Watch")}</td><td class="k">${p.event.vendor}</td><td>${cap(p.event.type.replace(/_/g, " "))} ${fmtWhen(p.event.seenAt, k.now, k.timeZone)}<br><small>${p.event.summary}${p.event.reason ? ` · ${p.event.reason}` : ""}${p.settled ? " · settled by a later payment" : ""}</small></td><td class="n">${p.amount == null ? "" : money(p.amount)}</td><td class="muted">${p.card ?? (p.event.cardLast4 || p.event.cardholder ? "shown to admins" : "unknown")}</td><td class="muted">${m.paymentOwner.get(`${p.event.connector}:${p.event.externalId}`) ?? ""}</td></tr>`,
      )}</table></div>`
    : html`<p class="empty">No failed, declined or past-due payments in the last 30 days.</p>`;

  const cards = m.cards.length
    ? html`<div class="scroll"><table><tr><th>Card</th><th class="n">Used this cycle</th><th class="n">Limit</th><th></th><th>Status</th><th>Note</th></tr>${m.cards.map(
        (c) =>
          html`<tr><td class="k">${c.card.name}${c.serviceName ? html`<br><small>${c.serviceName}</small>` : ""}</td><td class="n">${c.spent == null ? "—" : money(c.spent)}</td><td class="n muted">${c.card.limit == null ? "—" : money(c.card.limit)}</td><td>${c.used == null ? "" : meter(c.used, markOf(c.level))}</td><td>${c.used == null ? st("na", "no limit known") : st(markOf(c.level), `${Math.round(c.used * 100)}%`)}</td><td class="muted">updated ${fmtWhen(c.card.updatedAt, k.now, k.timeZone)} · next bill est. ${notYet("")}</td></tr>`,
      )}</table></div>`
    : html`<p class="empty">No cards recorded.</p>`;

  // Paying an account we can't see: its own heading. The model leaves out the card and holder for anyone not an admin;
  // an admin gets both, in the Card column and in the alert's text, so both columns are tagged.
  const ua = m.admin ? adminTag : "";
  const unseen = m.unseen.length
    ? html`<div class="scroll"><table><tr><th>Level</th><th>Vendor</th><th>Card${ua}</th><th>What happened${ua}</th><th class="n">Since</th><th>State</th></tr>${m.unseen.map(
        (u) => html`<tr><td>${st(markOf(u.level), LEVEL_WORDS[u.level])}</td><td class="k">${u.vendor}</td><td class="muted">${u.card ?? "shown to admins"}</td><td><b>${u.title}</b><br>${u.text}</td><td class="n">${fmtDay(u.openedOn)}</td><td class="muted">${alertState(u.row, cal.today)}</td></tr>`,
      )}</table></div>`
    : html`<p class="empty">No card is paying a vendor account highwater can't see.</p>`;

  const route = m.route ? `Alerts post to #${m.route}${m.criticalTo.length ? ` · critical alerts also mention ${m.criticalTo.join(" and ")}` : ""}` : "No Slack route is configured";
  return html`<h1>Alerts &amp; payment health</h1>
<p class="sub">Two questions: is anything costing more than it should, and is every bill actually getting paid.</p>
<div class="filters">${seg((["open", "acknowledged", "closed"] as const).map((tab) => ({ label: `${TAB_LABEL[tab]} (${m.counts[tab]})`, href: tab === "open" ? "/alerts" : `/alerts?state=${tab}`, on: tab === m.tab })))}${seg([{ label: "All owners", on: true }, { label: "Mine", soon: true }])}${notYet("Mine")}<span class="fresh">${route}</span></div>
<div class="row c4">
${tile("Open spend alerts", String(t.open), byLevel || "none open")}
${tile("Payments failing or past due", String(t.failing), t.failing ? owedLine(t) : "every bill paid")}
${tile("Cards at 90% or more", String(t.cardsNear), `of ${t.cardsAll} card${t.cardsAll === 1 ? "" : "s"}`)}
${tile("Sources reporting on time", `${t.sourcesOk} of ${t.sourcesAll}`, `${t.stale} stale · ${t.never} not connected`)}
</div>
<div class="card" id="al"><h2>Spend anomalies</h2><p class="sub">One alert per contributor per rule. An alert stays open until someone closes it or re-baselines it; it does not fade because the spike kept going.</p>${anomalies}</div>
<div class="row c2">
<div class="card" id="bud"><h2>Budget breaches</h2><p class="sub">Month to date against the monthly budget. Warn at ${Math.round(m.warnAt * 100)}%, critical at 100%.</p>${budgets}</div>
<div class="card"><h2>Data sources</h2><p class="sub">A silent collector is itself an alert. Each source has an expected lag; past it, it shows here and alerts.</p>${sources}</div>
</div>
<div class="card" id="unseen"><h2>Paying an account we can't see</h2><p class="sub">Card charges to a vendor whose account highwater reads, that match no payment in that account: the card is funding another account of that vendor. One alert per vendor and card. Get access to that account, or move it onto a card we manage.</p>${unseen}</div>
<div class="card"><h2>Payments failing, declined or past due</h2><p class="sub">Read from vendor billing emails and card transactions. A failed or past-due payment is critical the moment it is seen. A card decline shows the amount the merchant tried to charge: critical when it is large or the same merchant and card keep declining (checks.payment), a warning otherwise.</p>${payments}</div>
<div class="card"><h2>Vendor cards against their monthly limits</h2><p class="sub">Spend this cycle against each card's limit. Comparing the vendor's estimate of the next bill to the limit before it is charged is ${notYet("")}</p>${cards}</div>`;
}

// ---- a card-paid service's page: by person → card → line item (admins only) ----

/**
 * The By person card of a card-paid service (index.ts reads it for an admin only): each cardholder, the cards they pay
 * the service with, and the line items on each card. Every row is tagged admin-only.
 */
export function cardPeopleView(s: CardPeopleSection, service: string, range: string): Html {
  const share = (n: number) => (s.total > 0 ? n / s.total : 0);
  const rows = s.people.map(
    (p) =>
      html`<tr class="pgrp" data-holder="${p.holder}" data-holder-total="${p.total.toFixed(2)}"><td class="k"><b>${p.known ? p.holder : "Unknown holder"}</b></td><td class="n"><b>${money(p.total)}</b></td><td>${inlineBar(share(p.total))}</td><td class="n">${p.charges}</td></tr>${p.cards.map(
        (c) =>
          html`<tr class="child" data-card="${c.label}" data-total="${c.total.toFixed(2)}"><td>${c.label}</td><td class="n">${money(c.total)}</td><td>${inlineBar(share(c.total), COLORS.light)}</td><td class="n">${c.charges}</td></tr>${c.items.map(
            (i) =>
              html`<tr class="child" data-item="${i.item ?? ""}" data-total="${i.total.toFixed(2)}"><td class="muted" style="padding-left:46px">${i.item ?? "(line item not recorded yet)"}</td><td class="n muted">${money(i.total)}</td><td></td><td class="n muted">${i.charges}</td></tr>`,
          )}`,
      )}`,
  );
  return html`<div class="card" id="people"><h2>${service} by person → card → line item, ${range}</h2>
<p class="sub">Who pays for ${service}, from the card ledger: each card's holder (the card's configured owner, else the person it is issued to), the cards they pay it with, and the line items on each card, so a plan and its extra usage stay apart. Purchases only: refunds are not netted here.</p>
${s.people.length ? html`<div class="scroll"><table><tr><th>Person / card / line item${adminTag}</th><th class="n">Charged</th><th></th><th class="n">Charges</th></tr>${rows}</table></div>` : html`<p class="empty">No card charge for ${service} was posted ${range}.</p>`}
</div>`;
}

// ---- the Claude Team service page: Claude Code by person → model ----

/** 1234567 → "1.2M": token counts. */
const count = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(Math.round(n)));
const TOKEN_TYPES = [
  ["input", "in"],
  ["output", "out"],
  ["cacheRead", "cache read"],
  ["cacheCreation", "cache write"],
] as const;
const tokenWords = (u: ModelUsage) => TOKEN_TYPES.filter(([t]) => u.tokens[t]).map(([t, w]) => `${count(u.tokens[t] ?? 0)} ${w}`).join(" · ") || "—";

/**
 * The section under the Claude Team service (web.otlp.claude_team): billed extra usage, what Claude Code reported, and the
 * rest (chat, Cowork); then the usage by model, and for an admin (s.people set) by person, then model.
 */
export function claudeCodeView(s: ClaudeCodeSection, range: string, admin: boolean): Html {
  const share = (n: number) => (s.reported > 0 ? n / s.reported : 0);
  const modelRow = (u: ModelUsage, sub: boolean) =>
    html`<tr${sub ? html` class="child"` : ""} data-model="${u.model}"><td class="${sub ? "muted" : "k"}">${u.model}</td><td class="n">${money(u.cost)}</td><td>${inlineBar(share(u.cost), sub ? COLORS.light : undefined)}</td><td><small>${tokenWords(u)}</small></td></tr>`;
  const head = html`<tr><th>${s.people ? html`Person / model${adminTag}` : "Model"}</th><th class="n">Reported cost</th><th></th><th>Tokens</th></tr>`;
  const rows = s.people
    ? s.people.map((p) => html`<tr class="pgrp" data-person="${p.email}"><td class="k"><b>${p.email || "(no email sent)"}</b></td><td class="n"><b>${money(p.cost)}</b></td><td>${inlineBar(share(p.cost))}</td><td><small>${count(p.tokenTotal)} tokens</small></td></tr>${p.models.map((u) => modelRow(u, true))}`)
    : s.models.map((u) => modelRow(u, false));
  const over = s.over != null ? html`<p class="sub" data-over="${s.over.toFixed(2)}"><b>Claude Code reported ${money(s.over)} more than was billed for ${range}.</b> Its cost is its own estimate at list price and includes usage inside the seats' allowance, so unattributed is shown as $0, not below.</p>` : "";
  return html`<div class="card" id="claude-code"><h2>Claude Code by person → model, ${range}</h2>
<p class="sub">From Claude Code's own usage metrics (OpenTelemetry, pushed by every signed-in member's Claude Code). Unattributed is billed extra usage less Claude Code's reported cost: chat and Cowork, which report nothing.${admin ? "" : " Per-person rows are for admins."}</p>
<div class="row c3">${tile("Billed extra usage", money(s.billed), range)}${tile("Claude Code reported", money(s.reported), "its own cost estimate")}${tile("Unattributed (chat/Cowork)", html`<span data-unattributed="${s.unattributed.toFixed(2)}">${money(s.unattributed)}</span>`, "billed − Claude Code")}</div>
${over}
${s.models.length ? html`<div class="scroll"><table>${head}${rows}</table></div>` : html`<p class="empty">No Claude Code usage reported for ${range}.</p>`}
</div>`;
}

// ---- month-end: exports, unbilled accruals, reconcile ----

/**
 * "Download .xlsx · CSV": the page's export, with the page's own query (month, span, grain, basis, sorts), so it is
 * what the page shows. Outside the control bar: the script swaps the page only for the bar's links (client.ts).
 */
function downloads(path: string, url: URL, search: string = url.search): Html {
  const csv = `${path}${search ? `${search}&` : "?"}format=csv`;
  return html`<p class="dl"><a href="${path}${search}">Download .xlsx</a> · <a href="${csv}">CSV</a> <small class="muted">what this page shows, every row, with its period and Accrued/Cash mode</small></p>`;
}

/** Dollars with cents: finance reads month-end to the cent. */
const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dayYear = (d: string) => `${fmtDay(d)}, ${d.slice(0, 4)}`;
const monthYear = (m: string) => `${monthName(m)} ${m.slice(0, 4)}`;

const BASIS_TAG: Record<AccrualBasis, { cls: string; word: string; hover: string }> = {
  provider: { cls: "a", word: "provider-reported", hover: "The vendor's own dollars, read from its API" },
  estimate: { cls: "b", word: "estimate", hover: "Priced by highwater from the vendor's usage (list prices): true it up to the vendor's invoice" },
  card: { cls: "c", word: "card charges", hover: "Counted from its card charges: its spend is cash already, nothing to accrue" },
  invoice: { cls: "c", word: "invoices", hover: "Counted from its invoices: its spend is cash already, nothing to accrue" },
};

/** The admin-only receipt route for a Brex charge shown on the month-end page of `month`. */
const receiptHref = (month: string, id: string) => `/receipt?close=${monthParam(month)}&id=${encodeURIComponent(id)}`;

/**
 * /month-end: the unbilled accruals of a closed month, biggest first, for finance (every signed-in user). Amounts under
 * the accrual threshold are listed apart, collapsed, below the table and out of the total; `toggle` (an admin, with the
 * review login) draws each row's "Always accrue" and "Prepaid" switches (client.ts alwaysAccrue). A service marked
 * Prepaid shows bought, used and balance in its Prepaid / credits cell instead of spend (month-end.ts prepaidLedger).
 */
export function monthEndView(me: MonthEnd, k: ViewClock, toggle = false): Html {
  const month = monthYear(me.month);
  const limit = `$${me.threshold.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  const picker = me.closed.length
    ? html`<p class="sub mepick">Month-end: ${me.closed.slice(0, 13).map((m, i) => html`${i ? " · " : ""}${m === me.month ? html`<b aria-current="true">${monthYear(m)}</b>` : html`<a href="/month-end?close=${monthParam(m)}">${monthYear(m)}</a>`}`)}</p>`
    : "";
  const row = (r: MonthEnd["rows"][number]) => {
    const tag = BASIS_TAG[r.basis];
    const cash = r.basis === "card" || r.basis === "invoice";
    // Admin only (the ids are there for an admin only, month-end.ts): a receipt link per Brex charge, fetched on the click.
    const links = (ids: string[] | undefined) => (ids?.length ? html` ${ids.map((id, i) => html`${i ? " " : ""}<a class="rcpt" href="${receiptHref(me.month, id)}" target="_blank" rel="noopener noreferrer">receipt${ids.length > 1 ? ` ${i + 1}` : ""}</a>`)}` : "");
    const cardList = r.cardCharges?.length
      ? html`<details class="rcpts"><summary><small>${r.cardCharges.length} Brex charge${r.cardCharges.length === 1 ? "" : "s"}${adminTag}</small></summary>${r.cardCharges.map((c, i) => html`${i ? html`<br>` : ""}<small>${fmtDay(c.day)} ${usd(c.amount)}${links([c.id])}</small>`)}</details>`
      : "";
    const paid = r.prepaid ? html`<small class="muted">its charges buy credits (Prepaid / credits)</small>${cardList}` : cash ? html`<small class="muted">its charges are its spend</small>${cardList}` : r.charges.length ? html`${r.charges.map((c, i) => html`${i ? html`<br>` : ""}<small>${fmtDay(c.day)} ${usd(c.amount)}${c.of != null ? ` (part of ${usd(c.of)})` : ""}${links(c.ids)}</small>`)}` : html`<small class="muted">none yet${r.postsUntil ? `; can post until ${dayYear(r.postsUntil)}` : ""}</small>`;
    const mark = toggle
      ? html`<td><button type="button" class="aa" data-always-service="${r.id}" data-always="${r.always ? "1" : "0"}" aria-pressed="${r.always ? "true" : "false"}" title="${r.always ? `Counted in the total whatever its amount. Click to clear.` : `Count it in the total even under ${limit}.`}">${r.always ? "Always accrue ✓" : "Always accrue"}</button></td>`
      : r.always
        ? html`<td><small class="muted">always accrue</small></td>`
        : html`<td></td>`;
    // Prepaid credits: bought, used and the balance carried forward (month-end.ts prepaidLedger); else the month's credit.
    const l = r.prepaid;
    const ledger = l
      ? html`<div class="pp-ledger" data-bought="${l.bought.toFixed(2)}" data-used="${l.used == null ? "" : l.used.toFixed(2)}" data-balance="${l.balance.toFixed(2)}"><small>bought ${usd(l.bought)}</small><br><small>${l.used == null ? html`used: <i>not reported by vendor</i>` : `used ${usd(l.used)}`}</small><br><small><b>${l.used == null ? "balance (purchases only)" : "balance"} ${usd(l.balance)}</b></small></div>`
      : r.credit
        ? usd(r.credit)
        : html`<span class="muted">—</span>`;
    const pp = toggle
      ? html`<br><button type="button" class="pp" data-prepaid-service="${r.id}" data-prepaid="${l ? "1" : "0"}" aria-pressed="${l ? "true" : "false"}" title="${l ? "Its charges buy prepaid credits. Click to count them as spend again." : "Its charges buy prepaid credits: show bought, used and balance instead of spend."}">${l ? "Prepaid ✓" : "Prepaid"}</button>`
      : "";
    return html`<tr data-service="${r.id}" data-usage="${r.usage.toFixed(2)}" data-charged="${r.charged.toFixed(2)}" data-accrue="${r.accrue.toFixed(2)}" data-credit="${r.credit.toFixed(2)}" data-basis="${r.basis}" data-always="${r.always ? "1" : "0"}" data-prepaid="${l ? "1" : "0"}"${r.ambiguous ? html` data-ambiguous="1"` : ""}><td class="k"><a href="/service?id=${encodeURIComponent(r.id)}&amp;month=${monthParam(me.month)}#rec">${r.name}</a>${r.note ? html`<br><small class="note" title="${r.note}">${r.note}</small>` : ""}</td><td><span class="tag ${tag.cls}" title="${tag.hover}">${tag.word}</span></td><td class="n">${usd(r.usage)}</td><td class="n">${usd(r.charged)}</td><td>${paid}</td><td class="n"><b>${usd(r.accrue)}</b></td><td class="n">${ledger}${pp}</td>${mark}</tr>`;
  };
  const head = html`<tr><th>Service</th><th>Basis</th><th class="n">Usage in ${monthName(me.month)}</th><th class="n">Charged so far</th><th>Charges that pay it</th><th class="n">To accrue</th><th class="n" title="Charged more than the month's usage: a prepayment, an overpayment or a double charge. Never netted against To accrue. For a service an admin marked Prepaid: credits bought and used in the month, and the balance carried forward.">Prepaid / credits</th><th title="Marked by an admin: counted in the total whatever its amount">Always accrue</th></tr>`;
  const t = me.totals;
  const table = me.rows.length
    ? html`<div class="scroll"><table class="me"><thead>${head}</thead><tbody>${me.rows.map(row)}<tr class="tot" data-total-usage="${t.usage.toFixed(2)}" data-total-charged="${t.charged.toFixed(2)}" data-total-accrue="${t.accrue.toFixed(2)}" data-total-credit="${t.credit.toFixed(2)}"><td class="k"><b>Total</b></td><td></td><td class="n"><b>${usd(t.usage)}</b></td><td class="n"><b>${usd(t.charged)}</b></td><td></td><td class="n"><b>${usd(t.accrue)}</b></td><td class="n"><b>${usd(t.credit)}</b></td><td></td></tr></tbody></table></div>`
    : html`<p class="empty">${me.below.length ? `Nothing to accrue at or over ${limit} for ${month}.` : `No usage or charges for ${month}.`}</p>`;
  const b = me.belowTotals;
  const below = me.below.length
    ? html`<details class="below" id="below-threshold"><summary>Below the ${limit} accrual threshold: ${me.below.length} ${me.below.length === 1 ? "service" : "services"}, ${usd(b.accrue)} to accrue, not in the total</summary><div class="scroll"><table class="me"><thead>${head}</thead><tbody>${me.below.map(row)}<tr class="tot" data-below-usage="${b.usage.toFixed(2)}" data-below-charged="${b.charged.toFixed(2)}" data-below-accrue="${b.accrue.toFixed(2)}"><td class="k"><b>Subtotal, below the threshold</b></td><td></td><td class="n"><b>${usd(b.usage)}</b></td><td class="n"><b>${usd(b.charged)}</b></td><td></td><td class="n"><b>${usd(b.accrue)}</b></td><td></td><td></td></tr></tbody></table></div></details>`
    : "";
  return html`<h1>Unbilled accruals, ${month}</h1>
<p class="sub">For month-end close: each service's usage in ${month} (accrued, the day it happened), minus the card charges and invoices that pay it, ${html`<b>as of ${dayYear(me.asOf)}</b>`}, including those charged after ${dayYear(me.end)}. What is left is the amount to accrue; a month charged more than its usage is a credit, shown apart and never netted. Each charge settles the oldest unpaid balance first, by dollars, up to three months back (a monthly bill in arrears). An estimated month is settled by the charge that pays it. Biggest first.</p>
${picker}
<div class="card" id="accruals"><h2>To accrue at ${dayYear(me.end)}: ${usd(t.accrue)}${t.credit ? html` <small class="muted">· prepaid / credits ${usd(t.credit)}, apart</small>` : ""}</h2>
<p class="sub" data-threshold="${me.threshold}">Accruals under ${limit} are listed below the table and left out of the total, unless an admin marks the service "Always accrue". A service an admin marks "Prepaid" buys credits: its charges show as bought, used and balance under Prepaid / credits, not as spend.</p>
<p class="sub"><span class="tag a">provider-reported</span> the vendor's own dollars · <span class="tag b">estimate</span> priced by highwater from usage: true it up to the invoice · <span class="tag c">card charges</span> counted from the charges, nothing to accrue. A note under a service says when its billing period does not follow calendar months. Open a service to reconcile its number with another one.</p>
${downloads("/export/month-end", k.url, `?close=${monthParam(me.month)}`)}
${table}${below}</div>`;
}

/**
 * A service page's reconcile helper: a GET form (the figure from the books and its months) and, once filled in, the
 * bridge from highwater's usage to that figure, line by line (month-end.ts reconcile).
 */
function reconcileCard(m: ServiceV2, k: ViewClock, b: Bridge | null, error: string | null): Html {
  const q = k.url.searchParams;
  const year = m.cal.today.slice(0, 4);
  const lastClosed = monthParam(m.cal.partial ? m.cal.m1 : m.cal.m0);
  const keep = ["month", "span", "grain", "basis"].filter((p) => q.has(p)).map((p) => html`<input type="hidden" name="${p}" value="${q.get(p) ?? ""}">`);
  const form = html`<form class="rec" method="get" action="/service"><input type="hidden" name="id" value="${m.service.id}">${keep}
<label>Your figure (US$) <input name="rec_amount" inputmode="decimal" required value="${q.get("rec_amount") ?? ""}" placeholder="1,234.56 or (1,234.56)"></label>
<label>From month <input name="rec_from" type="month" required value="${q.get("rec_from") ?? `${year}-01`}"></label>
<label>To month <input name="rec_to" type="month" required value="${q.get("rec_to") ?? lastClosed}"></label>
<button type="submit">Reconcile</button></form>`;
  const asked = q.has("rec_amount") || q.has("rec_from") || q.has("rec_to");
  const body = b
    ? html`<table class="bridge">${b.lines.map(
        (l) =>
          html`<tr data-line="${l.key}" data-amount="${l.amount.toFixed(2)}"${l.total ? html` class="tot"` : ""}><td class="k">${l.total ? html`<b>${l.label}</b>` : l.label}${l.detail ? html`<br><small class="muted">${l.detail}</small>` : ""}</td><td class="n">${l.total ? html`<b>${usd(l.amount)}</b>` : usd(l.amount)}</td></tr>`,
      )}${b.excluded ? html`<tr data-line="excluded-memo" data-amount="${b.excluded.toFixed(2)}"><td class="k muted">Memo: usage an exclusion rule kept out of ${b.service.name} (in neither number)</td><td class="n muted">${usd(b.excluded)}</td></tr>` : ""}</table>
<p class="${b.ties ? "ok" : "warn"}">${b.ties ? html`<b>Ties to your figure</b> to the cent.` : html`<b>${usd(b.lines[b.lines.length - 1].amount)} unexplained.</b> No line above accounts for it: a charge highwater does not see, a different period or basis on the books, or something not counted here.`}</p>
<details class="tv"><summary>By usage month (${b.months.length})</summary><table><tr><th>Month</th><th class="n">Usage</th><th class="n">Charged in the period</th><th>How it enters</th></tr>${b.months.map(
        (x) =>
          html`<tr><td>${monthYear(x.month)}</td><td class="n">${usd(x.usage)}</td><td class="n">${x.kind === "cash" ? "—" : usd(x.paid)}</td><td><small>${x.kind === "billed" ? `billed ${x.paidDays.map(fmtDay).join(", ")}` : x.kind === "after" ? (x.paidAfter.length ? `paid after the period (${x.paidAfter.map(fmtDay).join(", ")})` : "billed after the period (not charged yet)") : x.kind === "none" ? "no charge found" : "counted from its charges"}</small></td></tr>`,
      )}</table></details>`
    : asked
      ? html`<p class="warn" role="alert" data-rec-error="${error ?? "incomplete"}"><b>Cannot reconcile:</b> ${error ?? "enter an amount (like 1234.56) and a from and to month."}</p>`
      : "";
  return html`<div class="card" id="rec"><h2>Reconcile with another figure</h2>
<p class="sub">Enter a number from the books for ${m.service.name} (a QuickBooks year to date, a card statement) and its months. highwater walks from its usage to its cash (the charges posted in those months: timing, then billed against usage) and from there to your figure. Whatever is left is unexplained. The same rule as Unbilled accruals: each charge settles the oldest unpaid balance first. At most ${MAX_RECONCILE_MONTHS} months.</p>
${form}
${body}</div>`;
}
