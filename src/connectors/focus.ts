import { fact, pathKey, type FactRows } from "./facts.ts";
import type { ContributorRef, FactKind } from "./types.ts";

/**
 * FOCUS billing rows (the FinOps Open Cost and Usage Specification, focus.finops.org), which several vendors export
 * (Vercel, Cloudflare): the day a row is charged on and the row as a fact, in one place. Each adapter keeps only what
 * is its own: the contributor path and, when it has them, the charge categories.
 */
export interface FocusRow {
  ChargePeriodStart?: string | null;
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

/**
 * FOCUS rows -> facts in `b`, one per kind, day and line item (rows with the same key, e.g. regions, are summed). Net is
 * BilledCost (a row whose BilledCost is missing or not a number is counted unreadable and skipped); the consumed
 * quantity, its unit and the billing currency (default USD) come along.
 */
export function focusFacts<R extends FocusRow>(b: FactRows, rows: R[], o: FocusFacts<R>): void {
  b.each(rows, focusDay, (r, day) => {
    const net = b.money.read(r.BilledCost);
    if (net == null) return;
    const list = o.effectiveCost ? (b.money.read(r.EffectiveCost ?? r.BilledCost) ?? net) : net;
    const qty = r.ConsumedQuantity == null ? null : Number(r.ConsumedQuantity);
    const path = o.path(r);
    const kind = o.kind?.(r) ?? "usage";
    b.add(`${kind}|${pathKey(day, path)}`, fact({ service: o.service, date: day, kind, path, net, list, discount: list - net, currency: r.BillingCurrency || "USD", quantity: qty != null && Number.isFinite(qty) ? qty : null, unit: r.ConsumedUnit ?? null }));
  });
}
