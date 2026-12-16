import type { Notice, PlannedAlert } from "./alerts.ts";

/**
 * Which collector notices post on their own. planAlerts still decides every notice (the alert lifecycle, the
 * transition log and Notion keep it); this decides only whether it goes to Slack as its own post.
 *
 * - digest: the daily digest carries it, never a post of its own. Week over week and new spender are slow or
 *   duplicate signals, and CLOSED is the bot's own housekeeping.
 * - drop: never posted. "still critical" repeated the same text every night and added nothing.
 */
export type NoticePosting = "post" | "digest" | "drop";

/** Checks whose notices go to the daily digest only. */
export const DIGEST_ONLY_CHECKS: ReadonlySet<string> = new Set(["week_over_week", "new_spender"]);
/** Notices that go to the daily digest only, whatever the check. */
export const DIGEST_ONLY_NOTICES: ReadonlySet<Notice> = new Set<Notice>(["closed"]);
/** Notices that are never posted. */
export const DROPPED_NOTICES: ReadonlySet<Notice> = new Set<Notice>(["still critical"]);

/** How one planned notice is delivered. "post" when there is no notice is never asked: callers check p.notice first. */
export function noticePosting(p: Pick<PlannedAlert, "notice"> & { row: { check: string } }): NoticePosting {
  if (p.notice && DROPPED_NOTICES.has(p.notice)) return "drop";
  if (p.notice && DIGEST_ONLY_NOTICES.has(p.notice)) return "digest";
  if (DIGEST_ONLY_CHECKS.has(p.row.check)) return "digest";
  return "post";
}
