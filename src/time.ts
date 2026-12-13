/** Time helpers. Every clock time shown to people is in the configured time zone, with its abbreviation. */

export interface LocalParts {
  date: string; // YYYY-MM-DD in the zone
  hour: number;
  minute: number;
  weekday: string; // Mon, Tue, ...
}

export function localParts(now: Date, timeZone: string): LocalParts {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), weekday: p.weekday };
}

/** "Dec 12, 1:25 PM PST" in the zone. */
export function fmtLocal(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })
    .format(d)
    .replace(/,(?= \d+:)/, ",");
}

/** "HH:MM" -> minutes after midnight. */
export function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

/** true once the local clock has reached `hhmm` today. */
export function reachedLocal(now: Date, timeZone: string, hhmm: string): boolean {
  const p = localParts(now, timeZone);
  return p.hour * 60 + p.minute >= minutesOf(hhmm);
}

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** YYYY-MM-DD of a UTC date. */
export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export function addDays(day: string, n: number): string {
  return isoDay(new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS));
}

/** Whole days from a to b (b - a). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

/** [from, to] (inclusive days) cut into spans of at most `maxDays` days, for APIs that cap one request's range. */
export function daySpans(from: string, to: string, maxDays: number): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  for (let d = from; d <= to; d = addDays(d, maxDays)) {
    const end = addDays(d, maxDays - 1);
    out.push({ from: d, to: end < to ? end : to });
  }
  return out;
}

export function daysInMonth(day: string): number {
  const [y, m] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** The 1st of `day`'s month (YYYY-MM-01). */
export const monthStart = (day: string) => `${day.slice(0, 7)}-01`;

/** The 1st of the month `n` months after `day`'s (n < 0: before). */
export function addMonths(day: string, n: number): string {
  const [y, m] = day.split("-").map(Number);
  return isoDay(new Date(Date.UTC(y, m - 1 + n, 1)));
}

/** The last day of `day`'s month. */
export function monthEnd(day: string): string {
  const [y, m] = day.split("-").map(Number);
  return isoDay(new Date(Date.UTC(y, m, 0)));
}

/** The 1st of every month that [from, to] touches, oldest first. */
export function monthStarts(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = monthStart(from); m <= to; m = addMonths(m, 1)) out.push(m);
  return out;
}

/** [from, to] cut at month ends: one span per calendar month, the first and last clipped to the range. */
export function monthSpans(from: string, to: string): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  for (let d = from; d <= to; ) {
    const end = monthEnd(d) < to ? monthEnd(d) : to;
    out.push({ from: d, to: end });
    d = addDays(end, 1);
  }
  return out;
}

/**
 * A window for a vendor that serves recent days one by one and older ones by the month: the days from `dailyFrom` (at
 * the earliest `from`) through `to`, and before them the calendar months of the window (clipped to it and to the day
 * before the first of those days).
 */
export function tieredSpans(from: string, to: string, dailyFrom: string): { months: { from: string; to: string }[]; days: string[] } {
  const first = dailyFrom > from ? dailyFrom : from;
  const beforeDaily = addDays(first, -1);
  const months = monthSpans(from, beforeDaily < to ? beforeDaily : to);
  const days: string[] = [];
  for (let d = first; d <= to; d = addDays(d, 1)) days.push(d);
  return { months, days };
}

/** "Nov 8" for a YYYY-MM-DD day. */
export function fmtDay(day: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${day}T00:00:00Z`));
}
