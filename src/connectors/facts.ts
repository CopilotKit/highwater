import { AmountCounter } from "./money.ts";
import { emptyOutput, type CollectOutput, type ContributorRef, type DeriveContext, type FactBasis, type FactInput, type FactKind } from "./types.ts";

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

/** A fact worth storing: its net is not zero (to a billionth: float sums). */
export const nonZeroNet = (f: FactInput) => Math.abs(f.net) > 1e-9;

/** A fact worth storing when a credit can zero its net: its net or its list is not zero. */
export const nonZeroNetOrList = (f: FactInput) => Math.abs(f.net) > 1e-9 || Math.abs(f.list) > 1e-9;

/**
 * The derive loop every connector shares: rows by vendor day (a row with no readable day is counted, one outside the
 * window skipped), amounts read through one counter (each missing or non-numeric amount is counted), and facts either
 * summed by key (`add`) or kept one per row (`push`). `result` gives the facts and every row that could not be read.
 */
export class FactRows {
  /** Reads amounts; each one missing or not a number is counted as unreadable. */
  readonly money = new AmountCounter();
  private readonly merged = new FactMerger();
  private readonly kept: FactInput[] = [];
  private undated = 0;
  private readonly window: { from: string; to: string } | null;

  /** `window`: the days facts are made for. Null: every day (the caller clips). */
  constructor(window: { from: string; to: string } | null) {
    this.window = window;
  }

  /** `fn` for each row with a readable day inside the window; a row with no readable day is counted. */
  each<T>(rows: Iterable<T>, dayOf: (row: T) => string | null | undefined, fn: (row: T, day: string) => void): void {
    for (const row of rows) {
      const day = dayOf(row);
      if (!isDay(day)) {
        this.undated++;
        continue;
      }
      if (this.window && (day < this.window.from || day > this.window.to)) continue;
      fn(row, day);
    }
  }

  /** Counts rows that could not be read for a reason of the connector's own. */
  unreadable(n = 1): void {
    this.undated += n;
  }

  /** A fact summed with the others of the same key (FactMerger). */
  add(key: string, f: FactInput): void {
    this.merged.add(key, f);
  }

  /** A fact kept as it is (one per vendor row). */
  push(f: FactInput): void {
    this.kept.push(f);
  }

  /** The facts `keep` keeps (default: all), and the rows that could not be read (no day, or an unreadable amount). */
  result(keep: (f: FactInput) => boolean = () => true): { facts: FactInput[]; unreadable: number } {
    return { facts: [...this.merged.facts(), ...this.kept].filter(keep), unreadable: this.undated + this.money.invalid };
  }
}

/**
 * A derive's output from its facts, and its one `<x>_derived` log line: the window, the fact count, the connector's own
 * counts (`extra`), the net total (rounded to cents) and the unreadable rows.
 */
export function derived(ctx: DeriveContext<unknown>, event: string, r: { facts: FactInput[]; unreadable: number }, extra: Record<string, unknown> = {}): CollectOutput {
  const out = emptyOutput();
  out.facts = r.facts;
  out.unreadable = r.unreadable;
  const total = r.facts.reduce((t, f) => t + f.net, 0);
  ctx.log({ event, from: ctx.window.from, to: ctx.window.to, facts: r.facts.length, ...extra, net: Math.round(total * 100) / 100, unreadable: r.unreadable });
  return out;
}

/** How many distinct ids the facts have at one level of their path (projects, products, zones...). */
export const distinct = (facts: FactInput[], level: number) => new Set(facts.map((f) => f.path[level]?.id)).size;
