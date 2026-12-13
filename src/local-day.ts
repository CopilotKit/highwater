import { fmtDay, localParts } from "./time.ts";

/**
 * Showing vendor days on the local calendar. Vendors bill by UTC day (GitHub's day runs 4:00 PM to 4:00 PM
 * Pacific), and the engine stores and checks those days as they are. People read dates in the org time zone,
 * so whatever is shown attributes each UTC bucket to one local date, always by this rule:
 *
 *   a UTC day is shown on the local date of its midpoint (12:00 UTC), and never after the local today.
 *
 * The clamp puts the newest, still-open bucket on "today so far" for the hours when its midpoint is already
 * tomorrow locally (after 4:00 PM in Pacific time, the bucket that started then belongs to today until local
 * midnight). Totals never change, only the day a bucket is shown on.
 */
export function localDayOf(utcDay: string, timeZone: string, localToday: string): string {
  const d = localParts(new Date(`${utcDay}T12:00:00Z`), timeZone).date;
  return d > localToday ? localToday : d;
}

/** localDayOf for many days of one render, remembered per day (a page maps thousands of facts). */
export function localDays(timeZone: string, localToday: string): (utcDay: string) => string {
  const memo = new Map<string, string>();
  return (utcDay) => {
    let d = memo.get(utcDay);
    if (d == null) memo.set(utcDay, (d = localDayOf(utcDay, timeZone, localToday)));
    return d;
  };
}

/** The local calendar date of an instant in the org time zone ("today" on every page). */
export const localToday = (now: Date, timeZone: string): string => localParts(now, timeZone).date;

/** "Dec 12": how text (Slack, Notion, reports) names a vendor's UTC day, on the local calendar (localDayOf). */
export function localDayLabels(timeZone: string, localToday: string): (utcDay: string) => string {
  const day = localDays(timeZone, localToday);
  return (utcDay) => fmtDay(day(utcDay));
}
