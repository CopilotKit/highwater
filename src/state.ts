import type { Db } from "./db.ts";
import { DAY_MS } from "./time.ts";
import type { AlertState, DisabledSince, StateStore, UsageSnapshot } from "./types.ts";

export const SNAPSHOT_TTL_DAYS = 35;
/** A first-seen-disabled time outlives this only if the key stays disabled that long; it then restarts at the next sighting. */
export const DISABLED_SINCE_TTL_DAYS = 365;
const DAY_S = DAY_MS / 1000;

/** Key layout in the key-value store (pk, sk). */
export const keys = {
  alert: (watchId: string) => ({ pk: `alert#${watchId}`, sk: "state" }),
  failures: (source: string) => ({ pk: `fail#${source}`, sk: "state" }),
  snapshot: (watchId: string, hourIso: string) => ({ pk: watchId, sk: hourIso }),
  marker: (name: string) => ({ pk: "marker", sk: name }),
  disabledSince: (watchId: string) => ({ pk: `disabled#${watchId}`, sk: "since" }),
};

/** In-memory store for tests and dry runs. */
export class MemoryState implements StateStore {
  readonly items = new Map<string, unknown>();
  private k(x: { pk: string; sk: string }) {
    return `${x.pk}|${x.sk}`;
  }
  async getAlert(id: string) {
    return (this.items.get(this.k(keys.alert(id))) as AlertState | undefined) ?? null;
  }
  async putAlert(id: string, s: AlertState) {
    this.items.set(this.k(keys.alert(id)), s);
  }
  async getFailures(p: string) {
    return (this.items.get(this.k(keys.failures(p))) as number | undefined) ?? 0;
  }
  async putFailures(p: string, n: number) {
    this.items.set(this.k(keys.failures(p)), n);
  }
  async getSnapshot(id: string, h: string) {
    return (this.items.get(this.k(keys.snapshot(id, h))) as UsageSnapshot | undefined) ?? null;
  }
  async putSnapshot(id: string, h: string, s: UsageSnapshot) {
    this.items.set(this.k(keys.snapshot(id, h)), s);
  }
  async getDisabledSince(id: string) {
    return (this.items.get(this.k(keys.disabledSince(id))) as DisabledSince | null | undefined) ?? null;
  }
  async putDisabledSince(id: string, s: DisabledSince | null) {
    this.items.set(this.k(keys.disabledSince(id)), s);
  }
  async getMarker(name: string) {
    return this.items.has(this.k(keys.marker(name)));
  }
  async putMarker(name: string) {
    this.items.set(this.k(keys.marker(name)), true);
  }
}

/** Minimal key-value shape: the Postgres kv table in production, a map in tests. */
export interface KvLike {
  get(pk: string, sk: string): Promise<string | null>;
  put(pk: string, sk: string, data: string, expiresAt: number | null): Promise<void>;
}

/** The Postgres kv table as a KvLike. Expired rows read as missing. */
export function pgKv(db: Pick<Db, "query">): KvLike {
  return {
    async get(pk, sk) {
      const r = await db.query<{ data: string }>("select data from kv where pk = $1 and sk = $2 and (expires_at is null or expires_at > extract(epoch from now()))", [pk, sk]);
      return r.rows[0]?.data ?? null;
    },
    async put(pk, sk, data, expiresAt) {
      await db.query("insert into kv (pk, sk, data, expires_at) values ($1, $2, $3, $4) on conflict (pk, sk) do update set data = excluded.data, expires_at = excluded.expires_at", [pk, sk, data, expiresAt]);
    },
  };
}

/** State in a key-value store. Each item: pk, sk, data (JSON), expires_at (epoch seconds, optional). */
export class KvState implements StateStore {
  private readonly db: KvLike;
  private readonly now: () => Date;
  constructor(db: KvLike, now: () => Date) {
    this.db = db;
    this.now = now;
  }
  private ttl(days: number) {
    return Math.floor(this.now().getTime() / 1000) + days * DAY_S;
  }
  private async read<T>(x: { pk: string; sk: string }): Promise<T | null> {
    const raw = await this.db.get(x.pk, x.sk);
    if (raw == null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch (e) {
      throw new Error(`kv ${x.pk}/${x.sk}: stored data is not valid JSON`, { cause: e });
    }
  }
  getAlert(id: string) {
    return this.read<AlertState>(keys.alert(id));
  }
  putAlert(id: string, s: AlertState) {
    const k = keys.alert(id);
    return this.db.put(k.pk, k.sk, JSON.stringify(s), this.ttl(90));
  }
  async getFailures(p: string) {
    return (await this.read<number>(keys.failures(p))) ?? 0;
  }
  putFailures(p: string, n: number) {
    const k = keys.failures(p);
    return this.db.put(k.pk, k.sk, JSON.stringify(n), null);
  }
  getSnapshot(id: string, h: string) {
    return this.read<UsageSnapshot>(keys.snapshot(id, h));
  }
  putSnapshot(id: string, h: string, s: UsageSnapshot) {
    const k = keys.snapshot(id, h);
    return this.db.put(k.pk, k.sk, JSON.stringify(s), this.ttl(SNAPSHOT_TTL_DAYS));
  }
  getDisabledSince(id: string) {
    return this.read<DisabledSince>(keys.disabledSince(id));
  }
  /** null clears it: the key was turned back on, so a later disable starts a new time. */
  putDisabledSince(id: string, s: DisabledSince | null) {
    const k = keys.disabledSince(id);
    return this.db.put(k.pk, k.sk, JSON.stringify(s), this.ttl(DISABLED_SINCE_TTL_DAYS));
  }
  async getMarker(name: string) {
    return (await this.read<boolean>(keys.marker(name))) === true;
  }
  putMarker(name: string) {
    const k = keys.marker(name);
    return this.db.put(k.pk, k.sk, "true", this.ttl(14));
  }
}

/**
 * Reads from the real store, keeps writes in memory. Used by dry runs: they prove the table
 * can be read, and they cannot change dedupe state.
 */
export class ReadOnlyKV implements KvLike {
  private readonly inner: KvLike;
  readonly writes = new Map<string, string>();
  reads = 0;
  constructor(inner: KvLike) {
    this.inner = inner;
  }
  async get(pk: string, sk: string): Promise<string | null> {
    const local = this.writes.get(`${pk}|${sk}`);
    if (local !== undefined) return local;
    this.reads++;
    return this.inner.get(pk, sk);
  }
  async put(pk: string, sk: string, data: string): Promise<void> {
    this.writes.set(`${pk}|${sk}`, data);
  }
}
