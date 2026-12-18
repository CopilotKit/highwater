import { createHash } from "node:crypto";
import type pg from "pg";
import type { PushState, RawRecord } from "./connectors/types.ts";
import { inTransaction, type Db, type DbLog } from "./db.ts";
import { addDays } from "./time.ts";

/**
 * The raw store: every vendor record a connector read (raw_record), and the days each read covered (raw_fetch).
 * Persistence only: which days to read is spend/windows.ts, turning records into facts is each connector's derive.
 */

const noLog: DbLog = () => {};
const BATCH = 500;

/** JSON with object keys sorted at every level: the same payload always hashes the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

export const contentHash = (payload: unknown) => createHash("sha256").update(canonicalJson(payload)).digest("hex");

/** A day range, inclusive. */
export interface DayRange {
  from: string;
  to: string;
}

/** One completed vendor read, as written to the raw store. */
export interface RawRead {
  records: RawRecord[];
  /** Dated kinds read completely for `covered`: stored records of these kinds there that the read lacks are removed. */
  complete: string[];
  /** null: the read covered no day completely (its first span had a gap): records are stored, no coverage recorded. */
  covered: DayRange | null;
  /** Why it was read: initial, incremental, backfill, refetch. */
  mode: string;
  /** Markers to remove and to add in the same transaction (the retry of a gap stays with the coverage that passed it). */
  marks?: { drop: string[]; put: string[] };
}

export interface RawWriteResult {
  inserted: number;
  changed: number;
  unchanged: number;
  /** Stored records of a complete kind, in the covered days, that the vendor no longer returns. */
  removed: number;
}

/**
 * Write one read in one transaction: upsert every record (fetched_at always moves; changed_at only when the content
 * hash changes), remove what the read covered completely but no longer has, and record the covered days.
 */
export async function writeRaw(db: Db, connector: string, read: RawRead, log: DbLog = noLog): Promise<RawWriteResult> {
  const res: RawWriteResult = { inserted: 0, changed: 0, unchanged: 0, removed: 0 };
  // The same key twice in one read: the last one wins (a vendor page repeated across a page boundary).
  const unique = new Map(read.records.map((r) => [`${r.kind}\u0000${r.key}`, r]));
  const rows = [...unique.values()];
  const t0 = Date.now();
  try {
    await inTransaction(db, log, `raw ${connector}`, async (c) => {
      const up = await upsertRecords(c, connector, rows);
      res.inserted = up.inserted;
      res.changed = up.changed;
      res.unchanged = up.unchanged;
      for (const name of read.marks?.drop ?? []) await c.query("delete from marker where name = $1", [name]);
      for (const name of read.marks?.put ?? []) await c.query("insert into marker (name) values ($1) on conflict do nothing", [name]);
      const covered = read.covered;
      if (!covered) return;
      for (const kind of read.complete) {
        const keys = rows.filter((x) => x.kind === kind).map((x) => x.key);
        const d = await c.query("delete from raw_record where connector = $1 and kind = $2 and day between $3 and $4 and key <> all($5::text[])", [connector, kind, covered.from, covered.to, keys]);
        res.removed += d.rowCount ?? 0;
      }
      await c.query("insert into raw_fetch (connector, from_day, to_day, kinds, records, mode) values ($1, $2, $3, $4, $5, $6)", [connector, covered.from, covered.to, read.complete, rows.length, read.mode]);
    });
  } catch (e) {
    log({ event: "raw_written", connector, rows: rows.length, outcome: "rollback", ms: Date.now() - t0, error: e instanceof Error ? e.message : "error" });
    throw e;
  }
  log({ event: "raw_written", connector, mode: read.mode, covered: read.covered, rows: rows.length, ...res, outcome: "commit", ms: Date.now() - t0 });
  return res;
}

/** The keys of a connector's stored records of one kind. */
export async function rawKeys(db: Db, connector: string, kind: string): Promise<string[]> {
  return (await db.query<{ key: string }>("select key from raw_record where connector = $1 and kind = $2", [connector, kind])).rows.map((r) => r.key);
}

/** One stored record of a connector, by kind and key; null when there is none. */
export async function rawRecord(db: Db, connector: string, kind: string, key: string): Promise<RawRecord | null> {
  const r = await db.query<{ kind: string; key: string; day: string | null; payload: unknown }>("select kind, key, day, payload from raw_record where connector = $1 and kind = $2 and key = $3", [connector, kind, key]);
  const x = r.rows[0];
  return x ? { kind: x.kind, key: x.key, day: x.day, payload: x.payload } : null;
}

/** A connector's stored records: metadata (no day) and every record dated in [from, to]. */
export async function loadRaw(db: Db, connector: string, range: DayRange): Promise<RawRecord[]> {
  const r = await db.query<{ kind: string; key: string; day: string | null; payload: unknown }>(
    "select kind, key, day, payload from raw_record where connector = $1 and (day is null or day between $2 and $3) order by kind, key",
    [connector, range.from, range.to],
  );
  return r.rows.map((x) => ({ kind: x.kind, key: x.key, day: x.day, payload: x.payload }));
}

/** Sorted, non-overlapping day ranges; ranges that touch (one ends the day before the next starts) are joined. */
export function mergeRanges(ranges: DayRange[]): DayRange[] {
  const out: DayRange[] = [];
  for (const r of [...ranges].sort((a, b) => a.from.localeCompare(b.from))) {
    const last = out.at(-1);
    if (last && r.from <= addDays(last.to, 1)) {
      if (r.to > last.to) last.to = r.to;
    } else out.push({ ...r });
  }
  return out;
}

/** The days a connector's reads have covered, merged. Empty: nothing read into the raw store yet. */
export async function loadCoverage(db: Db, connector: string): Promise<DayRange[]> {
  const r = await db.query<{ from_day: string; to_day: string }>("select from_day, to_day from raw_fetch where connector = $1", [connector]);
  return mergeRanges(r.rows.map((x) => ({ from: x.from_day, to: x.to_day })));
}


type Client = Pick<pg.PoolClient, "query">;

/** Upsert records inside the caller's transaction (fetched_at always moves; changed_at only when the content hash changes). */
async function upsertRecords(c: Client, connector: string, rows: RawRecord[]): Promise<{ inserted: number; changed: number; unchanged: number }> {
  const res = { inserted: 0, changed: 0, unchanged: 0 };
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    const r = await c.query<{ inserted: boolean; changed: boolean }>(
      `insert into raw_record (connector, kind, key, day, payload, hash)
       select $1, k, key, d, p::jsonb, h from unnest($2::text[], $3::text[], $4::date[], $5::text[], $6::text[]) as t(k, key, d, p, h)
       on conflict (connector, kind, key) do update set day = excluded.day, payload = excluded.payload, hash = excluded.hash, fetched_at = now(),
         changed_at = case when raw_record.hash = excluded.hash then raw_record.changed_at else now() end
       returning (xmax = 0) as inserted, (changed_at = now()) as changed`,
      [connector, chunk.map((x) => x.kind), chunk.map((x) => x.key), chunk.map((x) => x.day), chunk.map((x) => JSON.stringify(x.payload)), chunk.map((x) => contentHash(x.payload))],
    );
    for (const x of r.rows) {
      if (x.inserted) res.inserted++;
      else if (x.changed) res.changed++;
      else res.unchanged++;
    }
  }
  return res;
}

/** Is this record (a push, by its key) already stored? Inside the caller's transaction. */
export async function rawExists(c: Client, connector: string, kind: string, key: string): Promise<boolean> {
  const r = await c.query("select 1 from raw_record where connector = $1 and kind = $2 and key = $3", [connector, kind, key]);
  return (r.rowCount ?? 0) > 0;
}

/** Store one pushed record inside the caller's transaction (receive.ts). A push covers no read range: no raw_fetch row. */
export async function writePushed(c: Client, connector: string, record: RawRecord): Promise<void> {
  await upsertRecords(c, connector, [record]);
}

/**
 * The days a push source's records span, as one range (a push source has no reads, so no raw_fetch coverage): what
 * rederive rebuilds. Empty: nothing pushed yet.
 */
export async function pushedRange(db: Db, connector: string): Promise<DayRange[]> {
  const r = await db.query<{ from_day: string | null; to_day: string | null }>("select to_char(min(day), 'YYYY-MM-DD') as from_day, to_char(max(day), 'YYYY-MM-DD') as to_day from raw_record where connector = $1", [connector]);
  const x = r.rows[0];
  return x?.from_day && x.to_day ? [{ from: x.from_day, to: x.to_day }] : [];
}

/** A receiver's state between pushes (push_state), inside the caller's transaction. */
export function pushState(c: Client, connector: string): PushState {
  return {
    async load(keys) {
      if (!keys.length) return new Map();
      const r = await c.query<{ key: string; value: unknown }>("select key, value from push_state where connector = $1 and key = any($2::text[])", [connector, keys]);
      return new Map(r.rows.map((x) => [x.key, x.value]));
    },
    async save(entries) {
      if (!entries.size) return;
      const rows = [...entries.entries()];
      await c.query(
        `insert into push_state (connector, key, value) select $1, k, v::jsonb from unnest($2::text[], $3::text[]) as t(k, v)
         on conflict (connector, key) do update set value = excluded.value, updated_at = now()`,
        [connector, rows.map(([k]) => k), rows.map(([, v]) => JSON.stringify(v))],
      );
    },
  };
}
