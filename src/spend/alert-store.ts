import type { Db } from "../db.ts";
import type { LevelValue } from "../types.ts";
import type { AlertRow, AlertState } from "./alerts.ts";

/** The alert table. Persistence only: alerts.ts decides what each row should be. */

interface DbAlert {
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

const toRow = (x: DbAlert): AlertRow => ({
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
});

export async function loadAlerts(db: Db): Promise<AlertRow[]> {
  const r = await db.query<DbAlert>("select * from alert");
  return r.rows.map(toRow);
}

/**
 * Alerts still open or acknowledged, plus those closed on or after `closedSince`: worst and newest
 * first, at most `limit` rows. Read-only (the dashboard).
 */
export async function loadRecentAlerts(db: Db, closedSince: string, limit: number): Promise<AlertRow[]> {
  const r = await db.query<DbAlert>(
    `select * from alert where state in ('open', 'acknowledged') or closed_on >= $1
     order by (state in ('open', 'acknowledged')) desc, level desc, last_flagged_on desc, id desc limit $2`,
    [closedSince, limit],
  );
  return r.rows.map(toRow);
}

/**
 * Insert or update one alert. `sent_level` and `last_sent_day` are written only by markSent, so a saved
 * plan can never claim an announcement that did not happen; `noticed_at` only by markNoticed.
 */
export async function saveAlert(db: Db, r: AlertRow): Promise<number> {
  const res = await db.query<{ id: number }>(
    `insert into alert (alert_key, check_name, scope_key, scope_label, level, peak_level, state, opened_on, last_flagged_on,
       closed_on, close_reason, action_on, action_by, evidence, owner, notion_page_id, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now())
     on conflict (alert_key) do update set scope_label = excluded.scope_label, level = excluded.level, peak_level = excluded.peak_level,
       state = excluded.state, last_flagged_on = excluded.last_flagged_on, closed_on = excluded.closed_on,
       close_reason = excluded.close_reason, action_on = excluded.action_on, action_by = excluded.action_by, evidence = excluded.evidence,
       owner = excluded.owner, notion_page_id = coalesce(excluded.notion_page_id, alert.notion_page_id), updated_at = now()
     returning id`,
    [r.alertKey, r.check, r.scopeKey, r.scopeLabel, r.level, r.peakLevel, r.state, r.openedOn, r.lastFlaggedOn, r.closedOn, r.closeReason, r.actionOn, r.actionBy, JSON.stringify(r.evidence), r.owner, r.notionPageId],
  );
  return res.rows[0].id;
}

/**
 * A run planned a notice for this alert that the daily digest carries (notices.ts noticePosting "digest"): the digest
 * after that run lists it (messages.ts digestNoticeLines). Only this writes noticed_at; `at` is the run's time.
 */
export async function markNoticed(db: Db, id: number, at: Date): Promise<void> {
  await db.query("update alert set noticed_at = $2 where id = $1", [id, at]);
}

/** A notice reached people (a live post). Only this marks an alert announced. */
export async function markSent(db: Db, id: number, level: LevelValue, day: string, at: Date): Promise<void> {
  await db.query("update alert set sent_level = greatest(sent_level, $2), last_sent_day = $3, last_sent_at = $4 where id = $1", [id, level, day, at]);
}

export async function setNotionPageId(db: Db, id: number, pageId: string): Promise<void> {
  await db.query("update alert set notion_page_id = $2 where id = $1", [id, pageId]);
}

/**
 * A person's decision, from the CLI or the Notion Alerts database. Returns false when there is no such
 * alert or the decision does not apply: "acknowledged" only applies to an alert that is still open (a
 * closed alert is never reopened this way), and "closed"/"re-baselined" apply to an open alert or change
 * an earlier decision by a person, never one the collector closed.
 */
export async function recordAction(db: Db, id: number, state: AlertState, day: string, by: string): Promise<boolean> {
  const r = await db.query(
    `update alert set state = $2, action_on = $3, action_by = $4,
       closed_on = case when $2 in ('closed', 're-baselined') then $3::date else closed_on end,
       close_reason = case when $2 in ('closed', 're-baselined') then $2 else close_reason end, updated_at = now()
     where id = $1
       and (state in ('open', 'acknowledged')
         or ($2 in ('closed', 're-baselined') and state in ('closed', 're-baselined') and close_reason = state and action_by is not null))`,
    [id, state, day, by],
  );
  return (r.rowCount ?? 0) > 0;
}
