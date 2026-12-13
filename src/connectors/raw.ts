import { emptyOutput, type CardInput, type CollectContext, type CollectOutput, type Connector, type DeriveContext, type FactInput, type FetchOutput, type HeldChargeInput, type PaymentEventInput, type RawRecord } from "./types.ts";

/**
 * Raw records: the shapes every connector stores its vendor reads in (see RawRecord), and the way back.
 *   entity  one record per vendor object with an id (a transaction, a card, an API key);
 *   bucket  one record per day and dimension (a cost bucket), holding every vendor row with that key: vendors can
 *           return two rows with the same key (matrix legs, split lines), and both must survive.
 */

/** One record per item, keyed by its id. `dayOf` null: metadata, kept whatever days a read covers. */
export function entityRecords<T>(kind: string, items: T[], idOf: (t: T) => string, dayOf: (t: T) => string | null = () => null): RawRecord[] {
  return items.map((t) => ({ kind, key: idOf(t), day: dayOf(t), payload: t }));
}

/** Vendor rows grouped by `keyOf` (which should start with the day) into one record each: payload `{ rows }`. */
export function bucketRecords<T>(kind: string, rows: T[], dayOf: (t: T) => string | null, keyOf: (t: T) => string): RawRecord[] {
  const by = new Map<string, RawRecord & { payload: { rows: T[] } }>();
  for (const r of rows) {
    const key = keyOf(r);
    const rec = by.get(key);
    if (rec) rec.payload.rows.push(r);
    else by.set(key, { kind, key, day: dayOf(r), payload: { rows: [r] } });
  }
  return [...by.values()];
}

/** The payloads of one kind, in key order (so a rebuild never depends on read order). */
export function payloads<T>(records: RawRecord[], kind: string): T[] {
  return records
    .filter((r) => r.kind === kind)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((r) => r.payload as T);
}

/** Every vendor row of a bucket kind, in key order. */
export function bucketRows<T>(records: RawRecord[], kind: string): T[] {
  return payloads<{ rows?: T[] }>(records, kind).flatMap((p) => p.rows ?? []);
}

/** A connector's collect as fetch then derive, with no store between: the same output collect always had. */
export function viaRaw<O>(fetch: (ctx: CollectContext<O>) => Promise<FetchOutput>, derive: (records: RawRecord[], ctx: DeriveContext<O>) => CollectOutput) {
  return async (ctx: CollectContext<O>): Promise<CollectOutput> => {
    const f = await fetch(ctx);
    const out = derive(f.records, ctx);
    out.unreadable += f.unreadable;
    return out;
  };
}

/**
 * A connector with only `collect` (no fetch/derive split yet): its output is stored as records, so it still gets the
 * raw store's windows and rederive (the core's exclusions), but its own rules run at read time.
 */
export const LEGACY = { fact: "out.fact", held: "out.held", payment: "out.payment", card: "out.card" } as const;

const factKey = (f: FactInput) => `${f.date}|${f.service}|${f.kind}|${f.path.map((p) => p.id).join(">")}`;

export function legacyFetch(connector: Connector): (ctx: CollectContext<unknown>) => Promise<FetchOutput> {
  return async (ctx) => {
    if (!connector.collect) throw new Error(`connector ${connector.describe.type} has no collect`);
    const out = await connector.collect(ctx);
    const records = [
      ...bucketRecords(LEGACY.fact, out.facts, (f) => f.date, factKey),
      ...entityRecords(LEGACY.held, out.held, (h) => h.externalId, (h) => h.date),
      ...entityRecords(LEGACY.payment, out.paymentEvents, (p) => p.externalId, (p) => p.seenAt.toISOString().slice(0, 10)),
      ...entityRecords(LEGACY.card, out.cards, (c) => c.externalId),
    ];
    return { records, complete: [LEGACY.fact, LEGACY.held, LEGACY.payment], unreadable: out.unreadable };
  };
}

export function legacyDerive(records: RawRecord[]): CollectOutput {
  const out = emptyOutput();
  out.facts = bucketRows<FactInput>(records, LEGACY.fact);
  out.held = payloads<HeldChargeInput>(records, LEGACY.held);
  out.paymentEvents = payloads<PaymentEventInput & { seenAt: string | Date }>(records, LEGACY.payment).map((p) => ({ ...p, seenAt: new Date(p.seenAt) }));
  out.cards = payloads<CardInput>(records, LEGACY.card);
  return out;
}

/** fetch and derive of any connector that collects: its own split, else the legacy wrapper. Null: it does not collect. */
export function rawPair(connector: Connector): { fetch: (ctx: CollectContext<unknown>) => Promise<FetchOutput>; derive: (records: RawRecord[], ctx: DeriveContext<unknown>) => CollectOutput; native: boolean } | null {
  if (connector.fetch && connector.derive) return { fetch: connector.fetch.bind(connector), derive: connector.derive.bind(connector), native: true };
  if (connector.collect) return { fetch: legacyFetch(connector), derive: legacyDerive, native: false };
  return null;
}

/** Items grouped by a key, in order. (No array copies per item: a 13-month read groups hundreds of thousands of rows.) */
export function groupBy<T, K>(items: Iterable<T>, keyOf: (t: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const t of items) {
    const k = keyOf(t);
    const list = out.get(k);
    if (list) list.push(t);
    else out.set(k, [t]);
  }
  return out;
}

/** `target.push(...items)` without spreading arguments, which throws RangeError past ~100k items. */
export function append<T>(target: T[], items: readonly T[]): T[] {
  for (const t of items) target.push(t);
  return target;
}
