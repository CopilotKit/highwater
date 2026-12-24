import type { SpendConfig } from "../config/index.ts";
import { RECENT_DAYS } from "../dashboard/model.ts";
import { ALERT_LIMIT, fromSpendSource, readPayments, readRuns, readServiceProfiles, type SpendRead } from "../dashboard/queries.ts";
import { context, parseMonth, v2WindowStart, type Ctx, type View } from "../dashboard/v2/model.ts";
import { connect, loadServices, type ContributorRow, type Db, type DbLog, type FactRow, type RunInfo } from "../db.ts";
import { sourceFreshness, type SourceFreshness } from "../freshness.ts";
import { UNSEEN_CHECK, type AlertRow, type AlertState } from "../spend/alerts.ts";
import { EXCLUDED_SUFFIX } from "../spend/exclusions.ts";
import { arrearsConnectors, loadUncovered } from "../spend/uncovered.ts";
import { addDays, fmtLocal, isoDay } from "../time.ts";
import type { LevelValue } from "../types.ts";

/**
 * The MCP's own loader (spec section 9, rule 1): the Ctx the v2 model functions take, and the extra reads the tools
 * need, built without loading any admin-only column. It never calls the dashboard's `load`. Excluded line items
 * (`<connector>/excluded` facts and their `pattern:` contributor tree) are filtered in SQL; payment notices and cards
 * are not read at all (`events: []`, `cards: []`); alerts come from one query that leaves out the payment and card-limit
 * checks and builds `evidence` from an allowlist of keys. Every admin-only read lives in mcp/admin-read.ts.
 * SELECT only, parameterized, bounded by a day window or a row limit; run through the read-only login's pool.
 */

/** The MCP read pool: the read-only login with a 5 s statement timeout. */
export const mcpReadPool = (url: string, log: DbLog): Db => connect(url, log, { statementTimeoutMs: 5000 });

/** Counted facts only: not an excluded line item ($n is EXCLUDED_SUFFIX), and from the service's spend source (queries.ts fromSpendSource). */
const COUNTED = (f: string, s: string, n: number) => `right(${f}.connector, length($${n})) <> $${n} and ${fromSpendSource(`${f}.connector`, `${s}.primary_connector`)}`;

/** loadFacts' columns from `fromDay` on, excluded line items left out. */
async function loadKeptFacts(db: Db, fromDay: string): Promise<FactRow[]> {
  const r = await db.query<{ service_id: string; connector: string; day: string; kind: string; basis: string; list_amount: number; net_amount: number; contributor_id: number }>(
    "select service_id, connector, day, kind, basis, list_amount, net_amount, contributor_id from spend_fact where day >= $1 and right(connector, length($2)) <> $2",
    [fromDay, EXCLUDED_SUFFIX],
  );
  return r.rows.map((x) => ({ service: x.service_id, connector: x.connector, day: x.day, kind: x.kind, basis: x.basis, list: x.list_amount, net: x.net_amount, contributor: x.contributor_id }));
}

/** loadContributors' columns, the pattern-rooted trees (an exclusion pattern and the excluded names under it) left out. */
async function loadKeptContributors(db: Db): Promise<ContributorRow[]> {
  const r = await db.query<{ id: number; service_id: string; parent_id: number | null; kind: string; name: string; owner: string | null; first_seen: string | null }>(
    "select id, service_id, parent_id, kind, name, owner, first_seen from contributor where path_key not like 'pattern:%'",
  );
  return r.rows.map((x) => ({ id: x.id, service: x.service_id, parent: x.parent_id, kind: x.kind, name: x.name, owner: x.owner, firstSeen: x.first_seen }));
}

/** readSpend without excluded line items: the same services, uncovered charges and payments (both already aggregate them away). */
async function readKeptSpend(db: Db, fromDay: string, arrears: readonly string[]): Promise<SpendRead> {
  const [services, contributors, facts, uncovered, payments] = await Promise.all([loadServices(db), loadKeptContributors(db), loadKeptFacts(db, fromDay), loadUncovered(db, arrears, fromDay), readPayments(db)]);
  return { services, contributors, facts: uncovered.length ? [...facts, ...uncovered] : facts, payments };
}

/** readCoverage without excluded connectors: each connector's first day of stored spend. */
async function readKeptCoverage(db: Db): Promise<Map<string, string>> {
  const r = await db.query<{ connector: string; first_day: string }>(
    "select connector, to_char(min(day), 'YYYY-MM-DD') as first_day from spend_fact where right(connector, length($1)) <> $1 group by connector",
    [EXCLUDED_SUFFIX],
  );
  return new Map(r.rows.map((x) => [x.connector, x.first_day]));
}

/**
 * The Ctx for `now` and `month` ("YYYY-MM"; null, not a month, or no data: the current month) cut by `view`, read as the
 * dashboard's v2 `load` reads its window (v2WindowStart from the UTC day of now), plus the runs (for asOf) and how many
 * rows were read. `readFrom` (a day) starts the window earlier when the caller needs older days than the view reads
 * (service_spend's `from` months); the facts, uncovered charges included, are then read from it.
 */
export async function loadCtx(config: SpendConfig, db: Db, now: Date, month: string | null, view: View, readFrom?: string): Promise<{ c: Ctx; runs: Map<string, RunInfo>; rows: number }> {
  const today = isoDay(now);
  const asked = parseMonth(month);
  const viewStart = v2WindowStart(today, asked && asked < today ? asked : undefined, view.span);
  const start = readFrom != null && readFrom < viewStart ? readFrom : viewStart;
  const [read, alerts, runs, coverage, profiles] = await Promise.all([
    readKeptSpend(db, start, arrearsConnectors(config)),
    readMcpAlerts(db, addDays(today, -RECENT_DAYS)),
    readRuns(db),
    readKeptCoverage(db),
    readServiceProfiles(db),
  ]);
  const c = context(config, { read, alerts, events: [], cards: [], fresh: sourceFreshness(config, runs, now), coverage, profiles }, now, asked, view);
  return { c, runs, rows: read.facts.length + alerts.length + runs.size + coverage.size + profiles.size };
}

interface McpAlert {
  id: number;
  alert_key: string;
  check_name: string;
  scope_key: string;
  scope_label: string;
  level: number;
  peak_level: number;
  sent_level: number;
  state: AlertState;
  opened_on: string;
  last_flagged_on: string;
  closed_on: string | null;
  close_reason: string | null;
  action_on: string | null;
  action_by: string | null;
  evidence: Record<string, unknown>;
  owner: string | null;
  notion_page_id: string | null;
  last_sent_day: string | null;
  noticed_at: Date | null;
}

/**
 * The dashboard's alert window and limit (alert-store.ts loadRecentAlerts: open or acknowledged, or closed on or after
 * `closedSince`; worst and newest first), changed in SQL so no admin-only value reaches the process:
 *   - the payment_failed and card_limit checks are not selected;
 *   - an unseen-account row's evidence is only vendor, paidFor, total and since; its scope label is the vendor part, and
 *     its alert and scope keys are `unseen:<id>` (the stored ones name the card);
 *   - every other row's evidence is only `text`.
 * Rows map to AlertRow as loadRecentAlerts maps them.
 */
export async function readMcpAlerts(db: Db, closedSince: string): Promise<AlertRow[]> {
  const r = await db.query<McpAlert>(
    `select id,
            case when check_name = $3 then 'unseen:' || id else alert_key end as alert_key,
            check_name,
            case when check_name = $3 then 'unseen:' || id else scope_key end as scope_key,
            case when check_name = $3 then split_part(scope_label, ' · ', 1) else scope_label end as scope_label,
            level, peak_level, sent_level, state, opened_on, last_flagged_on, closed_on, close_reason, action_on, action_by,
            case when check_name = $3
              then jsonb_strip_nulls(jsonb_build_object('vendor', evidence->'vendor', 'paidFor', evidence->'paidFor', 'total', evidence->'total', 'since', evidence->'since'))
              else jsonb_strip_nulls(jsonb_build_object('text', evidence->'text'))
            end as evidence,
            owner, notion_page_id, last_sent_day, noticed_at
       from alert
      where (state in ('open', 'acknowledged') or closed_on >= $1)
        and check_name not in ('payment_failed', 'card_limit')
      order by (state in ('open', 'acknowledged')) desc, level desc, last_flagged_on desc, id desc limit $2`,
    [closedSince, ALERT_LIMIT, UNSEEN_CHECK],
  );
  return r.rows.map((x) => ({
    id: x.id,
    alertKey: x.alert_key,
    check: x.check_name,
    scopeKey: x.scope_key,
    scopeLabel: x.scope_label,
    level: x.level as LevelValue,
    peakLevel: x.peak_level as LevelValue,
    sentLevel: x.sent_level as LevelValue,
    state: x.state,
    openedOn: x.opened_on,
    lastFlaggedOn: x.last_flagged_on,
    closedOn: x.closed_on,
    closeReason: x.close_reason,
    actionOn: x.action_on,
    actionBy: x.action_by,
    evidence: x.evidence,
    owner: x.owner,
    notionPageId: x.notion_page_id,
    lastSentDay: x.last_sent_day,
    noticedAt: x.noticed_at,
  }));
}

/** The months ("YYYY-MM") between `fromDay` and `toDay` in which a counted fact of the service is still provisional. */
export async function readProvisionalMonths(db: Db, serviceId: string, fromDay: string, toDay: string): Promise<Set<string>> {
  const r = await db.query<{ month: string }>(
    `select distinct to_char(date_trunc('month', f.day), 'YYYY-MM') as month
       from spend_fact f join service s on s.id = f.service_id
      where f.service_id = $1 and f.day >= $2 and f.day <= $3 and f.provisional and ${COUNTED("f", "s", 4)}
      order by 1`,
    [serviceId, fromDay, toDay, EXCLUDED_SUFFIX],
  );
  return new Set(r.rows.map((x) => x.month));
}

/**
 * A card_charge row the dashboard counts as spend: from its service's spend source, by the rule its spend totals use
 * (queries.ts fromSpendSource). Another card connector's rows on a service that names a primary connector (one now
 * disabled keeps them) are left out; a service with no primary connector (one card connector feeds it) lists all of its
 * rows, as its spend counts them. A row whose service has no service row is left out.
 */
export const SPEND_SOURCE_CHARGE = `exists (select 1 from service s where s.id = card_charge.service_id and ${fromSpendSource("card_charge.connector", "s.primary_connector")})`;

/** A card charge to a service as a non-admin may see it: the day, the service and the amount, nothing that names the card. */
export interface PublicCardTransaction {
  day: string;
  service: string;
  amount: number;
}

/**
 * Counted card charges (SPEND_SOURCE_CHARGE) from `from` through `to` (days), newest first, at most `limit` rows, optionally of one service and within
 * an amount range. Selects day, service_id and amount only. Ask for one more than you show to know it was cut.
 */
export async function readCardTransactionsPublic(db: Db, from: string, to: string, f: { service?: string; amountMin?: number; amountMax?: number; limit: number }): Promise<PublicCardTransaction[]> {
  const params: unknown[] = [from, to];
  const where = ["day >= $1", "day <= $2", SPEND_SOURCE_CHARGE];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replace("?", `$${params.length}`));
  };
  if (f.service != null) add("service_id = ?", f.service);
  if (f.amountMin != null) add("amount >= ?", f.amountMin);
  if (f.amountMax != null) add("amount <= ?", f.amountMax);
  params.push(Math.max(0, Math.floor(f.limit)));
  const r = await db.query<{ day: string; service_id: string; amount: number }>(
    `select day::text as day, service_id, amount::float8 as amount from card_charge where ${where.join(" and ")} order by day desc, service_id, amount desc limit $${params.length}`,
    params,
  );
  return r.rows.map((x) => ({ day: x.day, service: x.service_id, amount: Number(x.amount) }));
}

/**
 * The result envelope's freshness: the newest good collector run in `timeZone` with its abbreviation ("Dec 23, 9:00 AM
 * PST"; null before any good run), and `fresh` as /healthz decides it: at least one source, and every source fresh
 * (`fresh` is sourceFreshness(config, runs, now)).
 */
export function asOf(runs: Map<string, RunInfo>, timeZone: string, fresh: readonly SourceFreshness[]): { as_of: string | null; fresh: boolean } {
  let newest: Date | null = null;
  for (const r of runs.values()) if (r.lastOkAt && (!newest || r.lastOkAt > newest)) newest = r.lastOkAt;
  return { as_of: newest ? fmtLocal(newest, timeZone) : null, fresh: fresh.length > 0 && fresh.every((f) => f.ok) };
}
