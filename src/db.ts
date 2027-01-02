import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { SpendConfig } from "./config/index.ts";
import type { ReviewedCharge } from "./connectors/spend-source/classify.ts";
import type { AccountPaymentInput, CardChargeInput, CardInput, ContributorRef, FactInput, HeldChargeInput, PaymentEventInput, ReportedUsageInput } from "./connectors/types.ts";
import { BUDGET_GAP } from "./connectors/read-loop.ts";
import { addDays } from "./time.ts";
import { UNCATEGORIZED } from "./taxonomy.ts";

// numeric -> JS number (amounts here fit easily), date -> "YYYY-MM-DD" string (no time zone shifts).
pg.types.setTypeParser(1700, (v) => Number(v));
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(20, (v) => Number(v));

export type Db = pg.Pool;

/** Where db.ts writes its log lines: one JSON-able object per event, like every other module. */
export type DbLog = (m: Record<string, unknown>) => void;

const noLog: DbLog = () => {};

/**
 * A pool of up to 4 connections. An idle pooled connection that drops (a database restart, a proxy idle
 * kill) is logged as `db_pool_error`: with no listener pg raises it as an uncaught error and the process dies.
 * `statementTimeoutMs` sets statement_timeout on every connection of the pool (the MCP read pool: 5000); `max`
 * changes the pool size. Without options the pool is exactly as before.
 */
export function connect(url: string, log: DbLog = noLog, opts: { statementTimeoutMs?: number; max?: number } = {}): Db {
  const timeout = opts.statementTimeoutMs != null ? { options: `-c statement_timeout=${Math.floor(opts.statementTimeoutMs)}` } : {};
  const pool = new pg.Pool({ connectionString: url, max: opts.max ?? 4, ...timeout });
  pool.on("error", (e) => log({ event: "db_pool_error", name: e.name, code: "code" in e ? e.code : undefined }));
  return pool;
}

/** Advisory lock key for migrations ("hiwa" in ASCII). Any fixed value works; every process uses the same one. */
const MIGRATION_LOCK = 0x68697761;

/** A migration that failed. Keeps the pg error (code, position) as `cause` and copies its code. */
export class MigrationError extends Error {
  readonly file: string;
  readonly code: string | undefined;
  readonly position: string | undefined;
  constructor(file: string, cause: unknown) {
    super(`migration ${file} failed: ${cause instanceof Error ? cause.message : "error"}`, { cause });
    this.name = "MigrationError";
    this.file = file;
    this.code = cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
    this.position = cause instanceof Error && "position" in cause && typeof cause.position === "string" ? cause.position : undefined;
  }
}

/**
 * Roll back after a failure without hiding it. If the rollback fails too (the connection is gone),
 * log that and return the error, so the caller releases the client as broken.
 */
async function rollback(c: pg.PoolClient, log: DbLog, what: string): Promise<Error | undefined> {
  try {
    await c.query("rollback");
    return undefined;
  } catch (e) {
    const err = e instanceof Error ? e : new Error("rollback failed");
    log({ event: "rollback_failed", what, name: err.name, error: err.message });
    return err;
  }
}

/**
 * Run `fn` in one transaction on one client. A connection error while the client is held is logged
 * (pg would otherwise raise it as an uncaught "error" event). The original error always wins.
 */
export async function inTransaction<T>(db: Db, log: DbLog, what: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  const onError = (e: Error) => log({ event: "db_connection_error", what, name: e.name, error: e.message });
  c.on("error", onError);
  let broken: Error | undefined;
  try {
    await c.query("begin");
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (e) {
    broken = await rollback(c, log, what);
    throw e;
  } finally {
    c.off("error", onError);
    c.release(broken);
  }
}

/**
 * The migrations directory: $HIGHWATER_MIGRATIONS, else migrations/ beside the bundle in dist/, or one
 * level up when running from src/ or scripts/. `moduleUrl` is the caller's import.meta.url.
 */
export function migrationsDir(env: Record<string, string | undefined>, moduleUrl: string): string {
  if (env.HIGHWATER_MIGRATIONS) return resolve(env.HIGHWATER_MIGRATIONS);
  const here = dirname(fileURLToPath(moduleUrl));
  return /[\/](src|scripts)$/.test(here) ? join(here, "..", "migrations") : join(here, "migrations");
}

/** The migration files in `dir` (NNN_name.sql), in the order they apply. */
export async function migrationFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
}

/**
 * Migrations in `dir` not yet applied. Reads only (a read-only login can run it). A database with no
 * schema_migrations table yet has every migration pending.
 */
export async function pendingMigrations(db: Pick<Db, "query">, dir: string): Promise<{ shipped: string[]; pending: string[] }> {
  const shipped = await migrationFiles(dir);
  try {
    const done = new Set((await db.query<{ version: string }>("select version from schema_migrations")).rows.map((r) => r.version));
    return { shipped, pending: shipped.filter((f) => !done.has(f)) };
  } catch (e) {
    // 42P01: the table does not exist yet (fresh database). Anything else is a real failure.
    if (e instanceof Error && "code" in e && e.code === "42P01") return { shipped, pending: shipped };
    throw e;
  }
}

/**
 * Apply migrations/NNN_*.sql in order, once each. Every step holds a transaction-level advisory lock,
 * so a collect and a runway that start together apply each file once and the other one waits.
 */
export async function migrate(db: Db, dir: string, log: DbLog = noLog): Promise<string[]> {
  const t0 = Date.now();
  await inTransaction(db, log, "migrate", async (c) => {
    await c.query("select pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
    await c.query("create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())");
  });
  const files = await migrationFiles(dir);
  const applied: string[] = [];
  for (const f of files) {
    const sql = await readFile(join(dir, f), "utf8");
    try {
      const ran = await inTransaction(db, log, `migrate ${f}`, async (c) => {
        await c.query("select pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
        if ((await c.query("select 1 from schema_migrations where version = $1", [f])).rows.length) return false;
        await c.query(sql);
        await c.query("insert into schema_migrations (version) values ($1)", [f]);
        return true;
      });
      if (ran) applied.push(f);
    } catch (e) {
      throw new MigrationError(f, e);
    }
  }
  log({ event: "migrated", applied, ms: Date.now() - t0 });
  return applied;
}

/**
 * Categories and declared services from config, written every run so the config stays the source of truth.
 * A service that is no longer in the config stays (its facts point at it) but is marked undeclared.
 */
export async function syncRegistry(db: Db, c: SpendConfig, log: DbLog = noLog): Promise<void> {
  for (const k of c.categories) {
    await db.query(
      `insert into category (id, name, grp, builtin) values ($1, $2, $3, $4)
       on conflict (id) do update set name = excluded.name, grp = excluded.grp, builtin = excluded.builtin`,
      [k.id, k.name, k.group, k.builtin],
    );
  }
  for (const s of c.services) {
    await db.query(
      `insert into service (id, name, vendor, category_id, cost_type, primary_connector, owner, tags, declared, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, true, now())
       on conflict (id) do update set name = excluded.name, vendor = excluded.vendor, category_id = excluded.category_id,
         cost_type = excluded.cost_type, primary_connector = excluded.primary_connector, owner = excluded.owner,
         tags = excluded.tags, declared = true, updated_at = now()`,
      [s.id, s.name ?? s.id, s.vendor, s.category, s.cost_type, s.primary_connector, s.owner, JSON.stringify(s.tags)],
    );
  }
  const undeclared = await db.query("update service set declared = false, updated_at = now() where declared and id <> all($1::text[])", [c.services.map((s) => s.id)]);
  log({ event: "registry_synced", categories: c.categories.length, services: c.services.length, undeclared: undeclared.rowCount ?? 0 });
}

/** A service that facts mention but the config does not declare: created as uncategorized, inside the facts transaction. */
async function ensureService(c: pg.PoolClient, id: string, connector: string, costType: string, known: Set<string>): Promise<void> {
  if (known.has(id)) return;
  await c.query(
    `insert into service (id, name, category_id, cost_type, primary_connector) values ($1, $1, $2, $3, $4) on conflict (id) do nothing`,
    [id, UNCATEGORIZED, costType, connector],
  );
  known.add(id);
}

const pathKey = (p: ContributorRef[]) => p.map((x) => x.id).join(" > ");

/** Contributor ids for each node of a non-empty path, creating missing ones, inside the facts transaction. Returns the leaf id. */
async function ensurePath(c: pg.PoolClient, service: string, path: ContributorRef[], day: string, cache: Map<string, number>): Promise<number> {
  let parent: number | null = null;
  for (let i = 0; i < path.length; i++) {
    const sub = path.slice(0, i + 1);
    const key = `${service}|${pathKey(sub)}`;
    let id: number | undefined = cache.get(key);
    if (id == null) {
      const node = path[i];
      const r: pg.QueryResult<{ id: number }> = await c.query<{ id: number }>(
        `insert into contributor (service_id, parent_id, kind, vendor_id, name, path_key, first_seen, last_seen)
         values ($1, $2, $3, $4, $5, $6, $7, $7)
         on conflict (service_id, path_key) do update set name = excluded.name,
           first_seen = least(contributor.first_seen, excluded.first_seen), last_seen = greatest(contributor.last_seen, excluded.last_seen)
         returning id`,
        [service, parent, node.kind, node.id, node.name, pathKey(sub), day],
      );
      id = r.rows[0].id;
      cache.set(key, id);
    }
    parent = id;
  }
  if (parent == null) throw new Error("ensurePath needs a non-empty path");
  return parent;
}

export interface UpsertResult {
  inserted: number;
  updated: number;
  unchanged: number;
  revised: number;
  /** Stored facts in the read window that the vendor no longer reports, set to 0 (with a revision). */
  removed: number;
  /** Facts refused before writing (for example an empty contributor path). Each is logged as `fact_rejected`. */
  rejected: number;
  newestDay: string | null;
}

/** The days a connector read, inclusive. Every stored fact of the connector in this range is replaced by the read. */
export interface ReadWindow {
  from: string;
  to: string;
  /** Days inside it whose stored facts stay (the derive could not book them yet). */
  except?: { from: string; to: string }[];
}

export interface FactWriteOptions {
  /**
   * The window the facts are a complete read of. Stored facts of this connector inside it that the read
   * does not contain are set to 0 and get a revision row. Leave it out only when the facts are not a
   * complete read (then nothing is removed).
   */
  window?: ReadWindow;
  log?: DbLog;
}

const close = (a: number, b: number) => Math.abs(a - b) < 0.000001;

/**
 * Write facts for one connector in one transaction. Facts match on (contributor, day, kind, connector) and
 * are overwritten; a changed amount keeps its old value in spend_fact_revision. Days older than the settling
 * window are stored with provisional = false, but a later read still overwrites them (with a revision): a
 * vendor can correct a settled day, and the newest read is the truth.
 */
export async function upsertFacts(db: Db, connector: string, costType: string, facts: FactInput[], settleDays: number, today: string, opts: FactWriteOptions = {}): Promise<UpsertResult> {
  const log = opts.log ?? noLog;
  const res: UpsertResult = { inserted: 0, updated: 0, unchanged: 0, revised: 0, removed: 0, rejected: 0, newestDay: null };
  const finalBefore = addDays(today, -settleDays);

  // Refuse facts that cannot be stored, then merge duplicates (same contributor, day, kind).
  const merged = new Map<string, FactInput>();
  for (const f of facts) {
    if (!f.path.length) {
      res.rejected++;
      log({ event: "fact_rejected", connector, service: f.service, day: f.date, kind: f.kind, reason: "empty contributor path" });
      continue;
    }
    const k = `${f.service}|${pathKey(f.path)}|${f.date}|${f.kind}`;
    const m = merged.get(k);
    if (m) {
      m.list += f.list;
      m.discount += f.discount;
      m.net += f.net;
      if (f.quantity != null) m.quantity = (m.quantity ?? 0) + f.quantity;
    } else merged.set(k, { ...f, path: [...f.path] });
  }
  if (!merged.size && !opts.window) return res;

  const t0 = Date.now();
  try {
    await inTransaction(db, log, `facts ${connector}`, async (client) => {
      const known = new Set((await client.query<{ id: string }>("select id from service")).rows.map((r) => r.id));
      const cache = new Map<string, number>();
      const written = new Set<number>();
      for (const f of merged.values()) {
        await ensureService(client, f.service, connector, costType, known);
        const leaf = await ensurePath(client, f.service, f.path, f.date, cache);
        const prev = await client.query<{ id: number; list_amount: number; net_amount: number }>(
          "select id, list_amount, net_amount from spend_fact where contributor_id = $1 and day = $2 and kind = $3 and connector = $4",
          [leaf, f.date, f.kind, connector],
        );
        const provisional = f.date >= finalBefore;
        const vals = [f.list, f.discount, f.net, f.currency, f.quantity, f.unit, provisional];
        if (prev.rows.length === 0) {
          const ins = await client.query<{ id: number }>(
            `insert into spend_fact (contributor_id, service_id, connector, day, kind, basis, list_amount, discount, net_amount, currency, quantity, unit, provisional)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
            [leaf, f.service, connector, f.date, f.kind, f.basis, ...vals],
          );
          written.add(ins.rows[0].id);
          res.inserted++;
        } else {
          const p = prev.rows[0];
          written.add(p.id);
          if (!close(p.list_amount, f.list) || !close(p.net_amount, f.net)) {
            await client.query("insert into spend_fact_revision (fact_id, old_list, old_net, new_list, new_net) values ($1, $2, $3, $4, $5)", [p.id, p.list_amount, p.net_amount, f.list, f.net]);
            res.revised++;
            res.updated++;
          } else res.unchanged++;
          await client.query(
            `update spend_fact set list_amount = $2, discount = $3, net_amount = $4, currency = $5, quantity = $6, unit = $7, provisional = $8, collected_at = now() where id = $1`,
            [p.id, ...vals],
          );
        }
        if (!res.newestDay || f.date > res.newestDay) res.newestDay = f.date;
      }
      // A read with refused facts is not complete: removing what it lacks could erase real spend.
      if (opts.window && res.rejected) log({ event: "window_zeroing_skipped", connector, window: opts.window, reason: "facts rejected", rejected: res.rejected });
      else if (opts.window) res.removed = await zeroMissing(client, connector, opts.window, written, finalBefore);
    });
  } catch (e) {
    log({ event: "facts_written", connector, rows: merged.size, outcome: "rollback", ms: Date.now() - t0, error: e instanceof Error ? e.message : "error", code: e instanceof Error && "code" in e ? e.code : undefined });
    throw e;
  }
  log({ event: "facts_written", connector, rows: merged.size, ...res, window: opts.window ?? null, outcome: "commit", ms: Date.now() - t0 });
  return res;
}

/** Set to 0 every non-zero fact of the connector in the window that this read did not write. Returns how many. */
async function zeroMissing(c: pg.PoolClient, connector: string, w: ReadWindow, written: Set<number>, finalBefore: string): Promise<number> {
  const stale = (
    await c.query<{ id: number; day: string; list_amount: number; net_amount: number }>(
      "select id, day, list_amount, net_amount from spend_fact where connector = $1 and day between $2 and $3 and (list_amount <> 0 or net_amount <> 0 or discount <> 0)",
      [connector, w.from, w.to],
    )
  ).rows.filter((r) => !written.has(r.id) && !w.except?.some((x) => r.day >= x.from && r.day <= x.to));
  for (const r of stale) {
    await c.query("insert into spend_fact_revision (fact_id, old_list, old_net, new_list, new_net) values ($1, $2, $3, 0, 0)", [r.id, r.list_amount, r.net_amount]);
    await c.query(
      "update spend_fact set list_amount = 0, discount = 0, net_amount = 0, quantity = case when quantity is null then null else 0 end, provisional = $2, collected_at = now() where id = $1",
      [r.id, r.day >= finalBefore],
    );
  }
  return stale.length;
}

/**
 * Write held charges (excluded or unclassified: no service's spend) for one connector in one transaction,
 * matched on the vendor's charge id. With a window (a complete read), held charges of the connector in it
 * that the read no longer has are deleted: a charge mapped to a service since then is a fact now.
 */
export async function upsertHeldCharges(db: Db, connector: string, held: HeldChargeInput[], opts: FactWriteOptions = {}): Promise<{ written: number; removed: number }> {
  const log = opts.log ?? noLog;
  if (!held.length && !opts.window) return { written: 0, removed: 0 };
  const t0 = Date.now();
  let removed = 0;
  try {
    await inTransaction(db, log, `held ${connector}`, async (c) => {
      for (const h of held) {
        await c.query(
          `insert into held_charge (connector, external_id, day, merchant, mcc, card, amount, currency, disposition, reason, detail, card_last4, cardholder)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           on conflict (connector, external_id) do update set day = excluded.day, merchant = excluded.merchant, mcc = excluded.mcc,
             card = excluded.card, amount = excluded.amount, currency = excluded.currency, disposition = excluded.disposition,
             reason = excluded.reason, detail = excluded.detail, card_last4 = excluded.card_last4, cardholder = excluded.cardholder, collected_at = now()`,
          [connector, h.externalId, h.date, h.merchant, h.mcc, h.card, h.amount, h.currency, h.disposition, h.reason, h.detail ?? null, h.cardLast4 ?? null, h.cardholder ?? null],
        );
      }
      if (opts.window) {
        const r = await c.query("delete from held_charge where connector = $1 and day between $2 and $3 and external_id <> all($4::text[])", [connector, opts.window.from, opts.window.to, held.map((h) => h.externalId)]);
        removed = r.rowCount ?? 0;
      }
    });
  } catch (e) {
    log({ event: "held_written", connector, rows: held.length, outcome: "rollback", ms: Date.now() - t0, error: e instanceof Error ? e.message : "error" });
    throw e;
  }
  log({ event: "held_written", connector, rows: held.length, removed, window: opts.window ?? null, outcome: "commit", ms: Date.now() - t0 });
  return { written: held.length, removed };
}

/** Reviews of single charges given in the dashboard (charge_review), as every derive applies them (classify.ts mergeReviews). */
export async function loadChargeReviews(db: Db): Promise<ReviewedCharge[]> {
  const r = await db.query<{ id: string; verdict: ReviewedCharge["verdict"]; category: string | null; note: string }>("select id, verdict, category, note from charge_review order by id");
  return r.rows.map((x) => ({ id: x.id, verdict: x.verdict, category: x.category, note: x.note }));
}

/** A held charge as a review sees it: enough to classify it again. */
export interface HeldForReview {
  connector: string;
  externalId: string;
  merchant: string;
  mcc: string | null;
  card: string | null;
  amount: number;
}

/** What a held charge is after a review (classify.ts: a reviewed charge is always excluded). */
export interface HeldClassification {
  disposition: "excluded" | "unclassified";
  reason: string | null;
  detail: string | null;
}

/**
 * Store one review (charge_review, by the vendor's transaction id) and classify the held charges with that id again
 * (`classify`), in one transaction, so the dashboard shows the answer at once instead of after the next derive.
 * Null when no held charge has the id: then nothing is stored. Otherwise what each held charge with the id is now.
 * Runs as the web's review login: select, insert and update on charge_review; select and update (disposition,
 * reason, detail) on held_charge (docs/deploy.md).
 */
export async function storeChargeReview(db: Db, log: DbLog, review: ReviewedCharge & { reviewedBy: string }, classify: (h: HeldForReview) => HeldClassification): Promise<HeldClassification[] | null> {
  return inTransaction(db, log, `review ${review.id}`, async (c) => {
    const held = await c.query<{ connector: string; merchant: string; mcc: string | null; card: string | null; amount: number }>("select connector, merchant, mcc, card, amount from held_charge where external_id = $1 order by connector", [review.id]);
    if (!held.rows.length) return null;
    await c.query(
      `insert into charge_review (id, verdict, category, note, reviewed_by) values ($1, $2, $3, $4, $5)
       on conflict (id) do update set verdict = excluded.verdict, category = excluded.category, note = excluded.note, reviewed_by = excluded.reviewed_by, reviewed_at = now()`,
      [review.id, review.verdict, review.category, review.note, review.reviewedBy],
    );
    const out: HeldClassification[] = [];
    for (const h of held.rows) {
      const cls = classify({ connector: h.connector, externalId: review.id, merchant: h.merchant, mcc: h.mcc, card: h.card, amount: Number(h.amount) });
      await c.query("update held_charge set disposition = $3, reason = $4, detail = $5 where connector = $1 and external_id = $2", [h.connector, review.id, cls.disposition, cls.reason, cls.detail]);
      out.push(cls);
    }
    return out;
  });
}

/**
 * One connector's card charges to services (CardChargeInput), by external id. With `opts.window`, rows in the window the
 * derive no longer produced (a charge now mapped elsewhere, or excluded) are removed, as for held charges.
 */
export async function upsertCardCharges(db: Db, connector: string, charges: CardChargeInput[], opts: FactWriteOptions = {}): Promise<{ written: number; removed: number }> {
  const log = opts.log ?? noLog;
  if (!charges.length && !opts.window) return { written: 0, removed: 0 };
  const t0 = Date.now();
  let removed = 0;
  try {
    await inTransaction(db, log, `card charges ${connector}`, async (c) => {
      for (const x of charges) {
        await c.query(
          `insert into card_charge (connector, external_id, service_id, day, amount, card, card_last4, cardholder, item, card_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           on conflict (connector, external_id) do update set service_id = excluded.service_id, day = excluded.day, amount = excluded.amount,
             card = excluded.card, card_last4 = excluded.card_last4, cardholder = excluded.cardholder, item = excluded.item, card_id = excluded.card_id, collected_at = now()`,
          [connector, x.externalId, x.service, x.date, x.amount, x.card, x.cardLast4, x.cardholder, x.item ?? null, x.cardId ?? null],
        );
      }
      if (opts.window) {
        const r = await c.query("delete from card_charge where connector = $1 and day between $2 and $3 and external_id <> all($4::text[])", [connector, opts.window.from, opts.window.to, charges.map((x) => x.externalId)]);
        removed = r.rowCount ?? 0;
      }
    });
  } catch (e) {
    log({ event: "card_charges_written", connector, rows: charges.length, outcome: "rollback", ms: Date.now() - t0, error: e instanceof Error ? e.message : "error" });
    throw e;
  }
  log({ event: "card_charges_written", connector, rows: charges.length, removed, window: opts.window ?? null, outcome: "commit", ms: Date.now() - t0 });
  return { written: charges.length, removed };
}

/** Payments a vendor account shows (AccountPaymentInput), by external id. Never removed: a later read only adds or revises. */
export async function upsertAccountPayments(db: Db, connector: string, payments: AccountPaymentInput[], log: DbLog = noLog): Promise<number> {
  if (!payments.length) return 0;
  const t0 = Date.now();
  try {
    await inTransaction(db, log, `account payments ${connector}`, async (c) => {
      for (const p of payments) {
        await c.query(
          `insert into account_payment (connector, external_id, service_id, day, amount, cumulative) values ($1, $2, $3, $4, $5, $6)
           on conflict (connector, external_id) do update set service_id = excluded.service_id, day = excluded.day, amount = excluded.amount,
             cumulative = excluded.cumulative, collected_at = now()`,
          [connector, p.externalId, p.service, p.date, p.amount, p.cumulative],
        );
      }
    });
  } catch (e) {
    log({ event: "account_payments_written", connector, rows: payments.length, outcome: "rollback", ms: Date.now() - t0, error: e instanceof Error ? e.message : "error" });
    throw e;
  }
  log({ event: "account_payments_written", connector, rows: payments.length, outcome: "commit", ms: Date.now() - t0 });
  return payments.length;
}

export interface CardChargeRow {
  connector: string;
  externalId: string;
  service: string;
  day: string;
  amount: number;
  card: string | null;
  cardLast4: string | null;
  cardholder: string | null;
}

/** Every stored card charge to these services, oldest first. */
export async function loadCardCharges(db: Db, services: string[]): Promise<CardChargeRow[]> {
  const r = await db.query<{ connector: string; external_id: string; service_id: string; day: string; amount: number; card: string | null; card_last4: string | null; cardholder: string | null }>(
    "select connector, external_id, service_id, day, amount, card, card_last4, cardholder from card_charge where service_id = any($1::text[]) order by day, external_id",
    [services],
  );
  return r.rows.map((x) => ({ connector: x.connector, externalId: x.external_id, service: x.service_id, day: x.day, amount: x.amount, card: x.card, cardLast4: x.card_last4, cardholder: x.cardholder }));
}

/** One service's card charges posted in a span, per holder, card and line item (the dashboard's By person card). */
export interface CardPersonRow {
  cardholder: string | null;
  /** The ledger's id of the card: what keeps two cards apart. null on rows stored before migration 011 until the rebuild. */
  cardId: string | null;
  card: string | null;
  cardLast4: string | null;
  /** null: charged before the item was recorded (migration 011), until the connector's derive-version rebuild. */
  item: string | null;
  charges: number;
  total: number;
}

/**
 * A service's card charges (purchases) from `connector` (the service's spend source, the one its page counts) posted in
 * [fromDay, toDay], summed by holder, card and line item. Another card connector's rows on the same service (one now
 * disabled keeps them: nothing removes them) are left out.
 */
export async function loadCardPeople(db: Db, service: string, connector: string, fromDay: string, toDay: string): Promise<CardPersonRow[]> {
  const r = await db.query<{ cardholder: string | null; card_id: string | null; card: string | null; card_last4: string | null; item: string | null; charges: number; total: number }>(
    `select cardholder, card_id, card, card_last4, item, count(*)::int as charges, sum(amount)::float8 as total from card_charge
      where service_id = $1 and connector = $2 and day between $3 and $4 group by 1, 2, 3, 4, 5 order by 1, 2, 3, 4, 5`,
    [service, connector, fromDay, toDay],
  );
  return r.rows.map((x) => ({ cardholder: x.cardholder, cardId: x.card_id, card: x.card, cardLast4: x.card_last4, item: x.item, charges: x.charges, total: Number(x.total) }));
}

export interface AccountPaymentRow {
  connector: string;
  service: string;
  day: string;
  amount: number;
  cumulative: boolean;
}

/** Every stored account payment of these services, oldest first. */
export async function loadAccountPayments(db: Db, services: string[]): Promise<AccountPaymentRow[]> {
  const r = await db.query<{ connector: string; service_id: string; day: string; amount: number; cumulative: boolean }>(
    "select connector, service_id, day, amount, cumulative from account_payment where service_id = any($1::text[]) order by day, external_id",
    [services],
  );
  return r.rows.map((x) => ({ connector: x.connector, service: x.service_id, day: x.day, amount: x.amount, cumulative: x.cumulative }));
}

/** One connector's net spend on one service per month ("YYYY-MM"), with the month's first stored day, oldest first. */
export async function loadMonthTotals(db: Db, connector: string, service: string): Promise<{ month: string; net: number; firstDay: string }[]> {
  const r = await db.query<{ month: string; net: number; first_day: string }>(
    "select to_char(day, 'YYYY-MM') as month, sum(net_amount)::float8 as net, min(day) as first_day from spend_fact where connector = $1 and service_id = $2 group by 1 order by 1",
    [connector, service],
  );
  return r.rows.map((x) => ({ month: x.month, net: x.net, firstDay: x.first_day }));
}

/** A merchant no rule maps yet: the review list, biggest first. */
export interface UnclassifiedMerchant {
  connector: string;
  merchant: string;
  charges: number;
  net: number;
  lastDay: string;
}

export async function loadUnclassifiedMerchants(db: Db, fromDay: string): Promise<UnclassifiedMerchant[]> {
  const r = await db.query<{ connector: string; merchant: string; charges: number; net: number; last_day: string }>(
    `select connector, merchant, count(*)::int as charges, sum(amount) as net, max(day) as last_day
     from held_charge where disposition = 'unclassified' and day >= $1
     group by connector, merchant order by sum(amount) desc, merchant`,
    [fromDay],
  );
  return r.rows.map((x) => ({ connector: x.connector, merchant: x.merchant, charges: x.charges, net: x.net, lastDay: x.last_day }));
}

/** Everything kept out of the totals, as one line: its sum, by reason, then by account or merchant. */
export interface ExcludedSpend {
  total: number;
  reasons: { reason: string; total: number; items: { name: string; total: number }[] }[];
}

/**
 * All excluded spend in [fromDay, toDay]: facts a `collect.exclude_accounts` pattern kept out (source
 * `<connector>/excluded`; reason = the pattern line, item = the next line, e.g. the AWS account) and card charges a
 * spend source's exclude rule kept out (held_charge: reason = the rule's reason, item = the merchant). Never counted anywhere.
 */
export async function loadExcluded(db: Db, fromDay: string, toDay: string): Promise<ExcludedSpend> {
  const facts = await db.query<{ reason: string; item: string; total: number }>(
    `select r.name as reason, coalesce(i.name, r.name) as item, sum(f.net_amount) as total
     from spend_fact f
     join contributor c on c.id = f.contributor_id
     join contributor r on r.service_id = c.service_id and r.path_key = split_part(c.path_key, ' > ', 1)
     left join contributor i on i.service_id = c.service_id and i.path_key = split_part(c.path_key, ' > ', 1) || ' > ' || split_part(c.path_key, ' > ', 2)
     where f.connector like '%/excluded' and f.day between $1 and $2
     group by 1, 2`,
    [fromDay, toDay],
  );
  const held = await db.query<{ reason: string; item: string; total: number }>(
    `select coalesce(reason, 'excluded') as reason, merchant as item, sum(amount) as total
     from held_charge where disposition = 'excluded' and day between $1 and $2 group by 1, 2`,
    [fromDay, toDay],
  );
  const by = new Map<string, Map<string, number>>();
  for (const x of [...facts.rows, ...held.rows]) {
    const m = by.get(x.reason) ?? new Map<string, number>();
    m.set(x.item, (m.get(x.item) ?? 0) + Number(x.total));
    by.set(x.reason, m);
  }
  const reasons = [...by.entries()]
    .map(([reason, m]) => {
      const items = [...m.entries()].map(([name, total]) => ({ name, total })).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
      return { reason, total: items.reduce((a, i) => a + i.total, 0), items };
    })
    .sort((a, b) => b.total - a.total || a.reason.localeCompare(b.reason));
  return { total: reasons.reduce((a, r) => a + r.total, 0), reasons };
}

/** A card charge a personal rule flagged (held_charge, reason PERSONAL_REASON): one row of the overview's list. */
export interface PersonalCharge {
  /** The card vendor's transaction id (what a review names). */
  id: string;
  day: string;
  merchant: string;
  amount: number;
  /** The card's name (its last four when unnamed). */
  card: string | null;
  cardLast4: string | null;
  /** Who holds the card, when known. */
  cardholder: string | null;
  /** Why it was flagged, e.g. "drugstore (MCC 5912)". */
  detail: string | null;
  /** Reviewed as business: read only to match its refund (loadPersonalCharges with `businessIds`), never listed. */
  reviewed?: boolean;
}

/**
 * A charge a stored review (charge_review) clears as business, unless the config's reviewed_charges name it (`$n`: the
 * ids they name; they win, classify.ts mergeReviews). SQL on held_charge `h`.
 */
const storedBusiness = (n: number) => `exists (select 1 from charge_review r where r.id = h.external_id and r.verdict = 'business' and r.id <> all($${n}::text[]))`;

/**
 * Personal-looking charges (held_charge with `reason`) posted in [fromDay, toDay], oldest first. A charge a stored
 * review clears as business is left out even while its held row still says personal-looking (a derive that read the
 * reviews before the click wrote it back): the next derive rewrites it. `configured`: the ids the config's
 * reviewed_charges name (they win over a stored review). With `businessIds` (the config's reviewed-business ids), the
 * charges reviewed as business (as countReviewedCharges) come too, marked `reviewed`: only to match their refunds.
 */
export async function loadPersonalCharges(db: Db, reason: string, fromDay: string, toDay: string, configured: string[] = [], businessIds: string[] | null = null): Promise<PersonalCharge[]> {
  const reviewed = `(h.external_id = any($5::text[]) or ${storedBusiness(4)})`;
  const r = await db.query<{ id: string; day: string; merchant: string; amount: string; card: string | null; card_last4: string | null; cardholder: string | null; detail: string | null; reviewed: boolean }>(
    `select h.external_id as id, to_char(h.day, 'YYYY-MM-DD') as day, h.merchant, h.amount, h.card, h.card_last4, h.cardholder, h.detail, ${reviewed} as reviewed
     from held_charge h where h.day between $2 and $3
       and ((h.disposition = 'excluded' and h.reason = $1 and not ${storedBusiness(4)}) or ($6 and ${reviewed}))
     order by h.day, h.merchant, h.external_id`,
    [reason, fromDay, toDay, configured, businessIds ?? [], businessIds != null],
  );
  return r.rows.map((x) => ({ id: x.id, day: x.day, merchant: x.merchant, amount: Number(x.amount), card: x.card, cardLast4: x.card_last4, cardholder: x.cardholder, detail: x.detail, ...(x.reviewed ? { reviewed: true } : {}) }));
}

/**
 * How many held charges (positive amounts: a refund or credit is not a charge) posted in [fromDay, toDay] were reviewed
 * as business: the config's reviewed_charges (`businessIds`), or a stored review for a charge the config does not name
 * (`configured`: every id it names).
 */
export async function countReviewedCharges(db: Db, businessIds: string[], configured: string[], fromDay: string, toDay: string): Promise<number> {
  const r = await db.query<{ n: number }>(`select count(*)::int as n from held_charge h where h.day between $1 and $2 and h.amount > 0 and (h.external_id = any($3::text[]) or ${storedBusiness(4)})`, [fromDay, toDay, businessIds, configured]);
  return r.rows[0]?.n ?? 0;
}

/**
 * Whether an event holds `attempted` as stored: false, or true only on a USD decline whose amount is whole cents and not
 * negative. Migration 008's check holds all but whole cents; numeric(18,2) rounds a fraction of a cent to 0.00 before
 * any check sees it, so that part is held here, before the write.
 */
function attemptedHolds(e: PaymentEventInput): boolean {
  if (e.attempted !== true) return true;
  const cents = e.amount == null ? NaN : e.amount * 100;
  return e.type === "declined" && e.currency === "USD" && cents >= 0 && Math.abs(cents - Math.round(cents)) < 1e-6;
}

/**
 * Store payment events. An event read again takes the new read (a decline first stored with what was billed, $0,
 * gets the amount the merchant tried to charge, or null when that is unknown, and `attempted`, its card and its reason);
 * a row that would not change is not written. Throws, before any write, on an event whose `attempted` does not hold
 * (attemptedHolds): only a source bug makes one.
 * Returns the rows inserted or changed.
 */
export async function upsertPaymentEvents(db: Db, connector: string, events: PaymentEventInput[]): Promise<number> {
  const bad = events.filter((e) => !attemptedHolds(e)).map((e) => e.externalId);
  if (bad.length) throw new Error(`payment events marked attempted that are not a USD decline of whole cents, not negative (${connector}): ${bad.join(", ")}`);
  let n = 0;
  for (const e of events) {
    const r = await db.query(
      `insert into payment_event (connector, external_id, vendor, type, amount, currency, card, card_last4, cardholder, reason, summary, seen_at, attempted)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       on conflict (connector, external_id) do update set vendor = excluded.vendor, type = excluded.type, amount = excluded.amount,
         currency = excluded.currency, card = excluded.card, card_last4 = excluded.card_last4, cardholder = excluded.cardholder,
         reason = excluded.reason, summary = excluded.summary, seen_at = excluded.seen_at, attempted = excluded.attempted
       where (payment_event.vendor, payment_event.type, payment_event.amount, payment_event.currency, payment_event.card, payment_event.card_last4,
              payment_event.cardholder, payment_event.reason, payment_event.summary, payment_event.seen_at, payment_event.attempted)
         is distinct from (excluded.vendor, excluded.type, excluded.amount, excluded.currency, excluded.card, excluded.card_last4,
              excluded.cardholder, excluded.reason, excluded.summary, excluded.seen_at, excluded.attempted)`,
      [connector, e.externalId, e.vendor, e.type, e.amount, e.currency, e.card, e.cardLast4 ?? null, e.cardholder ?? null, e.reason ?? null, e.summary, e.seenAt, e.attempted ?? null],
    );
    n += r.rowCount ?? 0;
  }
  return n;
}

export async function upsertCards(db: Db, connector: string, cards: CardInput[]): Promise<void> {
  for (const c of cards) {
    await db.query(
      `insert into card (connector, external_id, name, limit_amount, available, period, currency, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, now())
       on conflict (connector, external_id) do update set name = excluded.name, limit_amount = excluded.limit_amount,
         available = excluded.available, period = excluded.period, currency = excluded.currency, updated_at = now()`,
      [connector, c.externalId, c.name, c.limit, c.available, c.period, c.currency],
    );
  }
}

export async function startRun(db: Db, connector: string, at: Date): Promise<number> {
  const r = await db.query<{ id: number }>("insert into collector_run (connector, started_at) values ($1, $2) returning id", [connector, at]);
  return r.rows[0].id;
}

/** `gaps`: the parts of a good read that failed (FetchOutput.gaps, as gapText writes them), else null. */
/** Adds `text` to the gaps of the connector's latest run (a rebuild after the read found days with no dollars). */
export async function appendRunGaps(db: Db, connector: string, text: string): Promise<void> {
  await db.query("update collector_run set gaps = case when gaps is null or gaps = '' then $2 else gaps || '; ' || $2 end where id = (select max(id) from collector_run where connector = $1)", [connector, text]);
}

export async function finishRun(db: Db, id: number, ok: boolean, rows: number, unparsed: number, newestDay: string | null, error: string | null, gaps: string | null = null): Promise<void> {
  await db.query("update collector_run set finished_at = now(), ok = $2, rows = $3, unparsed = $4, newest_day = $5, error = $6, gaps = $7 where id = $1", [id, ok, rows, unparsed, newestDay, error, gaps]);
}

export interface RunInfo {
  connector: string;
  lastOkAt: Date | null;
  lastAttemptAt: Date | null;
  lastError: string | null;
  newestDay: string | null;
  unparsed: number;
  /** The gaps of the last good read (finishRun), or null. */
  gaps?: string | null;
  /** What the source's history says about its newest day; null while its last good read is at most a day past it. */
  rhythm?: BookingRhythm | null;
}

/** How a source has booked so far, in UTC days (freshness.ts noDataSince decides on it). */
export interface BookingRhythm {
  /** Days from the newest day to the last good read. */
  behindDays: number;
  /** The most days any good read was past the newest day it knew, in the RHYTHM_DAYS before the present newest day. */
  worstDays: number;
  /** Days with spend among the RHYTHM_DAYS before the newest day. */
  bookedDays: number;
  /** Days from the first good read to the newest day. */
  readDays: number;
}

/** How far back a source's rhythm is taken from: two months, so a start of a month is always in it. */
export const RHYTHM_DAYS = 60;

/** The rhythm of every source whose last good read is more than a day past its newest day. */
async function bookingRhythms(db: Db): Promise<Map<string, BookingRhythm>> {
  // A read that stopped at its time budget is behind by highwater's choice: it says nothing about the vendor.
  const r = await db.query<BookingRhythm & { connector: string }>(
    `with good as (
       select connector, id, started_at, (started_at at time zone 'UTC')::date as day, starts_with(coalesce(gaps, ''), $2) as cut,
         max(newest_day) over (partition by connector order by started_at, id) as newest
       from collector_run where ok),
     last as (select distinct on (connector) connector, day, newest from good order by connector, started_at desc, id desc)
     select l.connector, l.day - l.newest as "behindDays",
       (select coalesce(max(g.day - g.newest), 0) from good g where g.connector = l.connector and g.newest < l.newest and g.day >= l.newest - $1::int and not g.cut) as "worstDays",
       (select count(distinct f.day)::int from spend_fact f where f.connector = l.connector and f.day >= l.newest - $1::int and f.day < l.newest and (f.net_amount <> 0 or f.list_amount <> 0)) as "bookedDays",
       l.newest - (select min(g.day) from good g where g.connector = l.connector) as "readDays"
     from last l where l.day - l.newest > 1`,
    [RHYTHM_DAYS, BUDGET_GAP],
  );
  return new Map(r.rows.map(({ connector, ...x }) => [connector, x]));
}

export async function lastRuns(db: Db): Promise<Map<string, RunInfo>> {
  const rhythms = await bookingRhythms(db);
  const r = await db.query<{ connector: string; last_ok: Date | null; last_attempt: Date | null; last_error: string | null; newest_day: string | null; unparsed: number; gaps: string | null }>(
    `select connector,
       max(started_at) filter (where ok) as last_ok,
       max(started_at) as last_attempt,
       (array_agg(error order by started_at desc))[1] as last_error,
       max(newest_day) as newest_day,
       (array_agg(unparsed order by started_at desc) filter (where ok))[1] as unparsed,
       (array_agg(gaps order by started_at desc) filter (where ok))[1] as gaps
     from collector_run group by connector`,
  );
  return new Map(r.rows.map((x) => [x.connector, { connector: x.connector, lastOkAt: x.last_ok, lastAttemptAt: x.last_attempt, lastError: x.last_error, newestDay: x.newest_day, unparsed: x.unparsed ?? 0, gaps: x.gaps ?? null, rhythm: rhythms.get(x.connector) ?? null }]));
}

/** One fact row with its contributor chain, as the checks need it. */
export interface FactRow {
  service: string;
  connector: string;
  day: string;
  kind: string;
  list: number;
  net: number;
  /** Leaf contributor id. */
  contributor: number;
  /** How the vendor measured it: "usage" (accrued on the day it happened), "invoice" or "charge" (cash, on its posted day). */
  basis?: string;
  /**
   * Set on the part of a card charge counted as spend because it is beyond the usage it pays (spend/uncovered.ts: plan
   * seats). Already paid by that charge: month-end accruals leave it out of usage (dashboard/v2/month-end.ts usageOf).
   */
  uncovered?: true;
}

export interface ContributorRow {
  id: number;
  service: string;
  parent: number | null;
  kind: string;
  name: string;
  owner: string | null;
  /** The first vendor day any fact for this contributor was stored, from all history (not the loaded window). */
  firstSeen: string | null;
}

export interface ServiceRow {
  id: string;
  name: string;
  category: string;
  primaryConnector: string | null;
  owner: string | null;
  costType: string;
}

export async function loadServices(db: Db): Promise<ServiceRow[]> {
  const r = await db.query<{ id: string; name: string; category_id: string; primary_connector: string | null; owner: string | null; cost_type: string }>(
    "select id, name, category_id, primary_connector, owner, cost_type from service order by id",
  );
  return r.rows.map((x) => ({ id: x.id, name: x.name, category: x.category_id, primaryConnector: x.primary_connector, owner: x.owner, costType: x.cost_type }));
}

export async function loadContributors(db: Db): Promise<ContributorRow[]> {
  const r = await db.query<{ id: number; service_id: string; parent_id: number | null; kind: string; name: string; owner: string | null; first_seen: string | null }>(
    "select id, service_id, parent_id, kind, name, owner, first_seen from contributor",
  );
  return r.rows.map((x) => ({ id: x.id, service: x.service_id, parent: x.parent_id, kind: x.kind, name: x.name, owner: x.owner, firstSeen: x.first_seen }));
}

export async function loadFacts(db: Db, fromDay: string): Promise<FactRow[]> {
  const r = await db.query<{ service_id: string; connector: string; day: string; kind: string; basis: string; list_amount: number; net_amount: number; contributor_id: number }>(
    "select service_id, connector, day, kind, basis, list_amount, net_amount, contributor_id from spend_fact where day >= $1",
    [fromDay],
  );
  return r.rows.map((x) => ({ service: x.service_id, connector: x.connector, day: x.day, kind: x.kind, basis: x.basis, list: x.list_amount, net: x.net_amount, contributor: x.contributor_id }));
}

export interface PaymentEventRow {
  id: number;
  connector: string;
  externalId: string;
  vendor: string;
  type: string;
  amount: number | null;
  card: string | null;
  /** Admin only, like the holder. */
  cardLast4: string | null;
  cardholder: string | null;
  reason: string | null;
  summary: string;
  seenAt: Date;
  /**
   * Whether `amount` is what the merchant tried (PaymentEventInput.attempted), as stored: true; false (a card ledger's
   * decline whose amount is unknown); null (an event that is not a card ledger decline, or a ledger decline stored before
   * `attempted` and not read since). Only true makes the amount what was tried (evaluate.ts declineAmount).
   */
  attempted: boolean | null;
}

type DbPaymentEvent = { id: number; connector: string; external_id: string; vendor: string; type: string; amount: number | null; card: string | null; card_last4: string | null; cardholder: string | null; reason: string | null; summary: string; seen_at: Date; attempted: boolean | null };
const PAYMENT_EVENT_COLS = "id, connector, external_id, vendor, type, amount, card, card_last4, cardholder, reason, summary, seen_at, attempted";
const toPaymentEvent = (x: DbPaymentEvent): PaymentEventRow => ({ id: x.id, connector: x.connector, externalId: x.external_id, vendor: x.vendor, type: x.type, amount: x.amount, card: x.card, cardLast4: x.card_last4, cardholder: x.cardholder, reason: x.reason, summary: x.summary, seenAt: x.seen_at, attempted: x.attempted });

export async function loadPaymentEvents(db: Db, since: Date): Promise<PaymentEventRow[]> {
  const r = await db.query<DbPaymentEvent>(`select ${PAYMENT_EVENT_COLS} from payment_event where seen_at >= $1 order by seen_at`, [since]);
  return r.rows.map(toPaymentEvent);
}

/**
 * A card check in SQL: a decline whose amount is the $0.00 the merchant tried (evaluate.ts isZeroDecline, the same rule,
 * held equal by a table test). Never null, so `not` it drops no row: `attempted is true` is false for null (a decline
 * stored before `attempted` is not one), and `amount is not distinct from 0` is false for a null amount.
 */
export const CARD_CHECK_SQL = "(type = 'declined' and attempted is true and amount is not distinct from 0)";

/**
 * Payment events of the given types since `since`, newest first, at most `limit`, card checks left out before the limit
 * (they are not payment problems, and must not push one out). Read-only (the dashboard).
 */
export async function loadRecentPaymentEvents(db: Db, since: Date, types: readonly string[], limit: number): Promise<PaymentEventRow[]> {
  const r = await db.query<DbPaymentEvent>(`select ${PAYMENT_EVENT_COLS} from payment_event where seen_at >= $1 and type = any($2::text[]) and not ${CARD_CHECK_SQL} order by seen_at desc, id desc limit $3`, [since, types, limit]);
  return r.rows.map(toPaymentEvent);
}

/**
 * A payment alert's scope key (`payment:<connector>:<external id>`, evaluate.ts paymentScopeKey) split into its event's
 * connector and external id; null for any other key. A connector id holds no ":" (config ID), so the first one after
 * the prefix ends it, and the external id keeps any it holds ("decline:...").
 */
export function paymentScopeParts(key: string): { connector: string; externalId: string } | null {
  const m = /^payment:([^:]+):(.+)$/.exec(key);
  return m ? { connector: m[1], externalId: m[2] } : null;
}

/**
 * The payment events with these alert scope keys (paymentScopeParts), whatever their age: what an open payment alert is
 * about, for its close reason. Matched on (connector, external_id), so the table's unique index serves it.
 */
export async function loadPaymentEventsByScope(db: Db, scopeKeys: readonly string[]): Promise<PaymentEventRow[]> {
  const parts = scopeKeys.flatMap((k) => paymentScopeParts(k) ?? []);
  if (!parts.length) return [];
  const r = await db.query<DbPaymentEvent>(
    `select ${PAYMENT_EVENT_COLS} from payment_event where (connector, external_id) in (select * from unnest($1::text[], $2::text[]))`,
    [parts.map((p) => p.connector), parts.map((p) => p.externalId)],
  );
  return r.rows.map(toPaymentEvent);
}

export interface CardRow {
  connector: string;
  externalId: string;
  name: string;
  limit: number | null;
  available: number | null;
  /** The service this card pays for, when mapped. */
  serviceId: string | null;
  updatedAt: Date;
}

export async function loadCards(db: Db): Promise<CardRow[]> {
  const r = await db.query<{ connector: string; external_id: string; name: string; limit_amount: number | null; available: number | null; service_id: string | null; updated_at: Date }>(
    "select connector, external_id, name, limit_amount, available, service_id, updated_at from card order by name, connector, external_id",
  );
  return r.rows.map((x) => ({ connector: x.connector, externalId: x.external_id, name: x.name, limit: x.limit_amount, available: x.available, serviceId: x.service_id, updatedAt: x.updated_at }));
}

export async function getMarker(db: Db, name: string): Promise<boolean> {
  return (await db.query("select 1 from marker where name = $1", [name])).rows.length > 0;
}

/** Remove every marker whose name starts with `prefix`. Returns how many. */
export async function deleteMarkers(db: Db, prefix: string): Promise<number> {
  return (await db.query("delete from marker where starts_with(name, $1)", [prefix])).rowCount ?? 0;
}

/** Names of the markers that start with `prefix`. */
export async function markerNames(db: Db, prefix: string): Promise<string[]> {
  return (await db.query<{ name: string }>("select name from marker where starts_with(name, $1) order by name", [prefix])).rows.map((r) => r.name);
}

/** Replace the markers that start with `prefix` by `name`, in one statement: a crash leaves the old ones or the new one. */
export async function replaceMarkers(db: Db, prefix: string, name: string): Promise<void> {
  await db.query("with gone as (delete from marker where starts_with(name, $1) and name <> $2) insert into marker (name) values ($2) on conflict do nothing", [prefix, name]);
}

export async function putMarker(db: Db, name: string): Promise<void> {
  await db.query("insert into marker (name) values ($1) on conflict do nothing", [name]);
}

type Queryable = Pick<pg.PoolClient, "query">;
const reportedArrays = (rows: ReportedUsageInput[]) => [rows.map((u) => u.date), rows.map((u) => u.person), rows.map((u) => u.model), rows.map((u) => u.metric), rows.map((u) => u.type), rows.map((u) => u.value.toFixed(6))];

/** Add pushed increments to a source's reported usage, inside the caller's transaction (receive.ts). */
export async function addReported(c: Queryable, connector: string, rows: ReportedUsageInput[]): Promise<number> {
  if (!rows.length) return 0;
  await c.query(
    `insert into reported_usage (connector, day, person, model, metric, type, value)
     select $1, * from unnest($2::date[], $3::text[], $4::text[], $5::text[], $6::text[], $7::numeric[])
     on conflict (connector, day, person, model, metric, type) do update set value = reported_usage.value + excluded.value, updated_at = now()`,
    [connector, ...reportedArrays(rows)],
  );
  return rows.length;
}

/** Replace a source's reported usage for [from, to] (rederive): one transaction. */
export async function replaceReported(db: Db, connector: string, window: { from: string; to: string }, rows: ReportedUsageInput[], log: DbLog = noLog): Promise<{ written: number; removed: number }> {
  return inTransaction(db, log, `reported ${connector}`, async (c) => {
    const d = await c.query("delete from reported_usage where connector = $1 and day between $2 and $3", [connector, window.from, window.to]);
    const inside = rows.filter((u) => u.date >= window.from && u.date <= window.to);
    if (inside.length)
      await c.query(`insert into reported_usage (connector, day, person, model, metric, type, value) select $1, * from unnest($2::date[], $3::text[], $4::text[], $5::text[], $6::text[], $7::numeric[])`, [connector, ...reportedArrays(inside)]);
    return { written: inside.length, removed: d.rowCount ?? 0 };
  });
}

/** Reported usage over [fromDay, toDay], summed by model, metric and type; with `byPerson` also by person (else null, never read). */
export interface ReportedRow {
  person: string | null;
  model: string;
  metric: "cost" | "tokens";
  type: string;
  value: number;
}

export async function loadReported(db: Db, connector: string, fromDay: string, toDay: string, byPerson: boolean): Promise<ReportedRow[]> {
  const who = byPerson ? "person" : "null::text";
  const r = await db.query<{ person: string | null; model: string; metric: "cost" | "tokens"; type: string; value: number }>(
    `select ${who} as person, model, metric, type, sum(value)::float8 as value from reported_usage
      where connector = $1 and day between $2 and $3 group by 1, model, metric, type order by 1, model, metric, type`,
    [connector, fromDay, toDay],
  );
  return r.rows.map((x) => ({ person: x.person, model: x.model, metric: x.metric, type: x.type, value: Number(x.value) }));
}
