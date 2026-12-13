import type { ContributorRef, FactBasis, FactInput, FactKind } from "./types.ts";

/**
 * Building facts (derive): the one day check, a fact with the usual defaults, and the accumulator that sums rows with the
 * same key. Pure: no vendor call, so `rederive` proves any change here against the raw store.
 */

/** A vendor day, YYYY-MM-DD. */
export const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** true when `s` is a vendor day (YYYY-MM-DD). */
export const isDay = (s: string | null | undefined): s is string => s != null && DAY.test(s);

/** Rows whose day (`dayOf`) is readable, and how many were not (counted, so the read is not complete). */
export function datedRows<T>(rows: readonly T[], dayOf: (r: T) => string | null | undefined): { dated: T[]; unreadable: number } {
  const dated = rows.filter((r) => isDay(dayOf(r)));
  return { dated, unreadable: rows.length - dated.length };
}

export interface FactSpec {
  service: string;
  date: string;
  path: ContributorRef[];
  /** What was billed after discounts. */
  net: number;
  /** Before discounts. Default: `net`. */
  list?: number;
  /** Default 0. */
  discount?: number;
  /** Default "usage". */
  kind?: FactKind;
  /** Default "usage". */
  basis?: FactBasis;
  /** Default "USD". */
  currency?: string;
  quantity?: number | null;
  unit?: string | null;
}

/** One fact: usage, on the usage basis, in USD, list = net and no discount unless the spec says otherwise. */
export function fact(s: FactSpec): FactInput {
  return {
    service: s.service,
    date: s.date,
    kind: s.kind ?? "usage",
    basis: s.basis ?? "usage",
    path: s.path,
    list: s.list ?? s.net,
    discount: s.discount ?? 0,
    net: s.net,
    currency: s.currency ?? "USD",
    quantity: s.quantity ?? null,
    unit: s.unit ?? null,
  };
}

/**
 * Facts summed by key: the first fact with a key is kept (its path, unit and currency), and each later one adds its
 * list, discount, net and quantity (a null quantity adds nothing). For vendors that send two rows with one key (matrix
 * legs, split lines, a model's line items).
 */
export class FactMerger {
  private readonly by = new Map<string, FactInput>();

  add(key: string, f: FactInput): void {
    const had = this.by.get(key);
    if (!had) {
      this.by.set(key, f);
      return;
    }
    had.list += f.list;
    had.discount += f.discount;
    had.net += f.net;
    if (f.quantity != null) had.quantity = (had.quantity ?? 0) + f.quantity;
  }

  get size(): number {
    return this.by.size;
  }

  facts(): FactInput[] {
    return [...this.by.values()];
  }
}

/** A fact's key in a merger: its day and path ids. */
export const pathKey = (date: string, path: ContributorRef[]) => `${date}|${path.map((p) => p.id).join(">")}`;
