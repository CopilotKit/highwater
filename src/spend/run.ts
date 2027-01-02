import { connectorSecrets, type ConnectorConfig, type SpendConfig } from "../config/index.ts";
import {
  deleteMarkers,
  appendRunGaps,
  finishRun,
  getMarker,
  lastRuns,
  loadAccountPayments,
  loadCardCharges,
  loadCards,
  loadContributors,
  loadFacts,
  loadMonthTotals,
  loadPaymentEvents,
  loadPaymentEventsByScope,
  loadServices,
  markerNames,
  putMarker,
  replaceMarkers,
  startRun,
  syncRegistry,
  type Db,
  type RunInfo,
} from "../db.ts";
import { clearFailures, markFailureWarned, recordFailure } from "../dedupe.ts";
import { rawPair } from "../connectors/raw.ts";
import { BUDGET_GAP, budgetGap, pastDeadline, readClock } from "../connectors/read-loop.ts";
import { ConnectorError, errorDetail, errorFields, safeError } from "../errors.ts";
import { loadCoverage, mergeRanges, rawKeys, rawRecord, writeRaw } from "../raw-store.ts";
import type { NotionApi } from "../notion-http.ts";
import { rewritePage, updateServiceRow, upsertAlerts } from "../outputs/notion.ts";
import { digestChartSvg, readDigestChart, renderPng } from "../outputs/chart.ts";
import type { Outputs, PostResult, UploadFile } from "../outputs/sinks.ts";
import { dayRange } from "../dashboard/v2/html.ts";
import { localDays } from "../local-day.ts";
import { KvState, pgKv } from "../state.ts";
import { addDays, DAY_MS, HOUR_MS, isoDay, localParts, reachedLocal } from "../time.ts";
import { Level, LEVEL_NAMES, type FetchLike } from "../types.ts";
import type { ReadGap } from "../connectors/types.ts";
import { loadAlerts, markNoticed, markSent, recordAction, saveAlert, setNotionPageId } from "./alert-store.ts";
import { actionsFrom, isOpen, openScopeKeys, planAlerts, reconcileHuman, type AlertRow, type PlannedAlert } from "./alerts.ts";
import type { Scope } from "./checks.ts";
import { noticePosting } from "./notices.ts";
import { cardConditions, evaluateTrends, paymentAlertEvent, paymentConditions, staleConditions, trendScope, type Condition } from "./evaluate.ts";
import { alertLink, alertRoute, alertSummary, dashboardLink, formatAlert, formatDigest, formatGoLive, type DigestInput, type MessageContext } from "./messages.ts";
import { sendFlagDigest } from "../personal-review.ts";
import { buildSeries, monthToDate, type SeriesSet } from "./series.ts";
import { deriveAndStore, rebuildWithin } from "./derive.ts";
import { arrearsConnectors, loadUncovered } from "./uncovered.ts";
import { connectedServices, unseenAccountConditions, type MonthTotal } from "./unseen.ts";
import { chunkRanges, clipToHistory, closedFloor, initialFrom, lookbackOf, planFetch } from "./windows.ts";

export interface CollectOptions {
  config: SpendConfig;
  db: Db;
  env: Record<string, string | undefined>;
  now: Date;
  fetchImpl: FetchLike;
  log: (m: Record<string, unknown>) => void;
  outputs: Outputs;
  /** Notion client when live and configured, else null. */
  notion: NotionApi | null;
  /** Read only these connector ids (default: every enabled connector that is due). */
  only?: string[];
  /** Read even if not due. */
  force?: boolean;
  /** Also read the days from this one that no read has covered yet (the raw store's gaps): never re-reads stored days. */
  backfillFrom?: string;
  /** Read again from this day, stored or not (closed history): only for the connector ids in `refetch`. */
  refetchFrom?: string;
  refetch?: string[];
  /**
   * More short lines for the daily digest, from outside the collector: the AI keys line (the runway monitors' key-limit
   * status: the keys at WARN or above with their level, platform, label and owner; cli.ts wires app.ts
   * aiKeysDigestLines, slack.ts formatAiKeysLine). Called only when the digest is due. A failure is logged
   * (`digest_lines_failed`) and the digest goes without them.
   */
  digestLines?: () => Promise<string[]>;
  /** Each connector's time budget (ms) for its read and its derive-version rebuild together. Default READ_BUDGET_MS. */
  readBudgetMs?: number;
  /** The whole collect's time budget (ms) for reads and rebuilds, however many connectors. Default COLLECT_BUDGET_MS. */
  collectBudgetMs?: number;
}

/**
 * Each connector's read time budget: a read starts no span (and the collector no chunk) after it. What is read is
 * stored and derived; the rest is a gap the next (hourly) run reads on from. A first Railway read of months took 12
 * minutes, and the deploy check wants the whole collect done in 15: 4 minutes keeps a first collect well inside it.
 */
export const READ_BUDGET_MS = 4 * 60_000;

/**
 * The whole collect's time budget for reads and derive-version rebuilds, whatever the number of connectors: no read or
 * rebuild starts after it. A started read or rebuild step runs to its end, so 10 minutes leaves room under the deploy
 * check's 15 for that and for the checks, alerts and digest after them.
 */
export const COLLECT_BUDGET_MS = 10 * 60_000;

/**
 * The share of the collect's budget kept for derive-version rebuilds while one is not done: no read starts in it, so
 * reads that are always due (a backfill at its read budget) cannot leave a rebuild deferred at every run.
 */
export const REBUILD_RESERVE_SHARE = 0.3;

/**
 * The collect's deadlines on readClock: no rebuild step starts after `deadline`, no read after `readDeadline` (earlier by
 * the rebuilds' reserve while one is not done). `spent`: ms each connector's read used this run (its rebuild has the rest
 * of its budget).
 */
interface Budget {
  deadline: number;
  readDeadline: number;
  spent: Map<string, number>;
}

/** Marker of a connector the collect's budget left unread: the next collect reads it whatever its budget. */
const budgetSkippedMarker = (id: string) => `collect-budget-skipped#${id}`;

/**
 * The order connectors are served in: the one whose last read started longest ago first (never read: first of all),
 * then config order. A connector the collect's budget left unread goes first at the next collect, so the connectors
 * that are always due (a backfill at its read budget) take turns with the rest instead of going first every run.
 */
function serviceOrder(connectors: ConnectorConfig[], runs: Map<string, RunInfo>): ConnectorConfig[] {
  const at = (k: ConnectorConfig) => runs.get(k.id)?.lastAttemptAt?.getTime() ?? -Infinity;
  return connectors.map((k, i) => ({ k, i })).sort((a, b) => at(a.k) - at(b.k) || a.i - b.i).map((x) => x.k);
}

export interface SourceResult {
  connector: string;
  state: "ok" | "failed" | "skipped";
  reason?: string;
  facts?: number;
  revised?: number;
  /** The source's first good read: nothing of it was in the raw store before this run. */
  firstRead?: boolean;
  /** Parts of a good read that failed (FetchOutput.gaps): read again next run. */
  gaps?: number;
  /** Failed in the read of the vendor itself, not in highwater's config, storage or derive. */
  vendorFailed?: true;
}

/** Gaps shown at most, in collector_run.gaps (the digest and the dashboard show it); the rest are counted. */
const GAPS_SHOWN = 3;

/** A read's gaps as one line: "<what> <from>..<to>: <error>", joined by "; ", at most GAPS_SHOWN, then "+N more". */
/** A span to read again (ReadGap.retry): `gap-retry#<connector>#<from>#<to>#<tries>#<next try, ISO>#<what>`. */
interface GapRetry {
  name: string;
  from: string;
  to: string;
  tries: number;
  next: string;
  what: string;
}
const gapRetryPrefix = (id: string) => `gap-retry#${id}#`;
/** The wait before a retry: `firstHours` (6 by default) after the first failure, doubling, at most 7 days. */
export const gapRetryWaitMs = (tries: number, firstHours = 6) => Math.min(firstHours * HOUR_MS * 2 ** (tries - 1), 7 * DAY_MS);
/**
 * The wait before a gap's next retry after its `tries`-th failure: `retryAfterHours` after the first, and from the
 * second failing run on, `persistentRetryHours` (doubling) when the gap has it.
 */
export function gapRetryWait(tries: number, g: Pick<ReadGap, "retryAfterHours" | "persistentRetryHours">): number {
  if (tries >= 2 && g.persistentRetryHours != null) return gapRetryWaitMs(tries - 1, g.persistentRetryHours);
  return gapRetryWaitMs(tries, g.retryAfterHours);
}

async function loadGapRetries(db: CollectOptions["db"], id: string): Promise<GapRetry[]> {
  return (await markerNames(db, gapRetryPrefix(id))).flatMap((name) => {
    const [from, to, tries, next, ...what] = name.slice(gapRetryPrefix(id).length).split("#");
    return from && to && next ? [{ name, from, to, tries: Number(tries) || 1, next, what: what.join("#") }] : [];
  });
}

/** The spans to read again without the days before `floor` (closed_before). One wholly before it is over: its marker goes. */
async function openGapRetries(o: CollectOptions, id: string, floor: string | null): Promise<GapRetry[]> {
  const all = await loadGapRetries(o.db, id);
  for (const r of all.filter((x) => floor && x.to < floor)) {
    await deleteMarkers(o.db, r.name);
    o.log({ event: "gap_retry_closed", connector: id, from: r.from, to: r.to, what: r.what, closed_before: floor });
  }
  return clipToHistory(all, floor);
}

const sameGap = (r: GapRetry, g: ReadGap) => r.from === g.from && r.to === g.to && r.what === g.what;

/**
 * One chunk's retry gaps as markers, written with the chunk's records and coverage (RawRead.marks): each is remembered,
 * or its tries counted up with the next try further off. The coverage that moves past a gap never lands without it.
 */
function retryMarks(o: CollectOptions, id: string, pending: GapRetry[], gaps: ReadGap[]): { drop: string[]; put: string[] } {
  const marks = { drop: [] as string[], put: [] as string[] };
  for (const g of gaps.filter((x) => x.retry)) {
    const was = pending.find((r) => sameGap(r, g));
    const tries = (was?.tries ?? 0) + 1;
    const next = new Date(o.now.getTime() + gapRetryWait(tries, g)).toISOString();
    if (was) marks.drop.push(was.name);
    marks.put.push(`${gapRetryPrefix(id)}${g.from}#${g.to}#${tries}#${next}#${g.what}`);
    o.log({ event: "gap_retry_scheduled", connector: id, from: g.from, to: g.to, what: g.what, tries, next });
  }
  return marks;
}

/**
 * After a read: a remembered span that this read covered without the same gap is done. Returns the spans still
 * waiting, as gaps to show.
 */
async function settleGapRetries(o: CollectOptions, pending: GapRetry[], read: { from: string; to: string }[], gaps: ReadGap[]): Promise<ReadGap[]> {
  const failed = gaps.filter((g) => g.retry);
  const waiting: ReadGap[] = [];
  for (const r of pending) {
    if (failed.some((g) => sameGap(r, g))) continue; // dropped with the chunk that failed it again
    if (read.some((x) => x.from <= r.from && x.to >= r.to)) await deleteMarkers(o.db, r.name);
    else waiting.push({ from: r.from, to: r.to, what: r.what, error: `failed ${r.tries} time(s); next try after ${r.next}`, retry: true });
  }
  return waiting;
}

export function gapText(gaps: ReadGap[]): string | null {
  if (!gaps.length) return null;
  const shown = gaps.slice(0, GAPS_SHOWN).map((g) => `${g.what} ${g.from}..${g.to}: ${g.error}`);
  return [...shown, ...(gaps.length > GAPS_SHOWN ? [`+${gaps.length - GAPS_SHOWN} more`] : [])].join("; ");
}

export interface CollectSummary {
  /**
   * No due source failed (a failed vendor read counts only once the source is stale: evaluate.ts staleConditions), none
   * reads without new data for too long (freshness.ts noDataSince), one has a good read (this run or before), and every
   * message that had a channel went out as configured: a digest that went as text because its chart could not be drawn or
   * uploaded counts as a failed post.
   */
  good: boolean;
  /**
   * What `collect` exits with: 0 when good, and also when the only fault is stale sources that had a good read before
   * (the vendor fails, or answers without new data). Their stale-source alert tells people, so every notice must have
   * gone out.
   */
  exitCode: 0 | 1;
  sources: SourceResult[];
  /** unrouted: notices with no channel (live): logged, not sent, not marked sent. */
  alerts: { open: number; notices: number; failedPosts: number; unrouted: number };
  digest: boolean;
  notion: "written" | "skipped" | "failed";
}

function due(k: ConnectorConfig, last: { lastOkAt: Date | null; gaps?: string | null } | undefined, now: Date): boolean {
  if (!last?.lastOkAt) return true;
  // The last read stopped at its time budget (its gap line starts with that gap): read on at the next collect.
  if (last.gaps?.startsWith(BUDGET_GAP)) return true;
  return now.getTime() - last.lastOkAt.getTime() >= k.everyHours * HOUR_MS - 5 * 60_000;
}

async function collectSources(o: CollectOptions, today: string, budget: Budget): Promise<SourceResult[]> {
  const runs = await lastRuns(o.db);
  const out: SourceResult[] = [];
  // One connector: read it if it is due (then its derive-version rebuild goes on, see the loop below).
  const one = async (k: ConnectorConfig): Promise<void> => {
    if (!rawPair(k.connector)) return; // runway-only connectors (AI key monitor) are read by the runway command
    if (o.only && !o.only.includes(k.id)) return;
    if (!k.enabled) {
      o.log({ event: "source_skipped", connector: k.id, reason: "disabled" });
      out.push({ connector: k.id, state: "skipped", reason: "disabled" });
      return;
    }
    // Nothing in the raw store yet (a new connector, or a database from before it): read now, whatever the schedule.
    const coverage = await loadCoverage(o.db, k.id);
    if (!o.force && coverage.length && !due(k, runs.get(k.id), o.now)) {
      o.log({ event: "source_skipped", connector: k.id, reason: "not due" });
      out.push({ connector: k.id, state: "skipped", reason: "not due" });
      return;
    }
    // The collect's read budget is used: this connector is read at the next collect (it stays due, and goes first). One
    // skipped at the last collect is read now all the same, its first span at least, so none waits two runs in a row.
    const owed = await getMarker(o.db, budgetSkippedMarker(k.id));
    if (readClock.now() >= budget.readDeadline && !owed) {
      o.log({ event: "source_skipped", connector: k.id, reason: "collect time budget", detail: "the collect's time budget is used: read first at the next collect" });
      await putMarker(o.db, budgetSkippedMarker(k.id));
      out.push({ connector: k.id, state: "skipped", reason: "collect time budget" });
      return;
    }
    if (owed) await deleteMarkers(o.db, budgetSkippedMarker(k.id));
    const secrets = connectorSecrets(k, o.env);
    const missing = k.connector.describe.credentials.filter((c) => c.required && !secrets[c.option]).map((c) => k.auth[c.option] ?? c.option);
    const runId = await startRun(o.db, k.id, o.now);
    if (missing.length) {
      const err = `env not set: ${missing.join(", ")}`;
      await finishRun(o.db, runId, false, 0, 0, null, err);
      o.log({ event: "source_failed", connector: k.id, error: err });
      out.push({ connector: k.id, state: "failed", reason: err });
      return;
    }
    // An experimental connector says so once each time it is read: not under --only another source, not when not due,
    // not when its credentials are missing (it is not read then). The CLI does not log it again.
    if (k.connector.describe.experimental) o.log({ event: "connector_experimental", connector: k.id, type: k.connector.describe.type, note: k.connector.describe.experimental });
    const pair = rawPair(k.connector)!;
    const closedBefore = closedFloor(k.closedBefore, today);
    const plan = planFetch({
      lookback: lookbackOf(k.connector.describe),
      coverage,
      today,
      initialFrom: initialFrom(o.config.collect, k.connector.describe.history, today),
      backfillFrom: o.backfillFrom,
      refetchFrom: o.refetch?.includes(k.id) ? o.refetchFrom : undefined,
      history: k.connector.describe.history,
      closedBefore,
    });
    // Only a refetch a person asked for goes before closed_before; then nothing of this read is held to it.
    const closed = plan.mode === "refetch" && plan.beforeClosed ? null : closedBefore;
    if (plan.beforeClosed) o.log({ event: closed ? "fetch_closed_clipped" : "refetch_before_closed", connector: k.id, from: plan.beforeClosed, closed_before: closedBefore, reason: closed ? "days before closed_before stay as stored: not read" : "--refetch-from starts before closed_before: those stored days are read again and replaced" });
    // Spans that failed before (ReadGap.retry) and are due again are read too, whatever the high-water mark.
    const retries = await openGapRetries(o, k.id, closed);
    const nowIso = o.now.toISOString();
    const dueRetries = retries.filter((r) => r.next <= nowIso && !plan.ranges.some((x) => x.from <= r.from && x.to >= r.to));
    if (dueRetries.length) {
      plan.ranges = mergeRanges([...plan.ranges, ...dueRetries.map((r) => ({ from: r.from, to: r.to }))]);
      o.log({ event: "gap_retry_due", connector: k.id, spans: dueRetries.map((r) => ({ from: r.from, to: r.to, what: r.what, tries: r.tries })) });
    }
    o.log({ event: "fetch_planned", connector: k.id, mode: plan.mode, hwm: plan.hwm, lookback: lookbackOf(k.connector.describe), ranges: plan.ranges, raw_store: pair.native ? "records" : "output" });
    if (plan.clipped) o.log({ event: "fetch_history_clipped", connector: k.id, from: plan.clipped.from, history_from: plan.clipped.historyFrom, history_days: k.connector.describe.history.days, reason: "the vendor serves no days before history_from" });
    const started = Date.now();
    const readStart = readClock.now();
    const deadline = Math.min(readStart + (o.readBudgetMs ?? READ_BUDGET_MS), budget.readDeadline);
    let from = plan.ranges[0]?.from ?? today;
    // Shared by the ranges of this read only (CollectContext.readCache): cleared when the read ends, ok or not.
    const readCache = new Map<string, unknown>();
    // A long read goes in chunks of a few months, oldest first, each stored as it is read (resumable, see chunkRanges).
    const chunks = chunkRanges(plan.ranges);
    if (chunks.length > plan.ranges.length) o.log({ event: "fetch_chunked", connector: k.id, mode: plan.mode, chunks: chunks.length, from: chunks[0].from, to: chunks[chunks.length - 1].to });
    // The days stored by this read so far: a read that fails after some chunks still derives them.
    let stored: { from: string; to: string } | null = null;
    let unreadable = 0;
    // Parts of the read that failed while the rest was read (FetchOutput.gaps). From the first gap's day on, no day is
    // marked covered, so the next run reads those days again; the records read are stored all the same.
    const gaps: ReadGap[] = [];
    let gapFrom: string | null = null;
    // Whose failure it is, if the read fails: the vendor's, or highwater's own (its database, a derive).
    let vendorFailed = false;
    let storeFailed = false;
    const fromStore = async <T>(p: Promise<T>): Promise<T> => {
      try {
        return await p;
      } catch (e) {
        storeFailed = true;
        throw e;
      }
    };
    try {
      for (const range of chunks) {
        // The time budget is used: the chunks left are not read (a gap; the next run reads on from the first of them).
        if (stored && pastDeadline({ deadline, readCache })) {
          const left = chunks.slice(chunks.indexOf(range));
          gaps.push(budgetGap({ from: range.from, to: left[left.length - 1].to }));
          if (gapFrom == null || range.from < gapFrom) gapFrom = range.from;
          o.log({ event: "read_budget_stop", connector: k.id, from: range.from, to: left[left.length - 1].to, chunks: left.length, reason: "the read's time budget is used: these chunks are not read, and the next run reads on from them" });
          break;
        }
        const window = { from: range.from, to: range.to, backfill: plan.mode !== "incremental" };
        const retrying = retries.filter((r) => r.next > nowIso).map((r) => ({ from: r.from, to: r.to }));
        const f = await pair.fetch({ id: k.id, options: k.options, secrets, window, now: o.now, fetchImpl: o.fetchImpl, log: o.log, readCache, storedKeys: (kind) => fromStore(rawKeys(o.db, k.id, kind)), storedRecord: (kind, key) => fromStore(rawRecord(o.db, k.id, kind, key)), retrying, deadline }).catch((e: unknown) => {
          // A ConnectorError is the connector's own refusal, nearly always a credential or setting: not a vendor's outage.
          vendorFailed = !storeFailed && !(e instanceof ConnectorError);
          throw e;
        });
        // The connector's covered days: from earlier when it reads whole months, to earlier when its last days can still
        // change (they are not marked read, so the next run reads them again).
        const read = f.covered ? { from: f.covered.from < range.from ? f.covered.from : range.from, to: f.covered.to < range.to ? f.covered.to : range.to } : range;
        for (const g of f.gaps ?? []) {
          gaps.push(g);
          // A retry gap does not hold the read back: the run reads that span again later (updateGapRetries).
          if (!g.retry && (gapFrom == null || g.from < gapFrom)) gapFrom = g.from;
        }
        const covered = read.to < read.from ? null : gapFrom == null || gapFrom > read.to ? read : gapFrom > read.from ? { from: read.from, to: addDays(gapFrom, -1) } : null;
        // Rows the vendor sent that could not be stored, or a gap: nothing stored for those days is removed.
        const marks = retryMarks(o, k.id, retries, f.gaps ?? []);
        await writeRaw(o.db, k.id, { records: f.records, complete: f.unreadable || gaps.length ? [] : f.complete, covered, mode: plan.mode, ...(marks.put.length ? { marks } : {}) }, o.log);
        unreadable += f.unreadable;
        if (read.from < from) from = read.from;
        stored = { from, to: range.to };
      }
      // A gap leaves the facts of its days short: like unreadable rows, it keeps the derive from removing stored facts.
      // A gap does not stop the derive from zeroing the window: the failed part returned nothing, and a read with a gap
      // removes no stored record (no kind is complete), so its facts are rebuilt from the records stored for it. Zeroing then
      // removes only facts whose records were replaced (an open Railway day read again per environment).
      // Spans waiting for their next try stay visible as gaps until a read covers them cleanly.
      const waiting = await settleGapRetries(o, retries, chunks, gaps);
      // A derive-version rebuild in progress: the days below where it got to keep the earlier version's facts until it gets there.
      const floor = await rebuildLower(o, k);
      if (floor && floor > from) o.log({ event: "derive_held_for_rebuild", connector: k.id, from, floor, reason: "days below where the derive-version rebuild got to keep their stored facts until the rebuild reaches them" });
      const d = await deriveAndStore(o, k, { from, to: today }, unreadable, floor);
      gaps.push(...waiting, ...d.gaps);
      // A time-budget gap first, so the run's gap line says the read is not done (due: read on at the next collect).
      const gapLine = gapText([...gaps.filter((g) => g.what === BUDGET_GAP), ...gaps.filter((g) => g.what !== BUDGET_GAP)]);
      await finishRun(o.db, runId, true, d.facts + d.paymentEvents + d.cards, d.unparsed, d.facts_written.newestDay, null, gapLine);
      if (gapLine) o.log({ event: "source_read_gaps", connector: k.id, gaps: gaps.length, from: gapFrom, detail: gapLine, reason: "parts of the read failed; the rest is stored, and the next run reads from the first gap again" });
      o.log({ event: "source_read", connector: k.id, mode: plan.mode, from, to: today, ranges: plan.ranges.length, backfill: plan.mode !== "incremental", ...d.facts_written, held: d.held, held_removed: d.held_removed, paymentEvents: d.paymentEvents, cards: d.cards, unparsed: d.unparsed, unreadable: d.unreadable, ...(gaps.length ? { gaps: gaps.length } : {}), duration_ms: Date.now() - started });
      out.push({ connector: k.id, state: "ok", facts: d.facts, revised: d.facts_written.revised, ...(coverage.length ? {} : { firstRead: true }), ...(gaps.length ? { gaps: gaps.length } : {}) });
    } catch (e) {
      const err = safeError(e);
      // Chunks already stored are derived now, so their facts are there; the next run reads on from their high-water mark.
      if (stored) {
        let held = false;
        try {
          const floor = await rebuildLower(o, k);
          // All of it below where a rebuild in progress got to: those days keep their stored facts.
          held = floor != null && stored.to < floor;
          if (held) throw new Error(`the days read are below the rebuild in progress (from ${floor})`);
          const d = await deriveAndStore(o, k, stored, unreadable, floor);
          o.log({ event: "source_read_partial", connector: k.id, mode: plan.mode, from: stored.from, to: stored.to, ...d.facts_written, reason: "the read failed after these days were stored; the next run reads on from them" });
        } catch (de) {
          if (!held) vendorFailed = false; // the derive failed too: highwater's own failure
          o.log({ event: "source_partial_derive_failed", connector: k.id, from: stored.from, to: stored.to, ...errorFields(de) });
        }
      }
      await finishRun(o.db, runId, false, 0, 0, null, err);
      o.log({ event: "source_failed", connector: k.id, mode: plan.mode, from, to: today, backfill: plan.mode !== "incremental", ...errorFields(e), duration_ms: Date.now() - started });
      out.push({ connector: k.id, state: "failed", reason: err, ...(vendorFailed ? { vendorFailed } : {}) });
    } finally {
      readCache.clear();
      budget.spent.set(k.id, readClock.now() - readStart);
    }
  };
  // A connector whose derive books from the card charges to its service (serviceChargesOf: LangSmith's months before
  // its plan) rebuilds after every connector's turn, so the card sources read in this run have stored their charges:
  // otherwise a month whose charge this run reads would be booked with no dollars until its next rebuild.
  const later: [ConnectorConfig, SourceResult][] = [];
  for (const k of serviceOrder(o.config.connectors, runs)) {
    await one(k);
    const read = out.find((s) => s.connector === k.id);
    if (!read) continue;
    if (k.connector.serviceChargesOf) later.push([k, read]);
    else await rebuildNewDerive(o, k, read, budget);
  }
  for (const [k, read] of later) await rebuildNewDerive(o, k, read, budget);
  return out;
}

/**
 * What one posted notice is, for remembering which channels already got it. Only "opened" and "raised" are posted
 * (notices.ts: "closed" goes to the digest), and they share the level: a retried "opened" may come back as "raised".
 */
function deliveryKey(p: PlannedAlert): string {
  return `${deliveryPrefix(p.row.alertKey)}level-${p.row.peakLevel}`;
}

const deliveryPrefix = (alertKey: string) => `posted#${alertKey}#`;

/** One per local day a digest went out (`dry-` before it for a dry run's): `digest#<local date>`. */
const DIGEST_PREFIX = "digest#";

/**
 * A day's digest is out (or the go-live summary stood in for it). The marker keeps the run's time, the `since` of the
 * next digest (lastDigestAt), on the same clock as each alert's noticed time (alert-store.ts markNoticed). `at` is
 * the run's time unless the caller says otherwise.
 */
async function putDigestMarker(o: CollectOptions, name: string, at: Date = o.now): Promise<void> {
  await o.db.query("insert into marker (name, created_at) values ($1, $2) on conflict do nothing", [name, at]);
}

/** When the previous digest (live, or dry: by `prefix`) went out, or null before the first. */
async function lastDigestAt(o: CollectOptions, prefix: string): Promise<Date | null> {
  return (await o.db.query<{ at: Date | null }>("select max(created_at) as at from marker where starts_with(name, $1)", [prefix])).rows[0]?.at ?? null;
}

/** Set once the first live run has posted its go-live summary. */
const LIVE_MARKER = "live#started";
/** One per alert that was already open at go-live: the go-live summary covered it, so it never posts "opened". */
const GO_LIVE_PREFIX = "golive#";
const goLiveMarker = (alertKey: string) => `${GO_LIVE_PREFIX}${alertKey}#`;
/** One per alert a new source's history opened (after go-live): recorded quietly, it never posts "opened". */
const NEW_SOURCE_PREFIX = "newsource#";
const newSourceMarker = (alertKey: string) => `${NEW_SOURCE_PREFIX}${alertKey}#`;

/**
 * Which scopes the sources read for the first time in this run feed: the services their facts land on, those services'
 * categories, and the company total. Before go-live every source is new and the go-live summary covers them: none.
 */
async function newSourceScopes(o: CollectOptions, sources: SourceResult[], goLive: boolean): Promise<((s: Scope) => boolean) | undefined> {
  const fresh = goLive ? [] : sources.filter((s) => s.state === "ok" && s.firstRead).map((s) => s.connector);
  if (!fresh.length) return undefined;
  const rows = (await o.db.query<{ service_id: string }>("select distinct service_id from spend_fact where connector = any($1)", [fresh])).rows;
  const services = new Set(rows.map((r) => r.service_id));
  const categories = new Set(o.config.services.filter((s) => services.has(s.id)).map((s) => s.category));
  o.log({ event: "new_source_quiet", connectors: fresh, services: [...services].sort(), categories: [...categories].sort() });
  if (!services.size) return undefined;
  return (s) => (s.level === "company" ? true : s.level === "category" ? categories.has(s.category ?? "") : services.has(s.service ?? ""));
}

/**
 * An alert's close is stored: forget which channels got its notices. A condition that comes back on the
 * same local day reuses the key, and old markers would swallow its OPENED or RAISED as "already sent".
 */
async function forgetDeliveries(o: CollectOptions, row: AlertRow): Promise<void> {
  const n = (await deleteMarkers(o.db, deliveryPrefix(row.alertKey))) + (await deleteMarkers(o.db, goLiveMarker(row.alertKey))) + (await deleteMarkers(o.db, newSourceMarker(row.alertKey)));
  if (n) o.log({ event: "delivery_markers_cleared", id: row.id, key: row.alertKey, markers: n });
}

/**
 * Post to the channels that have not had this message yet. Each channel that takes it is remembered, so a
 * retry next run goes only to the channels that failed.
 */
async function deliver(o: CollectOptions, key: string, channels: string[], text: string): Promise<PostResult> {
  const pending: string[] = [];
  const already: string[] = [];
  for (const ch of channels) ((await getMarker(o.db, `${key}#${ch}`)) ? already : pending).push(ch);
  const res = pending.length ? await o.outputs.post(pending, text) : { delivered: [], failed: [] };
  for (const ch of res.delivered) await putMarker(o.db, `${key}#${ch}`);
  return { delivered: [...already, ...res.delivered], failed: res.failed };
}

/** Marker of a connector's derive version (ConnectorDescription.deriveVersion) whose whole raw coverage was rebuilt. */
const deriveVersionMarker = (id: string, v: number) => `derive-version#${id}#${v}`;
/** Marker of one failed try at that rebuild (`#<try>`), counted so a rebuild that keeps failing is given up. */
const deriveVersionFailedPrefix = (id: string, v: number) => `derive-version-failed#${id}#${v}#`;
/** Marker of a rebuild that kept `#<n>` months for records a later read stores: it waits, and is not a failed try. */
const deriveVersionWaitingPrefix = (id: string, v: number) => `derive-version-waiting#${id}#${v}#`;
/**
 * Marker of a rebuild pass that stopped at its time budget: `#<first day rebuilt>#<kept so far>#<unreadable so far>`.
 * The next run rebuilds the days below that day.
 */
const deriveVersionProgressPrefix = (id: string, v: number) => `derive-version-progress#${id}#${v}#`;
/** Where a connector's derive-version rebuild in progress got to (the first day rebuilt), if one is in progress. */
async function rebuildLower(o: CollectOptions, k: ConnectorConfig): Promise<string | undefined> {
  const v = k.connector.describe.deriveVersion;
  if (!v || (await getMarker(o.db, deriveVersionMarker(k.id, v)))) return undefined;
  const prefix = deriveVersionProgressPrefix(k.id, v);
  return (await markerNames(o.db, prefix))[0]?.slice(prefix.length).split("#")[0] || undefined;
}

/** A derive-version rebuild is not done for some enabled connector (the collect keeps a share of its budget for it). */
async function rebuildsPending(o: CollectOptions): Promise<boolean> {
  for (const k of o.config.connectors) {
    const v = k.connector.describe.deriveVersion;
    if (v && k.enabled && rawPair(k.connector) && (!o.only || o.only.includes(k.id)) && !(await getMarker(o.db, deriveVersionMarker(k.id, v)))) return true;
  }
  return false;
}

/** Tries at a connector's rebuild, one per run, before it is given up. */
export const DERIVE_REBUILD_TRIES = 3;

/**
 * A connector whose derive produces something new from records already stored (its deriveVersion went up): rebuild its
 * whole raw coverage once, from the raw store alone (no vendor call), then remember the version. One connector's failed
 * rebuild is logged (derive_version_rebuild_failed) and never stops the others or the run's alerts, digest and Notion;
 * the next run tries again, and after DERIVE_REBUILD_TRIES failed runs it is given up (derive_version_rebuild_abandoned,
 * the version marked done): it does not retry forever. The next reads still re-derive their own days.
 *
 * It runs right after the connector's turn in the collect (collectSources), with what is left of the connector's time
 * budget after its read (READ_BUDGET_MS, within the collect's): it rebuilds newest first, a bounded step at a time
 * (derive.ts rebuildWithin), and stops at the budget. The first day it rebuilt is remembered (one marker, replaced in one
 * statement: derive_version_rebuild_progress), and the next run, read or not, goes on below it; reads meanwhile book no
 * day below it. A step ends on a day the stored and the new totals agree on when one comes within its bound.
 *
 * A pass starts only in a run that read its connector: the records a new derive needs (e.g. LangSmith's billed meters)
 * are stored by reads, so a run between reads would only use a try. A pass that kept stored facts for months whose
 * records are not stored yet waits for the next read while each read stores more of them (fewer kept than the last
 * time: not a failed try); one that keeps as many as before, or has unreadable rows, is a failed try.
 */
async function rebuildNewDerive(o: CollectOptions, k: ConnectorConfig, read: SourceResult, budget: Budget): Promise<void> {
  const v = k.connector.describe.deriveVersion;
  if (!v || !k.enabled || !rawPair(k.connector) || (await getMarker(o.db, deriveVersionMarker(k.id, v)))) return;
  const progressPrefix = deriveVersionProgressPrefix(k.id, v);
  const [lower, keptBefore, unreadableBefore] = ((await markerNames(o.db, progressPrefix))[0]?.slice(progressPrefix.length).split("#") ?? []) as (string | undefined)[];
  if (!lower && read.state !== "ok") return;
  // A pass this read starts takes its first step whatever the collect's budget: the read has just booked its days with
  // the new derive beside the earlier version's facts, and that step books the periods they cut. A pass in progress
  // (the read books nothing below where it got to) waits for the next collect when the budget is used.
  if (lower && readClock.now() >= budget.deadline) {
    o.log({ event: "derive_version_rebuild_deferred", connector: k.id, version: v, below: lower ?? null, reason: "the collect's time budget is used: the rebuild goes on at the next collect" });
    return;
  }
  const deadline = Math.min(readClock.now() + Math.max(0, (o.readBudgetMs ?? READ_BUDGET_MS) - (budget.spent.get(k.id) ?? 0)), budget.deadline);
  const t0 = Date.now();
  try {
    let kept = Number(keptBefore) || 0;
    let unreadable = Number(unreadableBefore) || 0;
    const p = await rebuildWithin(o, k, {
      deadline,
      below: lower,
      onStep: async (day, step) => {
        kept += step.kept;
        unreadable += step.unreadable;
        await replaceMarkers(o.db, progressPrefix, `${progressPrefix}${day}#${kept}#${unreadable}`);
      },
    });
    // Days the rebuild had no dollars for are shown on the connector's latest run, as its own gaps are.
    if (p.gaps.length) await appendRunGaps(o.db, k.id, gapText(p.gaps)!);
    if (!p.done) {
      o.log({ event: "derive_version_rebuild_progress", connector: k.id, version: v, from: p.lower, steps: p.steps, facts: p.facts, revised: p.revised, removed: p.removed, reason: "the connector's time budget is used: the days from `from` on are rebuilt, and the next run rebuilds the days before it", ms: Date.now() - t0 });
      return;
    }
    // The pass is done: the next pass (after a read, if this one waits) starts from the top again.
    await deleteMarkers(o.db, progressPrefix);
    const r = { kept, unreadable };
    if (r.kept && !r.unreadable) {
      const prefix = deriveVersionWaitingPrefix(k.id, v);
      const before = (await markerNames(o.db, prefix)).map((n) => Number(n.slice(prefix.length))).filter(Number.isFinite);
      if (r.kept < Math.min(Infinity, ...before)) {
        await putMarker(o.db, `${prefix}${r.kept}`);
        o.log({ event: "derive_version_rebuild_waiting", connector: k.id, version: v, kept: r.kept, reason: "stored facts kept for months whose records later reads store: the rebuild runs again after the next read", ms: Date.now() - t0 });
        return;
      }
    }
    if (r.unreadable || r.kept) throw new Error(`rebuild incomplete: ${r.unreadable} rows unreadable, ${r.kept} day ranges not bookable yet; their stored facts stay`);
    await putMarker(o.db, deriveVersionMarker(k.id, v));
    o.log({ event: "derive_version_rebuilt", connector: k.id, version: v, state: p.lower ? "ok" : "skipped", ranges: p.ranges, steps: p.steps, facts: p.facts, revised: p.revised, removed: p.removed, ms: Date.now() - t0 });
  } catch (e) {
    const tries = (await markerNames(o.db, deriveVersionFailedPrefix(k.id, v))).length + 1;
    await putMarker(o.db, `${deriveVersionFailedPrefix(k.id, v)}${tries}`);
    o.log({ event: "derive_version_rebuild_failed", connector: k.id, version: v, try: tries, of: DERIVE_REBUILD_TRIES, ...errorFields(e), ms: Date.now() - t0 });
    if (tries >= DERIVE_REBUILD_TRIES) {
      await putMarker(o.db, deriveVersionMarker(k.id, v));
      await deleteMarkers(o.db, progressPrefix);
      o.log({ event: "derive_version_rebuild_abandoned", connector: k.id, version: v, tries });
    }
  }
}

/** "Paying an account we can't see" (spend/unseen.ts): reads the card charges and account payments it judges; logs what each vendor showed. */
async function unseenConditions(o: CollectOptions, today: string): Promise<Condition[]> {
  const connected = connectedServices(o.config);
  const ids = connected.filter((s) => s.payments).map((s) => s.service);
  const [charges, payments] = await Promise.all([loadCardCharges(o.db, ids), loadAccountPayments(o.db, ids)]);
  const months = new Map<string, MonthTotal[]>();
  for (const s of connected) if (s.payments?.kind === "monthly") months.set(s.service, await loadMonthTotals(o.db, s.connector, s.service));
  const r = unseenAccountConditions({ config: o.config, charges, payments, months, today });
  for (const x of r.results) o.log({ event: "unseen_account_checked", ...x });
  o.log({ event: "unseen_account_evaluated", services: connected.length, checked: r.results.filter((x) => x.state === "checked").length, open: r.conditions.length, scopes: r.conditions.map((c) => c.scope.key) });
  return r.conditions;
}

/** The digest lines from the digestLines hook; none when it is not set or fails (logged as `digest_lines_failed`). */
async function extraDigestLines(o: CollectOptions): Promise<string[]> {
  if (!o.digestLines) return [];
  try {
    return await o.digestLines();
  } catch (e) {
    o.log({ event: "digest_lines_failed", error: safeError(e), ...errorDetail(e) });
    return [];
  }
}

/**
 * The digest's chart for `channel`, as a PNG to upload: the dashboard's daily spend chart (outputs/chart.ts), when
 * outputs.digest.chart is on and the outputs can upload (a bot token is set; the channel is found when uploading).
 * Otherwise no file: the digest goes as text. `failed`: the chart is on and could be sent, but it could not be drawn.
 * Logs `digest_chart`, or `digest_chart_skipped` with the reason (and the error, when it failed).
 */
async function digestChart(o: CollectOptions, channel: string, localDate: string): Promise<{ file: UploadFile | null; failed: boolean }> {
  if (!o.config.outputs.digest.chart) return { file: null, failed: false };
  if (!o.outputs.canUpload(channel)) {
    o.log({ event: "digest_chart_skipped", channel, reason: "no bot token: posted as text" });
    return { file: null, failed: false };
  }
  const t0 = Date.now();
  try {
    const c = await readDigestChart(o.config, o.db, o.now);
    const bytes = await renderPng(digestChartSvg(c));
    o.log({ event: "digest_chart", channel, from: c.from, to: c.to, series: c.chart.keys.length, bytes: bytes.length, ms: Date.now() - t0 });
    return { file: { name: `spend-${localDate}.png`, title: `Daily spend by service, ${dayRange(c.from, c.to)}`, bytes }, failed: false };
  } catch (e) {
    o.log({ event: "digest_chart_skipped", channel, reason: "chart failed: posted as text", ...errorFields(e), ...errorDetail(e) });
    return { file: null, failed: true };
  }
}

/** One collector run: read due sources, store facts, run the checks, tell people, keep Notion current. */
export async function collectOnce(o: CollectOptions): Promise<CollectSummary> {
  const { config, db, now, log } = o;
  const tz = config.org.time_zone;
  // Vendor billing days are UTC days for every built-in connector.
  const today = isoDay(now);
  const local = localParts(now, tz);
  const localDayOf = (d: Date) => localParts(d, tz).date;

  await syncRegistry(db, config, log);
  const cap = o.collectBudgetMs ?? COLLECT_BUDGET_MS;
  const start = readClock.now();
  const reserve = (await rebuildsPending(o)) ? cap * REBUILD_RESERVE_SHARE : 0;
  const budget: Budget = { deadline: start + cap, readDeadline: start + cap - reserve, spent: new Map() };
  const sources = await collectSources(o, today, budget);

  // Evaluate on the spike lookback plus two months of stored facts. History start is the oldest fact ever (for "new spender").
  const lookFrom = addDays(today, -(config.checks.spike.lookback_days + 62));
  const historyStart = (await db.query<{ d: string | null }>("select min(day)::text as d from spend_fact")).rows[0]?.d ?? today;
  // Card charges of arrears connectors beyond the usage they pay (plan, seats) count too (spend/uncovered.ts).
  const [services, contributors, storedFacts, uncovered] = await Promise.all([loadServices(db), loadContributors(db), loadFacts(db, lookFrom), loadUncovered(db, arrearsConnectors(config), lookFrom)]);
  const facts = uncovered.length ? [...storedFacts, ...uncovered] : storedFacts;
  const set = buildSeries(config, services, contributors, facts, today);
  set.first = historyStart;

  const existing = await loadAlerts(db);
  const before = new Map(existing.map((r) => [r.alertKey, r]));
  // Open trend alerts keep being checked even outside the top N, so they close by their own data (A4).
  const episodes = evaluateTrends({ config, set, today, actions: actionsFrom(existing), keep: openScopeKeys(existing) });
  const runs = await lastRuns(db);
  const conditions = [
    ...(config.checks.payment.enabled ? paymentConditions(await loadPaymentEvents(db, new Date(now.getTime() - Math.max(14, config.checks.payment.decline_repeat_days + 7) * DAY_MS)), now, config.checks.payment) : []),
    ...cardConditions(await loadCards(db), config, now),
    ...staleConditions(config, runs, now),
    ...(config.checks.unseen_account.enabled ? await unseenConditions(o, today) : []),
  ];
  // Until the first live run has posted its go-live summary, the summary stands in for an "opened" notice for
  // each alert already open (found by dry runs and the history backfill); those alerts stay quiet after it, and
  // alerts that open later post. Dry runs log the same summary, so their log previews the first live run.
  const goLive = !(await getMarker(db, LIVE_MARKER));
  const quiet = new Set(
    goLive
      ? existing.filter((r) => isOpen(r.state) && r.sentLevel === Level.OK).map((r) => r.alertKey)
      : (await markerNames(db, GO_LIVE_PREFIX)).map((m) => m.slice(GO_LIVE_PREFIX.length, -1)),
  );
  if (goLive) log({ event: "go_live_decision", live: o.outputs.live, quiet: quiet.size });
  const newSource = await newSourceScopes(o, sources, goLive);
  const quietNewSource = new Set((await markerNames(db, NEW_SOURCE_PREFIX)).map((m) => m.slice(NEW_SOURCE_PREFIX.length, -1)));
  // Each open payment alert's own event, whatever its age and whether or not payment checks run: its close reason.
  const alertEvents = await loadPaymentEventsByScope(db, existing.filter((r) => r.check === "payment_failed" && isOpen(r.state)).map((r) => r.scopeKey));
  const plan = planAlerts({ existing, episodes, conditions, todayVendor: today, todayLocal: local.date, notifyWindowDays: config.alerts.notify_window_days, localDayOf, quiet, newSource, quietNewSource, trendScope: (k) => trendScope(set, k, log), paymentEvent: (r) => paymentAlertEvent(r, alertEvents, log), paymentChecks: config.checks.payment.enabled });

  const ctx: MessageContext = { config, set, todayVendor: today, now };
  let notices = 0;
  let failedPosts = 0;
  let unrouted = 0;
  /** The row as stored after this run, by alert key (a close waiting on its notice is stored still open). */
  const stored = new Map<string, AlertRow>();
  /** A live go-live summary not delivered yet: that day's digest waits for it. */
  let goLivePending = goLive && o.outputs.live;
  if (goLive) {
    const open = plan.filter((p) => quiet.has(p.row.alertKey) && isOpen(p.row.state)).map((p) => p.row);
    const channels = config.alerts.default_route ? [config.alerts.default_route] : [];
    const res = channels.length ? await o.outputs.post(channels, formatGoLive(ctx, open)) : { delivered: [], failed: [] };
    if (!o.outputs.live) {
      log({ event: "go_live_preview", channels, open: open.length });
    } else if (res.failed.length) {
      failedPosts++;
      log({ event: "go_live_post_failed", open: open.length, error: res.failed[0].error });
    } else {
      for (const r of open) await putMarker(db, goLiveMarker(r.alertKey));
      // The summary is the day's one message: the digest starts the next day. The summary lists only the alerts already
      // open, so its marker is just before this run: what this run notices for the digest (markNoticed below, at `now`)
      // is listed by the next digest.
      await putDigestMarker(o, `${DIGEST_PREFIX}${local.date}`, new Date(now.getTime() - 1));
      await putMarker(db, LIVE_MARKER);
      goLivePending = false;
      if (channels.length) log({ event: "go_live_posted", channels: res.delivered, open: open.length });
      else log({ event: "go_live_not_sent", reason: "no default route", open: open.length });
    }
  }
  for (const p of plan) {
    const prev = before.get(p.row.alertKey);
    // A notice that goes to the digest only has no route: it is not posted, and a close is stored now.
    const posting = p.notice ? noticePosting(p) : null;
    const route = p.notice && posting === "post" ? alertRoute(config, p, set) : null;
    // Every row is stored as planned, a close too: its CLOSED notice is digest-only (notices.ts), never held for a post.
    const id = await saveAlert(db, p.row);
    p.row.id = id;
    if (p.quietNewSource) await putMarker(db, newSourceMarker(p.row.alertKey));
    // The digest after this run lists it (messages.ts digestNoticeLines).
    if (posting === "digest") await markNoticed(db, id, now);
    stored.set(p.row.alertKey, p.row);
    if (p.from !== p.row.state || p.notice) {
      log({ event: "alert_transition", id, key: p.row.alertKey, from: p.from, to: p.row.state, notice: p.notice, reason: p.reason });
    }
    if (prev && isOpen(prev.state) && !isOpen(p.row.state)) await forgetDeliveries(o, p.row);
    if (p.notice && posting !== "post") log({ event: "alert_not_posted", alert: p.row.alertKey, notice: p.notice, reason: "digest only" });
    if (!p.notice || !route) continue;
    notices++;
    const text = formatAlert(p, ctx, route);
    if (!o.outputs.live) {
      await o.outputs.post(route.channels, text);
      continue;
    }
    if (!route.channels.length) {
      unrouted++;
      log({ event: "alert_not_sent", alert: p.row.alertKey, notice: p.notice, reason: "no channel" });
      continue;
    }
    const res = await deliver(o, deliveryKey(p), route.channels, text);
    if (res.failed.length) {
      failedPosts++;
      log({ event: "alert_post_failed", alert: p.row.alertKey, notice: p.notice, delivered: res.delivered, failed: res.failed.map((f) => f.channel), error: res.failed[0].error });
      continue;
    }
    await markSent(db, id, p.row.peakLevel, local.date, now);
    log({ event: "alert_sent", alert: p.row.alertKey, notice: p.notice, channels: res.delivered });
  }
  const open = [...stored.values()].filter((r) => isOpen(r.state)).length;
  log({ event: "alerts_evaluated", episodes: episodes.length, conditions: conditions.length, open, notices, failedPosts, unrouted });

  // Morning digest, once per local day.
  let digest = false;
  const digestMarker = `${o.outputs.live ? "" : "dry-"}${DIGEST_PREFIX}${local.date}`;
  let digestText: string | null = null;
  const anyRead = sources.some((s) => s.state === "ok") || [...runs.values()].some((r) => r.lastOkAt);
  if (anyRead && !goLivePending && reachedLocal(now, tz, config.outputs.digest.time) && !(await getMarker(db, digestMarker))) {
    const since = await lastDigestAt(o, `${o.outputs.live ? "" : "dry-"}${DIGEST_PREFIX}`);
    const input: DigestInput = { ctx, alerts: await loadAlerts(db), runs, localDate: local.date, extra: await extraDigestLines(o), since };
    const text = formatDigest(input);
    digestText = text;
    const channels = config.alerts.default_route ? [config.alerts.default_route] : [];
    const drawn = channels.length ? await digestChart(o, channels[0], local.date) : { file: null, failed: false };
    // With the chart: one upload, the chart and a short text. If Slack refused the upload, the text digest goes
    // instead. If the upload failed with no answer, Slack may have posted it: nothing more goes, so the channel never
    // gets the digest twice.
    let sentChart = false;
    let chartFailed = drawn.failed;
    let unsure: string | null = null;
    const send = async (): Promise<PostResult> => {
      if (!drawn.file) return o.outputs.post(channels, text);
      const up = await o.outputs.upload(channels[0], drawn.file, text);
      sentChart = up.failed.length === 0;
      if (sentChart) return up;
      chartFailed = true;
      if (up.failed.some((f) => f.maybeDelivered)) {
        unsure = up.failed[0].error;
        log({ event: "digest_chart_failed", error: unsure, fallback: "none", reason: "Slack may have posted it: the text digest is not sent as well" });
        return up;
      }
      log({ event: "digest_chart_failed", error: up.failed[0].error, fallback: "text" });
      return o.outputs.post(channels, text);
    };
    if (!o.outputs.live) {
      await send();
      await putDigestMarker(o, digestMarker);
    } else if (!channels.length) {
      log({ event: "digest_not_sent", reason: "no default route" });
    } else {
      const res = await send();
      if (unsure) {
        // Marked, so later runs today do not post it again; a failed post, so the heartbeat shows the run degraded.
        failedPosts++;
        await putDigestMarker(o, digestMarker);
        log({ event: "digest_post_unsure", channels, error: unsure });
      } else if (res.failed.length) {
        failedPosts++;
        log({ event: "digest_post_failed", error: res.failed[0].error });
      } else {
        await putDigestMarker(o, digestMarker);
        digest = true;
        // The text went in the chart's place: the digest is out, but not as configured.
        if (chartFailed) failedPosts++;
        log({ event: "digest_posted", channels: res.delivered, chart: sentChart, ...(chartFailed ? { chart_failed: true } : {}) });
      }
    }
  }

  // The finance reviewers' private digest of personal-looking charges: a DM to each reviewer, never a channel or Notion.
  if (anyRead) {
    try {
      const flags = await sendFlagDigest({ config, db, env: o.env, now, live: o.outputs.live, fetchImpl: o.fetchImpl, log, dashboard: dashboardLink(config) });
      if (flags.failed) failedPosts++;
    } catch (e) {
      failedPosts++;
      log({ event: "flag_digest_failed", error: safeError(e), ...errorDetail(e) });
    }
  }

  const notion = await writeNotion(o, plan, stored, ctx, digestText, set, runs, local.date);
  if (notion.warnFailed) failedPosts++;

  // The heartbeat is the dead-man switch: a source that stays broken must stop it, even when another source read. A
  // vendor's passing failure does not: it counts from when the stale-source check opens (at once for a source with no
  // good read ever). highwater's own failure (config, storage, derive) always counts.
  const stale = new Set(conditions.filter((c) => c.check === "stale_source").map((c) => c.scope.key));
  // A source that reads but brings no new day (freshness.ts noDataSince) counts like a stale one, read in this run or not.
  const noNewDay = new Set(conditions.filter((c) => c.evidence.noDataSince).map((c) => c.scope.key));
  const faults = sources.filter((s) => (s.state === "failed" ? !s.vendorFailed || stale.has(`source:${s.connector}`) : noNewDay.has(`source:${s.connector}`)));
  const good = failedPosts === 0 && !faults.length && (sources.some((s) => s.state === "ok") || [...runs.values()].some((r) => r.lastOkAt));
  // The exit code is for what the stale-source alert does not say already: a host reports each exit 1 as a crash.
  const alertedOnly = failedPosts === 0 && unrouted === 0 && faults.every((s) => s.state !== "failed" || (s.vendorFailed && runs.get(s.connector)?.lastOkAt));
  return { good, exitCode: good || (faults.length > 0 && alertedOnly) ? 0 : 1, sources, alerts: { open, notices, failedPosts, unrouted }, digest, notion: notion.state };
}

/** The collector's Notion failure streak (the runway monitor's history writes keep their own, "notion"). */
const NOTION_SOURCE = "collect-notion";

/**
 * Notion never blocks Slack. From the third failed run in a row it posts one WARN (dedupe.ts recordFailure);
 * if that post fails, the next failed run tries again. A good write ends the streak.
 */
async function writeNotion(
  o: CollectOptions,
  plan: PlannedAlert[],
  stored: Map<string, AlertRow>,
  ctx: MessageContext,
  digestText: string | null,
  set: SeriesSet,
  runs: Map<string, RunInfo>,
  localDate: string,
): Promise<{ state: CollectSummary["notion"]; warnFailed: boolean }> {
  const n = o.config.outputs.notion;
  if (!o.notion || (!n.alerts_database_id && !n.spend_page_id && !Object.keys(n.service_pages).length)) {
    o.log({ event: "notion_skipped", reason: o.notion ? "nothing configured" : "no client (dry run or no token)" });
    return { state: "skipped", warnFailed: false };
  }
  const state = new KvState(pgKv(o.db), () => o.now);
  // Notion shows dates on the local calendar; vendor days are UTC buckets (local-day.ts).
  const shown = localDays(o.config.org.time_zone, localDate);
  try {
    if (n.alerts_database_id) {
      // Open alerts, any alert that had a notice in this run, and any alert this run closed, as stored. A close with no
      // notice (a quiet close: alerts.ts QUIET_CLOSES, one never announced, or a person's decision) must say Closed too.
      const rows = plan
        .map((p) => ({ p, row: stored.get(p.row.alertKey) ?? p.row }))
        .filter(({ p, row }) => isOpen(row.state) || p.notice || (p.from != null && isOpen(p.from)))
        .map(({ row }) => ({ alert: row, summary: alertSummary(row), link: alertLink(o.config, row) }));
      const res = await upsertAlerts(o.notion, n.alerts_database_id, rows, (a, theirs) => reconcileHuman(theirs, a).overwrite, shown, o.log);
      let human = 0;
      for (const { alert } of rows) {
        if (alert.id == null) continue;
        const pid = res.pageIds.get(alert.alertKey);
        if (pid && pid !== alert.notionPageId) await setNotionPageId(o.db, alert.id, pid);
        if (!res.notionState.has(alert.alertKey)) continue;
        const d = reconcileHuman(res.notionState.get(alert.alertKey) ?? null, alert);
        if (!d.record) continue;
        if (!(await recordAction(o.db, alert.id, d.record, localDate, "notion"))) {
          o.log({ event: "alert_action_ignored", id: alert.id, key: alert.alertKey, state: alert.state, requested: d.record, by: "notion" });
          continue;
        }
        human++;
        o.log({ event: "alert_transition", id: alert.id, key: alert.alertKey, from: alert.state, to: d.record, notice: null, reason: "a person set State in Notion" });
      }
      o.log({ event: "notion_alerts_upserted", rows: rows.length, created: res.created, updated: res.updated, human });
    }
    if (n.spend_page_id && digestText) await rewritePage(o.notion, n.spend_page_id, `# Spend summary\n${digestText}`, o.log);
    if (digestText) {
      for (const [service, pageId] of Object.entries(n.service_pages)) {
        const x = set.all.get(`service:${service}`);
        const open = plan.filter((p) => isOpen(stored.get(p.row.alertKey)?.state ?? p.row.state) && p.episode?.scope.service === service);
        const worst = open.reduce((m, p) => Math.max(m, p.row.level), 0);
        const conn = o.config.services.find((s) => s.id === service)?.primary_connector;
        const newest = conn ? runs.get(conn)?.newestDay : null;
        await updateServiceRow(o.notion, pageId, { mtd: x ? monthToDate(x.series, ctx.todayVendor) : 0, status: worst ? LEVEL_NAMES[worst as 1 | 2 | 3] : "OK", lastData: newest ? shown(newest) : null });
      }
      o.log({ event: "notion_service_rows_updated", rows: Object.keys(n.service_pages).length });
    }
    await clearFailures(state, NOTION_SOURCE);
    return { state: "written", warnFailed: false };
  } catch (e) {
    const { consecutive: count, warnDue } = await recordFailure(state, NOTION_SOURCE);
    o.log({ event: "notion_failed", consecutive: count, warn_due: warnDue, ...errorFields(e) });
    if (!warnDue) return { state: "failed", warnFailed: false };
    const channels = o.config.alerts.default_route ? [o.config.alerts.default_route] : [];
    if (!channels.length) {
      o.log({ event: "notion_warn_not_sent", reason: "no default route", consecutive: count });
      return { state: "failed", warnFailed: false };
    }
    const res = await o.outputs.post(channels, `*WARN*: Notion writes failed ${count} runs in a row (${safeError(e)}). Slack alerts still work.`);
    if (res.failed.length || !o.outputs.live) {
      if (res.failed.length) o.log({ event: "notion_warn_post_failed", consecutive: count, error: res.failed[0].error });
      return { state: "failed", warnFailed: res.failed.length > 0 };
    }
    await markFailureWarned(state, NOTION_SOURCE);
    o.log({ event: "notion_warn_posted", consecutive: count, channels: res.delivered });
    return { state: "failed", warnFailed: false };
  }
}
