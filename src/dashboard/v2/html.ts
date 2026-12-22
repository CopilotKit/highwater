import { PRODUCT } from "../../name.ts";
import { fmtDay, fmtLocal, localParts } from "../../time.ts";
import { Level, type LevelValue } from "../../types.ts";
import { FAVICON, LOGO, OG_IMAGE } from "../brand.ts";
import { html, Html, type Part } from "../html.ts";
import type { FrameInput } from "../serve.ts";
import { CLIENT_SRC } from "./client.ts";

/**
 * v2's building blocks, after the approved prototype (finops-dash/_generator/lib.rb): its money and
 * percent formats, meters, status marks, sparklines, column charts and the page frame with its styles.
 * Escaping comes from ../html.ts. Every chart column carries its tooltip as data (bar()), which the same-origin script
 * (client.ts) draws on hover and focus; every chart also has a table, and every page works without the script.
 */

// ---- formatters ----

const commas = (n: number) => Math.round(n).toLocaleString("en-US");

/** "$56,338" from $100 up, "$31.40" below (whole dollars stay "$40"). Negative amounts keep their sign. */
export function money(n: number): string {
  const a = Math.abs(n);
  const s = a < 100 && Math.round(a * 100) % 100 !== 0 ? `$${a.toFixed(2)}` : `$${commas(a)}`;
  return n < 0 ? `-${s}` : s;
}

/** "$99.9K", "$1.25M"; below $10,000 as money() ("$8,849"), as the prototype shows them. */
export function compactUsd(n: number): string {
  const a = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (a >= 1_000_000) return `${sign}$${(a / 1_000_000).toFixed(2).replace(/0$/, "")}M`;
  if (a >= 10_000) return `${sign}$${(a / 1000).toFixed(1)}K`;
  return money(n);
}

/** Change from `before` to `now`: "+41%", "-3%", "0%", "49×" from 10× up, "n/a" with nothing before. */
export function pct(now: number, before: number): string {
  if (!before) return "n/a";
  const v = ((now - before) / before) * 100;
  if (Math.abs(v) < 0.5) return "0%";
  if (Math.abs(v) < 1000) return `${v > 0 ? "+" : ""}${Math.round(v)}%`;
  return `${Math.round(now / before)}×`;
}

/** A change with its direction as a word color and a sign: up (more spend) is bad. */
export function delta(now: number, before: number, suffix: Part = ""): Html {
  const cls = !before ? "muted" : now > before ? "up" : "down";
  return html`<span class="${cls}">${pct(now, before)}</span> ${suffix}`;
}

/**
 * A change against an earlier window, as delta(); or "n/a (no data before Oct 1)" when that window starts before the
 * source's first day of data (`gap`), where a multiple would compare with missing days.
 * The suffix (what it is compared with) is left out then: before the gap that amount is missing, not zero.
 */
export function change(now: number, before: number, gap: string | null, suffix: Part = ""): Html {
  if (!gap) return delta(now, before, suffix);
  return html`<span class="muted gapn" title="The earlier window starts before this source's first day of data">n/a (no data before ${fmtDay(gap)})</span>`;
}

/** "Dec 1–12", or "Nov 30 – Dec 6" across months, for two billing days. */
export function dayRange(from: string, to: string): string {
  if (from === to) return fmtDay(from);
  if (from.slice(0, 7) === to.slice(0, 7)) return `${fmtDay(from)}–${Number(to.slice(8))}`;
  return `${fmtDay(from)} – ${fmtDay(to)}`;
}

/** "12:25 PM PST" today (in the zone), "Dec 10, 9:05 PM PST" before. */
export function fmtWhen(d: Date, now: Date, timeZone: string): string {
  if (localParts(d, timeZone).date !== localParts(now, timeZone).date) return fmtLocal(d, timeZone);
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(d);
}

// ---- marks ----

export type Mark = "ok" | "warn" | "urgent" | "crit" | "na";
export const markOf = (l: LevelValue): Mark => (["ok", "warn", "urgent", "crit"] as const)[l];
export const LEVEL_WORDS: Record<LevelValue, string> = { [Level.OK]: "OK", [Level.WARN]: "Warn", [Level.URGENT]: "Urgent", [Level.CRITICAL]: "Critical" };

/** A status with its shape (circle, square, diamond, triangle) and words: never color alone. */
export const st = (m: Mark, label: Part): Html => html`<span class="st ${m}"><i aria-hidden="true"></i>${label}</span>`;

/** A budget or limit meter; full at 100%. */
export function meter(frac: number, m?: Mark): Html {
  const cls = m ?? (frac >= 1 ? "crit" : frac >= 0.8 ? "warn" : "ok");
  const w = Math.max(Math.min(frac, 1) * 100, 2).toFixed(1);
  return html`<div class="meter ${cls === "urgent" ? "crit" : cls}"><span style="width:${w}%"></span></div>`;
}

/** A thin share bar inside a table cell. */
export const inlineBar = (frac: number, color = "#257de0"): Html =>
  html`<div class="ibar"><span style="width:${Math.max(frac * 100, 0.6).toFixed(1)}%;background:${color}"></span></div>`;

/** "Not yet": something the prototype shows that the data cannot give yet. */
export const notYet = (what: Part): Html => html`<span class="ny" title="Not yet: the data model does not have this yet">not yet</span> <small class="muted">${what}</small>`;

/**
 * A segmented control. Items with `href` are links; `on` is the current one; `soon` items are shown but
 * not offered yet (grey, "not yet" on hover). `param` names the query parameter its links set (data-param, for the script).
 */
export function seg(items: { label: Part; href?: string; on?: boolean; soon?: boolean }[], param?: string): Html {
  return html`<div class="seg"${param ? html` data-param="${param}"` : ""}>${items.map((i) =>
    i.on ? html`<span class="on" aria-current="true">${i.label}</span>` : i.href && !i.soon ? html`<a href="${i.href}">${i.label}</a>` : html`<span class="soon" title="Not yet">${i.label}</span>`,
  )}</div>`;
}

// ---- charts ----

export const COLORS = { s1: "#257de0", s2: "#f47230", s3: "#00b894", s4: "#f2a600", magenta: "#ee7fac", other: "#b5b5b5", crit: "#dc3c3d", light: "#84b9f3" };
export const SERIES_COLORS = [COLORS.s1, COLORS.s2, COLORS.s3, COLORS.s4, COLORS.magenta];
/**
 * The spend chart's service colors (model.ts serviceColors): the biggest services by all-time spend take these in
 * order; every other service takes one of SERVICE_TAIL_COLORS by its id. "Everything else" is COLORS.other.
 */
export const SERVICE_COLORS = [COLORS.s1, COLORS.s2, COLORS.s3, COLORS.s4, COLORS.magenta, "#7b5cd6", "#1aa3b8", "#9c6b3c", "#5a8f29", "#1f3f8f", "#c2185b", "#5f6b7a"];
export const SERVICE_TAIL_COLORS = ["#9cc3f0", "#f8b08c", "#80d9c4", "#f6d27a", "#c7b8ef", "#93d6e0", "#d9b99b", "#b5d39a"];

/** A stacked column's drawn height: its positive parts. */
export const stackHeight = (values: number[]) => values.reduce((a, b) => a + Math.max(b, 0), 0);

/** A column with rounded top corners (or square, for a stacked segment under another). */
function col(x: number, y: number, w: number, h: number, fill: string, round = true): Html {
  if (h <= 0) return html``;
  const r = round ? Math.min(4, w / 2, h) : 0;
  const f = (n: number) => n.toFixed(1);
  const d = `M${f(x)},${f(y + h)} V${f(y + r)} Q${f(x)},${f(y)} ${f(x + r)},${f(y)} H${f(x + w - r)} Q${f(x + w)},${f(y)} ${f(x + w)},${f(y + r)} V${f(y + h)} Z`;
  return html`<path d="${d}" fill="${fill}"/>`;
}

/** "Thu Dec 11": a day as a chart column names it. */
export const dayLabel = (day: string): string => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${day}T00:00:00Z`)).replace(",", "");

/** What one column's tooltip shows (the client script, client.ts barTips, draws it from these). */
export interface BarTip {
  /** The period: "Thu Dec 11", "Week of Dec 7–13", "November 2026". */
  label: string;
  /** The column's total. */
  total: number;
  /** Its series, in any order: shown largest first, $0 ones left out. */
  rows?: { name: string; color: string; value: number }[];
  /** Lines under the total ("list price $40", "flagged by the spike check"). */
  notes?: string[];
  /** The basis, said when it is not the default ("Cash (as charged)"). */
  basis?: string;
}

/** Cents, so a series that rounds to $0.00 counts as $0. */
const cents = (n: number) => Math.round(n * 100);

/**
 * One chart column as a focusable group: a full-height hit area over its whole slot (`x`..`x + w`, `top`..`top + h`),
 * then its marks. It carries its tooltip as data attributes; `first` is the chart's one tab stop (the arrow keys move
 * between columns). Its accessible name says what the tooltip shows.
 */
function bar(t: BarTip, slot: { x: number; w: number; top: number; h: number }, first: boolean, marks: Part): Html {
  const rows = (t.rows ?? []).filter((r) => cents(r.value) !== 0).sort((a, b) => b.value - a.value);
  const said = [`${t.label}: ${money(t.total)}`, ...rows.map((r) => `${r.name} ${money(r.value)}`), ...(t.notes ?? []), ...(t.basis ? [t.basis] : [])].join(", ");
  const f = (n: number) => n.toFixed(1);
  return html`<g class="bar" tabindex="${first ? "0" : "-1"}" role="img" aria-label="${said}" data-tip="${t.label}" data-total="${money(t.total)}" data-value="${(cents(t.total) / 100).toFixed(2)}" data-rows="${JSON.stringify(rows.map((r) => [r.name, r.color, money(r.value)]))}"${t.notes?.length ? html` data-notes="${JSON.stringify(t.notes)}"` : ""}${t.basis ? html` data-basis="${t.basis}"` : ""}><rect class="hit" x="${f(slot.x)}" y="${f(slot.top)}" width="${f(slot.w)}" height="${f(slot.h)}"/>${marks}</g>`;
}

/** Up to four even ticks from 0 to a round maximum at or above `max`. */
export function axis(max: number): number[] {
  if (max <= 0) return [0, 1];
  const target = max / 3;
  const p = 10 ** Math.floor(Math.log10(target));
  const step = ([1, 2, 2.5, 3, 4, 5, 6, 8, 10].find((m) => m * p >= target) ?? 10) * p;
  const n = Math.ceil(max / step - 1e-9);
  return Array.from({ length: n + 1 }, (_, i) => i * step);
}

/** A value label over a column at cx: centred, but anchored to the plot's edge when centring would cut it off. */
function colLabel(cx: number, y: number, x0: number, x1: number, text: string): Html {
  const room = text.length * 4.5; // half the label's width at the .lab size, near enough
  const [x, anchor] = cx + room > x1 ? [x1, "end"] : cx - room < x0 ? [x0, "start"] : [cx, "middle"];
  return html`<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" class="lab">${text}</text>`;
}

function grid(x0: number, x1: number, y0: number, plotH: number, ticks: number[]): Html {
  const top = ticks[ticks.length - 1];
  return html`${ticks.map((t) => {
    const y = (y0 + plotH - (t / top) * plotH).toFixed(1);
    const lab = top >= 10_000 ? (t === 0 ? "0" : `${Number((t / 1000).toFixed(1))}K`) : commas(t);
    return html`<line x1="${x0}" x2="${x1}" y1="${y}" y2="${y}" class="${t === 0 ? "ax" : "gl"}" stroke-width="1"/><text x="${x0 - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" class="tick">${lab}</text>`;
  })}`;
}

const isMonday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay() === 1;

/** An axis label's width per character at the .tick size, in chart units, on the safe side; and the least room between two. */
export const LABEL_CHAR_W = 6.6;
export const LABEL_GAP = 6;
const labelW = (text: string) => text.length * LABEL_CHAR_W;

/** A month's axis label: "Feb", and "Jan 2026" for a January (where the year turns). */
export const monthTick = (day: string) => `${MONTH_SHORT(day)}${day.slice(5, 7) === "01" ? ` ${day.slice(0, 4)}` : ""}`;

/**
 * Drops every label that would overlap the one kept before it (left to right), each centred on its column of `slot`
 * width, with LABEL_GAP between them. What no chart axis ever shows: two labels on top of each other.
 */
export function dropOverlaps(labels: (string | null)[], slot: number): (string | null)[] {
  let lastRight = -Infinity;
  return labels.map((l, i) => {
    if (l == null) return null;
    const c = (i + 0.5) * slot;
    if (c - labelW(l) / 2 < lastRight + LABEL_GAP) return null;
    lastRight = c + labelW(l) / 2;
    return l;
  });
}

/**
 * The x-axis labels for columns starting on `days` (each `step` days long: 1 daily, 7 weekly) over `plotW` chart units,
 * null where a column has none. Thinned by what the columns cover: 90 days or more, month names on each month's first
 * column; 30 to 90 days, weekly (Mondays, by day; every week, by week); under 30 days, every few days, as many as fit.
 * Never overlapping (dropOverlaps).
 */
export function axisLabels(days: string[], plotW: number, step = 1): (string | null)[] {
  const n = days.length;
  if (!n) return [];
  const slot = plotW / n;
  const covers = n * step;
  let want: (string | null)[];
  if (covers >= 90) want = days.map((d, i) => (i === 0 || d.slice(0, 7) !== days[i - 1].slice(0, 7) ? monthTick(d) : null));
  else if (step > 1) want = days.map((d) => fmtDay(d));
  else if (covers >= 30) want = days.map((d, i) => (isMonday(d) || (i === 0 && !isMonday(days[1] ?? "")) ? fmtDay(d) : null));
  else {
    const every = [1, 2, 3, 4, 5, 7].find((k) => k * slot >= labelW("Dec 31") + LABEL_GAP) ?? 7;
    want = days.map((d, i) => (i % every === 0 ? fmtDay(d) : null));
  }
  return dropOverlaps(want, slot);
}

/** A chart's x-axis labels: the columns' own (a monthly chart's month names) when they bring them, else axisLabels; never overlapping. */
function columnTicks(cols: { day: string; tick?: string | null }[], plotW: number, step: number): (string | null)[] {
  if (cols.some((c) => c.tick !== undefined)) return dropOverlaps(cols.map((c) => c.tick ?? null), plotW / Math.max(cols.length, 1));
  return axisLabels(cols.map((c) => c.day), plotW, step);
}

const MONTH_SHORT = (day: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short" }).format(new Date(`${day}T00:00:00Z`));

/**
 * Subtle month dividers for a chart over more than one month: a dashed line before the first column of each new month,
 * with the month's short name at the top. `days` are the columns' first days, `slot` their width from `x0`.
 */
function monthDividers(days: string[], x0: number, slot: number, y0: number, plotH: number): Html {
  return html`${days.map((d, i) => {
    if (i === 0 || d.slice(0, 7) === days[i - 1].slice(0, 7)) return "";
    const x = (x0 + i * slot).toFixed(1);
    return html`<line x1="${x}" x2="${x}" y1="${y0 - 10}" y2="${y0 + plotH}" class="md" stroke-width="1" stroke-dasharray="3 3"/><text x="${(Number(x) + 4).toFixed(1)}" y="${y0 - 2}" class="note">${MONTH_SHORT(d)}</text>`;
  })}`;
}

/** A sparkline: grey line, the last point marked in `accent`. */
export function spark(values: number[], accent: string = COLORS.s1, label = "trend"): Html {
  if (values.length < 2) return html``;
  const w = 96;
  const h = 24;
  const max = Math.max(...values, 1);
  const step = (w - 6) / (values.length - 1);
  const pts = values.map((v, i) => [3 + i * step, h - 3 - (Math.max(v, 0) / max) * (h - 6)]);
  const [lx, ly] = pts[pts.length - 1];
  return html`<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${label}"><polyline points="${pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ")}" fill="none" class="sl" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="4" fill="${accent}" class="sd" stroke-width="2"/></svg>`;
}

export interface Stack {
  /** Series names and colors, bottom first. */
  keys: { name: string; color: string }[];
  /**
   * One column per day, or per bucket from `day` on: `label` names it in the hover text (default the day), `tick` is
   * its axis label (default the day, on Mondays and the first column; null for none).
   */
  days: { day: string; values: number[]; label?: string; tick?: string | null; to?: string }[];
  /** Mark where each month starts (a chart over more than one month, by day or week). */
  dividers?: boolean;
  /** The basis, for the tooltip, when it is not the default. */
  basis?: string;
  /** The y-axis reaches at least this (one scale for several charts of the same period); default the tallest column. */
  yMax?: number;
  /** Days per column when the columns bring no labels of their own: 1 daily, 7 weekly (axisLabels). */
  step?: number;
}

/** Stacked daily columns (the overview's "Daily spend by service"). The tallest day is labeled. */
export function stackedChart(s: Stack, label: string): Html {
  const w = 1080;
  const x0 = 46;
  const plotW = w - x0 - 10;
  const plotH = 250;
  const y0 = 26;
  const totals = s.days.map((d) => stackHeight(d.values));
  const ticks = axis(Math.max(...totals, s.yMax ?? 0, 0));
  const xTicks = columnTicks(s.days, plotW, s.step ?? 1);
  const ymax = ticks[ticks.length - 1];
  const slot = plotW / Math.max(s.days.length, 1);
  // Daily columns stay slim; a few weekly or monthly ones may be wider.
  const bw = Math.min(s.days.length > 16 ? 20 : 48, slot * 0.7);
  const peak = totals.indexOf(Math.max(...totals));
  const cols = s.days.map((d, i) => {
    const x = x0 + i * slot + (slot - bw) / 2;
    let y = y0 + plotH;
    const segs = d.values.map((v, k) => ({ v, k })).filter((p) => p.v > 0);
    const marks: Html[] = segs.map((p, si) => {
      const hh = (p.v / ymax) * plotH;
      const top = si === segs.length - 1;
      const drawH = Math.max(hh - (top ? 0 : 2), 1);
      y -= hh;
      return col(x, y + (hh - drawH), bw, drawH, s.keys[p.k].color, top);
    });
    const tip: BarTip = { label: d.label ?? dayLabel(d.day), total: d.values.reduce((a, b) => a + b, 0), rows: d.values.map((v, k) => ({ name: s.keys[k].name, color: s.keys[k].color, value: v })), ...(s.basis ? { basis: s.basis } : {}) };
    const out: Html[] = [bar(tip, { x: x0 + i * slot, w: slot, top: y0 - 12, h: plotH + 12 }, i === 0, marks)];
    const cx = (x + bw / 2).toFixed(1);
    const tick = xTicks[i];
    if (tick) out.push(html`<text x="${cx}" y="${y0 + plotH + 18}" text-anchor="middle" class="tick">${tick}</text>`);
    if (i === peak && totals[i] > 0) out.push(colLabel(x + bw / 2, y - 8, x0, w - 10, compactUsd(totals[i])));
    return out;
  });
  // A bucket's month is that of its last day: the divider goes before the week that holds the 1st.
  const div = s.dividers ? monthDividers(s.days.map((d) => d.to ?? d.day), x0, slot, y0, plotH) : "";
  return html`<svg class="bars" viewBox="0 0 ${w} ${y0 + plotH + 30}" width="100%" role="group" aria-label="${label}">${grid(x0, w - 10, y0, plotH, ticks)}${div}${cols}</svg>`;
}

export interface Column {
  day: string;
  value: number;
  /** Drawn red, with a triangle on top when `marks` is on. */
  flagged: boolean;
  /** Its period in the tooltip (default the day, as "Thu Dec 11"). */
  label?: string;
  /** Lines under the total in the tooltip. */
  notes?: string[];
  /** Its axis label, instead of the day rule below (null for none). */
  tick?: string | null;
  /** A bucket's last day (its month places the month divider). */
  to?: string;
}

export interface ColumnOptions {
  label: string;
  plotH?: number;
  /** Days per column when the columns bring no labels of their own: 1 daily, 7 weekly (axisLabels). */
  step?: number;
  /** Triangles above flagged columns. */
  marks?: boolean;
  /** A shaded expected range up to this value, with its line and a note. */
  threshold?: { value: number; note: string } | null;
  /** Text labels above some columns, by day. */
  labels?: Map<string, string>;
  /** "end": labels end at their column (for long ones near others), else centered. */
  labelAnchor?: "middle" | "end";
  /** Mark where each month starts (a chart over more than one month, by day or week). */
  dividers?: boolean;
  /** The basis, for the tooltip, when it is not the default. */
  basis?: string;
}

/** Daily columns, blue in range and red when flagged (the service and contributor pages). */
export function columnChart(cols: Column[], o: ColumnOptions): Html {
  const w = 1080;
  const x0 = 52;
  const plotW = w - x0 - 10;
  const plotH = o.plotH ?? 240;
  const y0 = 30;
  const ticks = axis(Math.max(...cols.map((c) => c.value), o.threshold?.value ?? 0, 0) * 1.08);
  const ymax = ticks[ticks.length - 1];
  const slot = plotW / Math.max(cols.length, 1);
  const bw = Math.max(3, Math.min(cols.length > 16 ? 20 : 48, slot * 0.62));
  const xTicks = columnTicks(cols, plotW, o.step ?? 1);
  const out: Html[] = [];
  if (o.threshold) {
    const ty = y0 + plotH - (o.threshold.value / ymax) * plotH;
    out.push(html`<rect x="${x0}" y="${ty.toFixed(1)}" width="${plotW}" height="${((o.threshold.value / ymax) * plotH).toFixed(1)}" fill="#257de0" opacity="0.10"/>`);
  }
  out.push(grid(x0, w - 10, y0, plotH, ticks));
  if (o.dividers) out.push(monthDividers(cols.map((c) => c.to ?? c.day), x0, slot, y0, plotH));
  if (o.threshold) {
    const ty = y0 + plotH - (o.threshold.value / ymax) * plotH;
    out.push(html`<line x1="${x0}" x2="${w - 10}" y1="${ty.toFixed(1)}" y2="${ty.toFixed(1)}" stroke="#519ced" stroke-width="1"/><text x="${x0 + 8}" y="${(ty - 7).toFixed(1)}" class="note">${o.threshold.note}</text><text x="${x0 + 8}" y="${(ty + 16).toFixed(1)}" class="note">Expected range</text>`);
  }
  cols.forEach((c, i) => {
    const x = x0 + i * slot + (slot - bw) / 2;
    const hh = Math.max((Math.max(c.value, 0) / ymax) * plotH, 1);
    const y = y0 + plotH - hh;
    const cx = (x + bw / 2).toFixed(1);
    const flag = o.marks && c.flagged ? html`<path d="M${(x + bw / 2 - 4).toFixed(1)},${(y - 5).toFixed(1)} L${(x + bw / 2 + 4).toFixed(1)},${(y - 5).toFixed(1)} L${cx},${(y - 12).toFixed(1)} Z" fill="${COLORS.crit}"/>` : "";
    const tip: BarTip = { label: c.label ?? dayLabel(c.day), total: c.value, ...(c.notes?.length ? { notes: c.notes } : {}), ...(o.basis ? { basis: o.basis } : {}) };
    out.push(bar(tip, { x: x0 + i * slot, w: slot, top: y0 - 12, h: plotH + 12 }, i === 0, html`${col(x, y, bw, hh, c.flagged ? COLORS.crit : COLORS.s1)}${flag}`));
    const tick = xTicks[i];
    if (tick) out.push(html`<text x="${cx}" y="${y0 + plotH + 18}" text-anchor="middle" class="tick">${tick}</text>`);
    const lab = o.labels?.get(c.day);
    const end = o.labelAnchor === "end";
    const ly = y - (o.marks && c.flagged ? 17 : 7);
    if (lab) out.push(end ? html`<text x="${(x - 6).toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="end" class="lab">${lab}</text>` : colLabel(x + bw / 2, ly, x0, w - 10, lab));
  });
  return html`<svg class="bars" viewBox="0 0 ${w} ${y0 + plotH + 30}" width="100%" role="group" aria-label="${o.label}">${out}</svg>`;
}

/** A legend: colored squares and names. */
export const legend = (items: { name: Part; color: string; tri?: boolean }[]): Html =>
  html`<div class="legend">${items.map((i) => html`<span><i style="background:${i.color}${i.tri ? ";clip-path:polygon(50% 0,100% 100%,0 100%);border-radius:0" : ""}"></i>${i.name}</span>`)}</div>`;

/**
 * The [admin] tag on the label of an admin-only part (the Excluded row; the personal-looking charges, on the overview
 * and as /personal's own heading; the per-person Claude Code rows; on /alerts, the card and holder columns), so an admin
 * can tell it apart from what everyone sees. It is text, not color alone. The brackets are for the eye: a screen reader
 * hears "admin only" (the heading focused after "Mark as company" too). It has no title, so a row's own tooltip (the
 * Excluded row's breakdown) still shows over it. Only an admin's page draws the parts, so only an admin sees it; its
 * style is in ADMIN_CSS. A part everyone sees has none.
 */
export const adminTag: Html = html` <span class="tag adm"><span aria-hidden="true">[admin]</span><span class="sr">admin only</span></span>`;

// ---- frame ----

/** "Pacific time" for the footer, from the zone's long name ("Pacific Standard Time" -> "Pacific time"). */
function localZoneName(now: Date, timeZone: string): string {
  const long = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "long" }).formatToParts(now).find((p) => p.type === "timeZoneName")?.value ?? timeZone;
  return long.replace(/ (Standard|Daylight) Time$/, " time");
}

export type NavV2 = "overview" | "service" | "contributors" | "alerts" | "month-end";

/** v2's nav. Service and Contributors open the biggest service when none is given. */
const NAV: { id: NavV2; href: string; label: string }[] = [
  { id: "overview", href: "/", label: "Overview" },
  { id: "service", href: "/service", label: "Service drill-down" },
  { id: "contributors", href: "/contributors", label: "Contributors" },
  { id: "alerts", href: "/alerts", label: "Alerts & payment health" },
  { id: "month-end", href: "/month-end", label: "Month-end" },
];

/**
 * The whole v2 page: head, top bar, body, footer. The body is <main id="main">: the region the script swaps when the
 * month, grain or basis changes (client.ts). The live region that announces the change sits outside it, so it persists.
 */
export function pageV2(f: FrameInput<NavV2>): string {
  return `<!doctype html>${html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${f.title} · ${PRODUCT}</title><link rel="icon" type="image/svg+xml" href="${FAVICON}"><meta property="og:title" content="${PRODUCT}"><meta property="og:image" content="${OG_IMAGE}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${OG_IMAGE}"><style>${new Html(f.admin ? CSS + ADMIN_CSS : CSS)}</style><script src="${CLIENT_SRC}" defer></script></head>
<body><div class="top"><div class="in"><a class="brand" href="/">${LOGO}</a><nav class="nav">${NAV.map((n) => html`<a href="${n.href}"${n.id === f.nav ? html` class="on" aria-current="page"` : ""}>${n.label}</a>`)}</nav><span class="who">${f.local ? f.email : html`${f.email} · <a href="/auth/logout">Sign out</a>`}</span></div></div>
${f.local ? html`<div class="localmode" role="note"><div class="in"><b>Local mode: no sign-in.</b> Anyone who can reach this port on this machine sees everything, the [admin] parts included. Never expose it. HIGHWATER_LOCAL=0 turns it off and uses the configured sign-in.</div></div>` : ""}
<div class="wrap"><div id="hw-live" class="sr" role="status" aria-live="polite"></div><main id="main">${f.body}</main>
<div class="foot">Amounts are net US dollars. Dates and times are in ${localZoneName(f.now, f.timeZone)}. Hover or focus any bar for its total and breakdown; every chart has a table view. Page rendered ${fmtLocal(f.now, f.timeZone)}.</div>
</div></body></html>`.value}`;
}

/**
 * Service colors too dark to read on the dark scheme's surfaces (under 3:1, WCAG AA for graphics), and the lighter
 * shade of the same hue each takes there. Charts draw them as fill attributes, legend swatches as inline styles and
 * tooltip swatches as data-c (client.ts), so the dark block swaps them without the markup knowing the scheme.
 */
export const DARK_SHADES: Record<string, string> = { "#1f3f8f": "#5b7fdc", "#c2185b": "#e04880" };
const darkShades = Object.entries(DARK_SHADES)
  .map(([c, d]) => `  [fill="${c}"] { fill:${d}; } [data-c="${c}"], .legend i[style^="background:${c}"] { background:${d} !important; }`)
  .join("\n");

/**
 * The prototype's styles (lib.rb CSS), plus links in segments and "not yet". Every color is a token on :root; the
 * prefers-color-scheme: dark block redefines them, so the page follows the system setting with no script and no flash.
 */
const CSS = `
:root { color-scheme: light dark;
  --plane:#f9f9f9; --surface:#fff; --surface2:#fcfcfc; --group:#f6f6f8; --ink:#191919; --ink2:#666; --ink3:#b3b3b3; --off:#c9c9c9;
  --grid:#e7e7e7; --axis:#c2c2c2; --divider:#c9c9c9; --rowline:#f0f0f0; --border:rgba(11,11,11,.10); --link:#1b64be;
  --hover:#f4f4f4; --nav-on:#f0f0f0; --seg-on:#191919; --seg-on-ink:#fff; --bar-on:rgba(25,25,25,.06);
  --tip-shadow:rgba(0,0,0,.14); --menu-shadow:rgba(0,0,0,.10); --stuck-shadow:rgba(0,0,0,.35);
  --chip:#eef0f2; --chip-ink:#444; --chip-a:#e3effd; --chip-a-ink:#0f4a96; --chip-b:#f1ecfb; --chip-b-ink:#4b2fb0; --chip-c:#f3f1ec; --chip-c-ink:#5e5440; --chip-c-line:#cdbf9f;
  --meter:#cce3fd; --meter-warn:#fdecc0; --meter-crit:#f7d2d2; --on-color:#fff; --on-light:#0b0b0b;
  --s1:#257de0; --s2:#f47230; --s3:#00b894; --s4:#f2a600; --other:#b5b5b5; --good:#0aac23; --warn:#fbb315; --serious:#f18a59; --crit:#dc3c3d; --up-bad:#b3261e; --up-good:#006c10; --brand:#a37800; }
@media (prefers-color-scheme: dark) {
  :root {
  --plane:#121316; --surface:#1b1d21; --surface2:#202328; --group:#25282e; --ink:#e8e9eb; --ink2:#a4a8ae; --ink3:#5f636a; --off:#4f535a;
  --grid:#2b2f35; --axis:#4b5058; --divider:#555a62; --rowline:#25282d; --border:rgba(255,255,255,.12); --link:#6ea9f2;
  --hover:#262a30; --nav-on:#2b2f36; --seg-on:#e8e9eb; --seg-on-ink:#121316; --bar-on:rgba(255,255,255,.07);
  --tip-shadow:rgba(0,0,0,.55); --menu-shadow:rgba(0,0,0,.5); --stuck-shadow:rgba(0,0,0,.8);
  --chip:#2b2f36; --chip-ink:#c6cad0; --chip-a:#16314f; --chip-a-ink:#a3cbff; --chip-b:#2a2247; --chip-b-ink:#c8b8ff; --chip-c:#2e2a21; --chip-c-ink:#dccda8; --chip-c-line:#6b5f43;
  --meter:#1d3654; --meter-warn:#4a3c13; --meter-crit:#4d2020; --up-bad:#ff8a80; --up-good:#62d57c; --brand:#ffd23f; }
${darkShades}
}
* { box-sizing: border-box; }
body { margin:0; background:var(--plane); color:var(--ink); font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif; }
a { color:var(--link); text-decoration:none; } a:hover { text-decoration:underline; }
.top { background:var(--surface); border-bottom:1px solid var(--border); position:sticky; top:0; z-index:5; }
.top .in { max-width:1440px; margin:0 auto; padding:10px 24px; display:flex; align-items:center; gap:20px; flex-wrap:wrap; }
.brand { display:flex; align-items:center; color:var(--ink); }
.logo { display:block; height:22px; width:106px; } .lm { stroke:var(--brand); } .lw { fill:var(--ink); }
.nav { display:flex; gap:4px; flex-wrap:wrap; }
.nav a { color:var(--ink2); padding:6px 10px; border-radius:6px; }
.nav a.on { color:var(--ink); background:var(--nav-on); font-weight:600; }
.who { margin-left:auto; color:var(--ink2); font-size:12px; white-space:nowrap; }
.localmode { background:var(--meter-warn); color:var(--ink); border-bottom:1px solid var(--warn); font-size:13px; } .localmode .in { max-width:1440px; margin:0 auto; padding:8px 24px; }
.wrap { max-width:1440px; margin:0 auto; padding:22px 24px 60px; }
h1 { font-size:22px; margin:0 0 2px; letter-spacing:-.01em; } h2 { font-size:15px; margin:0 0 2px; } .sub { color:var(--ink2); font-size:13px; margin:0 0 12px; }
.crumb { color:var(--ink2); font-size:13px; margin-bottom:6px; }
.filters { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin:14px 0 16px; }
.seg { display:inline-flex; border:1px solid var(--border); border-radius:8px; background:var(--surface); overflow:hidden; }
.seg span, .seg a { padding:5px 11px; font-size:13px; color:var(--ink2); border-right:1px solid var(--border); } .seg > :last-child { border-right:0; }
.seg span.on { background:var(--seg-on); color:var(--seg-on-ink); } .seg a:hover { background:var(--hover); text-decoration:none; } .seg span.soon { color:var(--ink3); cursor:not-allowed; }
.ny { display:inline-block; font-size:11px; padding:0 6px; border-radius:4px; background:var(--chip-c); color:var(--chip-c-ink); border:1px dashed var(--chip-c-line); white-space:nowrap; }
.fresh { margin-left:auto; color:var(--ink2); font-size:12px; }
.sr { position:absolute; width:1px; height:1px; margin:-1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; border:0; }
/* The control row (month, grain, basis) stays under the top bar while the page scrolls; the script sets --toph and .stuck. */
.ctl { position:sticky; top:var(--toph,53px); z-index:4; background:var(--plane); margin:6px -24px 10px; padding:0 24px; }
.ctl .filters { margin:0; padding:8px 0; }
.ctl.stuck { background:var(--plane); box-shadow:0 1px 0 var(--border), 0 8px 14px -12px var(--stuck-shadow); }
/*
 * Month-end: the month picker stays under the top bar (one line, scrolling sideways on a narrow screen, so its height is
 * fixed at --mepickh), and the accruals table's header row stays under the picker. A sticky header needs no scrolling
 * box around it, so on a wide screen the card and its .scroll stop being ones; a narrow screen keeps the table
 * scrolling sideways inside its card, with the picker pinned but the header not.
 */
:root { --mepickh:32px; }
.mepick { position:sticky; top:var(--toph,53px); z-index:4; background:var(--plane); height:var(--mepickh); line-height:20px; margin:0 -24px 12px; padding:6px 24px; white-space:nowrap; overflow-x:auto; }
@media (min-width:1024px) {
  #accruals, #accruals .scroll { overflow:visible; }
  table.me thead th { position:sticky; top:calc(var(--toph,53px) + var(--mepickh)); z-index:3; background:var(--surface); border-bottom:0; box-shadow:inset 0 -1px 0 var(--grid); }
}
main[aria-busy="true"] > :not(.ctl) { opacity:.45; transition:opacity .15s; }
main[aria-busy="true"] .ctl::after { content:""; position:absolute; left:24px; right:24px; bottom:0; height:2px; background:linear-gradient(90deg,transparent,var(--s1),transparent); background-size:40% 100%; background-repeat:no-repeat; animation:hwload 0.9s linear infinite; }
@keyframes hwload { from { background-position:-40% 0; } to { background-position:140% 0; } }
@media (prefers-reduced-motion: reduce) { main[aria-busy="true"] .ctl::after { animation:none; background:var(--s1); opacity:.5; } }
.basis { font-size:12.5px; color:var(--ink2); margin:-6px 0 8px; } .basis b { color:var(--ink); }
.mnav { display:inline-flex; align-items:center; border:1px solid var(--border); border-radius:8px; background:var(--surface); font-size:13px; position:relative; }
.mnav .step { padding:5px 10px; color:var(--link); } .mnav .step.off { color:var(--off); } .mnav a.step:hover { background:var(--hover); text-decoration:none; }
.mnav details { border-left:1px solid var(--border); border-right:1px solid var(--border); } .mnav summary { padding:5px 12px; font-weight:600; cursor:pointer; list-style:none; } .mnav summary::after { content:" ▾"; color:var(--ink2); font-weight:400; }
.mnav .menu { position:absolute; z-index:5; top:calc(100% + 4px); left:0; min-width:100%; background:var(--surface); border:1px solid var(--border); border-radius:8px; box-shadow:0 6px 18px var(--menu-shadow); padding:4px 0; }
.mnav .menu a, .mnav .menu b { display:block; padding:5px 14px; white-space:nowrap; } .mnav .menu a:hover { background:var(--hover); text-decoration:none; } .mnav .menu b { background:var(--seg-on); color:var(--seg-on-ink); }
.card { background:var(--surface); border:1px solid var(--border); border-radius:10px; padding:16px 18px; margin-bottom:16px; }
.row { display:grid; gap:16px; } .c2 { grid-template-columns:1fr 1fr; } .c3 { grid-template-columns:repeat(3,1fr); } .c4 { grid-template-columns:repeat(4,1fr); } .c5 { grid-template-columns:1.5fr repeat(4,1fr); }
.row > .card { margin-bottom:0; min-width:0; } .row { margin-bottom:16px; }
@media (max-width:900px) { .c3,.c4,.c5 { grid-template-columns:1fr 1fr; } } @media (max-width:560px) { .c3,.c4,.c5 { grid-template-columns:1fr; } .who { margin-left:0; } }
/* Two-column sections stack once a column would be narrower than its tables need. */
@media (max-width:1360px) { .c2 { grid-template-columns:1fr; } }
/* Nothing may spill past its card: whatever is still too wide scrolls inside it. */
.card { overflow-x:auto; }
.tile .l { color:var(--ink2); font-size:12.5px; } .tile .v { font-size:26px; font-weight:650; letter-spacing:-.02em; margin:2px 0; } .tile .d { font-size:12.5px; color:var(--ink2); }
.tile.hero .v { font-size:50px; line-height:1.05; }
.up { color:var(--up-bad); font-weight:600; } .down { color:var(--up-good); font-weight:600; }
.alerts { display:flex; gap:10px; flex-wrap:wrap; align-items:stretch; margin-bottom:16px; }
.al { flex:1 1 250px; background:var(--surface); border:1px solid var(--border); border-left:4px solid var(--crit); border-radius:8px; padding:9px 12px; font-size:13px; }
.al.w { border-left-color:var(--warn); } .al.u { border-left-color:var(--serious); } .al.ok { border-left-color:var(--good); } .al b { display:block; } .al small { color:var(--ink2); }
.legend { display:flex; gap:16px; flex-wrap:wrap; font-size:12.5px; color:var(--ink2); margin:4px 0 8px; } .legend i { display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:6px; vertical-align:-1px; }
svg text { font-family:system-ui,-apple-system,"Segoe UI",sans-serif; } .tick { font-size:11px; fill:var(--ink2); font-variant-numeric:tabular-nums; } .lab { font-size:12px; fill:var(--ink); font-weight:600; } .note { font-size:11.5px; fill:var(--ink2); }
/* Chart lines (html.ts grid, monthDividers, spark): gridlines, the zero axis, month dividers, the sparkline and its end ring. */
.gl { stroke:var(--grid); } .ax { stroke:var(--axis); } .md { stroke:var(--divider); } .sl { stroke:var(--other); } .sd { stroke:var(--surface); }
/* Chart columns (bar() in html.ts, barTips in client.ts): a full-height hit area, highlighted while active, and the tag. */
.bars .bar { outline:none; cursor:default; } .bars .hit { fill:transparent; } .bars .bar.on .hit { fill:var(--bar-on); }
.bars .bar:focus-visible .hit { stroke:var(--s1); stroke-width:1.5; }
.tip { position:fixed; z-index:20; pointer-events:none; min-width:150px; max-width:280px; background:var(--surface); color:var(--ink); border:1px solid var(--border); border-radius:8px; box-shadow:0 6px 18px var(--tip-shadow); padding:8px 10px; font-size:12.5px; line-height:1.35; }
.tip .per { color:var(--ink2); } .tip .tot { font-weight:700; font-size:15px; margin:1px 0 4px; font-variant-numeric:tabular-nums; }
.tip .r { display:flex; gap:8px; align-items:baseline; } .tip .r i { width:9px; height:9px; border-radius:2px; flex:none; align-self:center; } .tip .r span { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; } .tip .r b { font-weight:500; font-variant-numeric:tabular-nums; }
.tip .nt, .tip .bs { color:var(--ink2); margin-top:3px; } .tip .bs { font-style:italic; }
.scroll { overflow-x:auto; }
table { width:100%; border-collapse:collapse; font-size:13px; } th { text-align:left; color:var(--ink2); font-weight:500; font-size:12px; padding:6px 8px; border-bottom:1px solid var(--grid); white-space:nowrap; }
td { padding:7px 8px; border-bottom:1px solid var(--rowline); vertical-align:middle; } tr:last-child td { border-bottom:0; } td.n, th.n { text-align:right; font-variant-numeric:tabular-nums; white-space:nowrap; }
td.k { font-weight:600; } td small, .muted { color:var(--ink2); } td.k small { font-weight:400; } tr.child td:first-child { padding-left:26px; } tr.child td { background:var(--surface2); }
.meter { height:8px; border-radius:99px; background:var(--meter); min-width:90px; overflow:hidden; } .meter span { display:block; height:100%; border-radius:99px; background:var(--s1); }
.meter.warn { background:var(--meter-warn); } .meter.warn span { background:var(--warn); } .meter.crit { background:var(--meter-crit); } .meter.crit span { background:var(--crit); }
.ibar { height:8px; min-width:80px; } .ibar span { display:block; height:100%; border-radius:0 4px 4px 0; }
.st { display:inline-flex; align-items:center; gap:6px; font-size:12.5px; white-space:nowrap; } .st i { width:9px; height:9px; border-radius:50%; background:var(--good); display:inline-block; }
.st.warn i { background:var(--warn); border-radius:2px; } .st.urgent i { background:var(--serious); border-radius:2px; transform:rotate(45deg); } .st.crit i { background:var(--crit); border-radius:0; clip-path:polygon(50% 0,100% 100%,0 100%); width:10px; height:10px; } .st.na i { background:var(--axis); }
.tag { display:inline-block; font-size:11.5px; padding:1px 7px; border-radius:4px; background:var(--chip); color:var(--chip-ink); white-space:nowrap; } .tag.a { background:var(--chip-a); color:var(--chip-a-ink); } .tag.b { background:var(--chip-b); color:var(--chip-b-ink); } .tag.c { background:var(--chip-c); color:var(--chip-c-ink); }
details.tv { margin-top:8px; font-size:12.5px; } details.tv summary { cursor:pointer; color:var(--ink2); } details.tv table { margin-top:6px; font-size:12px; } details.tv td, details.tv th { padding:3px 8px; }
.segbar { display:flex; gap:2px; height:28px; margin:8px 0 6px; } .segbar div { border-radius:4px; color:var(--on-color); font-size:12px; font-weight:600; padding:5px 7px; white-space:nowrap; overflow:hidden; } .segbar div.dk { color:var(--on-light); }
.foot { color:var(--ink2); font-size:12px; margin-top:22px; border-top:1px solid var(--grid); padding-top:12px; }
.slack { border:1px solid var(--border); border-radius:8px; padding:12px 14px; background:var(--surface); display:flex; gap:10px; font-size:13.5px; } .slack .av { width:36px; height:36px; border-radius:6px; background:var(--seg-on); color:var(--seg-on-ink); display:flex; align-items:center; justify-content:center; font-weight:700; flex:none; }
.slack .hd b { margin-right:6px; } .slack .hd .app { font-size:10px; background:var(--chip); color:var(--chip-ink); padding:1px 4px; border-radius:3px; margin-right:6px; } .slack .hd small { color:var(--ink2); } .slack .bd { border-left:4px solid var(--crit); padding-left:10px; margin-top:6px; } .slack .bd.w { border-left-color:var(--warn); } .slack .bd.u { border-left-color:var(--serious); }
.nw td:first-child { white-space:nowrap; }
/*
 * A fit table's name column is about 40% of its card (a container, so cqw is the card's width): only a name longer
 * than that is cut with an ellipsis (the full name on hover). When the other columns need more than the rest, the
 * table scrolls inside its card instead of squeezing the names.
 */
.card:has(table.fit) { container-type:inline-size; }
.fit .nm { display:block; width:40cqw; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
/* "n/a (no data before Oct 22)" wraps in a number column, so it never widens a table past its card. */
td.n .gapn { white-space:normal; display:inline-block; max-width:11em; }
.empty { color:var(--ink2); padding:14px 2px; }
.sorts { display:flex; flex-wrap:wrap; gap:4px 12px; align-items:baseline; font-size:12px; color:var(--ink2); margin:0 0 8px; } .sorts span { margin-right:2px; } .sorts b { color:var(--ink); font-weight:600; border-bottom:2px solid var(--ink); }
a.more { display:inline-block; margin-top:8px; font-size:12.5px; font-weight:600; }
`;

/** The admin-only parts' styles (the personal-looking charges' holder rows, the Excluded row, the [admin] tag): in the frame for an admin only. */
const ADMIN_CSS = `.pgrp td { background:var(--group); padding-top:8px; } .excl summary { cursor:pointer; font-weight:600; } .excl table { margin:6px 0 4px; font-size:13px; } .exrow td { vertical-align:top; padding-top:10px; }
.dl { margin:4px 0 8px; font-size:13px; } .note { color:var(--ink2); display:inline-block; max-width:60ch; white-space:normal; }
table.me tr.tot td, table.bridge tr.tot td { border-top:1px solid var(--axis); }
form.rec { display:flex; flex-wrap:wrap; gap:10px 16px; align-items:flex-end; margin:8px 0 12px; font-size:13px; } form.rec label { display:flex; flex-direction:column; gap:3px; color:var(--ink2); }
form.rec input { font:inherit; color:inherit; background:var(--surface); border:1px solid var(--border); border-radius:6px; padding:5px 8px; min-width:9em; } form.rec button { font:inherit; padding:6px 14px; border-radius:6px; border:1px solid var(--border); background:var(--seg-on); color:var(--seg-on-ink); cursor:pointer; }
p.ok { color:var(--good); } p.warn { color:var(--serious); }
.tag.adm {font-size:10.5px; font-weight:500; padding:0 5px; margin-left:2px; color:var(--ink2); background:transparent; border:1px solid var(--axis); vertical-align:1px; letter-spacing:.02em; }
/* The [X] that marks a personal-looking charge as company (client.ts markCompany), and its inline error. Its column
   stays at the right edge while a narrow screen scrolls the table, so it is always in reach. */
.pcxc { position:sticky; right:0; width:1%; background:var(--surface); } td.pcxc { padding:4px 4px 4px 8px; text-align:right; white-space:nowrap; } .pgrp td.pcxc { background:var(--group); }
.pcx { appearance:none; width:26px; height:26px; border:1px solid var(--border); border-radius:6px; background:var(--surface); color:var(--ink2); font:inherit; font-size:16px; line-height:1; cursor:pointer; padding:0; }
.pcx:hover { background:var(--hover); color:var(--ink); border-color:var(--axis); } .pcx:focus-visible { outline:2px solid var(--link); outline-offset:1px; }
.pcx[aria-busy="true"] { opacity:.5; cursor:progress; }
.pcx-err { display:block; min-width:12em; max-width:18em; margin:3px 0 0 auto; color:var(--up-bad); font-size:12px; white-space:normal; text-align:right; }
`;
