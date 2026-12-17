import { dayShares, split } from "./allocate.ts";
import { fact, isDay, pathKey, type FactRows } from "./facts.ts";
import { parseAmount } from "./money.ts";
import type { ContributorRef, FactKind } from "./types.ts";

/**
 * FOCUS billing rows (the FinOps Open Cost and Usage Specification, focus.finops.org), which several vendors export
 * (Vercel, Cloudflare): the day a row is charged on and the row as a fact, in one place. Each adapter keeps only what
 * is its own: the contributor path and, when it has them, the charge categories.
 */
export interface FocusRow {
  ChargePeriodStart?: string | null;
  /** The charge period's end (exclusive). A period longer than a day (a recurring charge) is spread over its days. */
  ChargePeriodEnd?: string | null;
  /** What the invoice charges: the fact's net. */
  BilledCost?: number | string | null;
  /** Before commitment credits and discounts: the fact's list, for vendors that send it (FocusFacts.effectiveCost). */
  EffectiveCost?: number | string | null;
  ConsumedQuantity?: number | string | null;
  ConsumedUnit?: string | null;
  BillingCurrency?: string | null;
}

/** The day a row is charged on: its charge period's start date ("" when it has none, so it is counted). */
export const focusDay = (r: FocusRow) => r.ChargePeriodStart?.slice(0, 10) ?? "";

export interface FocusFacts<R extends FocusRow> {
  service: string;
  /** The row's line item: the adapter's own. */
  path(r: R): ContributorRef[];
  /** The row's fact kind. Default usage. */
  kind?(r: R): FactKind;
  /** List = EffectiveCost (else BilledCost), discount = list - net. Default: list = net. */
  effectiveCost?: boolean;
}

const DAY_MS = 86_400_000;

/**
 * The days of a charge period longer than a day, and each one's share of it. Its days are named as a one-day row's
 * are, by the date of their start (a Vercel day starts at Pacific midnight, 07:00 or 08:00 UTC, and is named by that UTC
 * date), so the period is moved back by its start's time of day; an end that a change of daylight saving time puts within
 * two hours of a day's start is put on it.
 */
function periodDays(start: string, end: string): { day: string; share: number }[] {
  const a = Date.parse(start);
  const off = ((a % DAY_MS) + DAY_MS) % DAY_MS;
  let b = Date.parse(end) - off;
  const rest = ((b % DAY_MS) + DAY_MS) % DAY_MS;
  if (rest <= 2 * 3_600_000) b -= rest;
  else if (rest >= DAY_MS - 2 * 3_600_000) b += DAY_MS - rest;
  return dayShares(new Date(a - off).toISOString(), new Date(b).toISOString());
}

/**
 * FOCUS rows -> facts in `b`, one per kind, day and line item (rows with the same key, e.g. regions, are summed). Net is
 * BilledCost (a row whose BilledCost is missing or not a number is counted unreadable and skipped); the consumed
 * quantity, its unit and the billing currency (default USD) come along. A row whose charge period is longer than a day
 * (a recurring charge: seats, a plan) is spread over the days of its period by time (allocate: whole cents that add
 * up to it), never booked whole on its first day.
 */
export function focusFacts<R extends FocusRow>(b: FactRows, rows: R[], o: FocusFacts<R>): void {
  /** A row on its day (`whole`: read through the counter, as it is), or one day's part of a longer charge period. */
  type Part = { r: R; day: string; whole: boolean; net: number; list: number; share: number };
  const parts: Part[] = [];
  for (const r of rows) {
    const day = focusDay(r);
    const net = parseAmount(r.BilledCost);
    const list = o.effectiveCost ? (parseAmount(r.EffectiveCost ?? r.BilledCost) ?? net) : net;
    const end = r.ChargePeriodEnd && r.ChargePeriodStart ? Date.parse(r.ChargePeriodEnd) - Date.parse(r.ChargePeriodStart) : NaN;
    if (!isDay(day) || net == null || list == null || !(end > 86_400_000)) {
      parts.push({ r, day, whole: true, net: 0, list: 0, share: 1 });
      continue;
    }
    const days = periodDays(r.ChargePeriodStart!, r.ChargePeriodEnd!);
    const nets = split(net, days.map((d) => ({ key: d, weight: d.share })));
    const lists = split(list, days.map((d) => ({ key: d, weight: d.share })));
    days.forEach((d, i) => parts.push({ r, day: d.day, whole: false, net: nets[i].amount, list: lists[i].amount, share: d.share }));
  }
  b.each(parts, (p) => p.day, (p, day) => {
    const { r } = p;
    // A row on its day: its amounts read through the counter (a missing or non-numeric BilledCost is counted, skipped).
    const net = p.whole ? b.money.read(r.BilledCost) : p.net;
    if (net == null) return;
    const list = p.whole ? (o.effectiveCost ? (b.money.read(r.EffectiveCost ?? r.BilledCost) ?? net) : net) : p.list;
    const qty = r.ConsumedQuantity == null ? null : Number(r.ConsumedQuantity);
    const path = o.path(r);
    const kind = o.kind?.(r) ?? "usage";
    b.add(`${kind}|${pathKey(day, path)}`, fact({ service: o.service, date: day, kind, path, net, list, discount: list - net, currency: r.BillingCurrency || "USD", quantity: qty != null && Number.isFinite(qty) ? qty * p.share : null, unit: r.ConsumedUnit ?? null }));
  });
}
