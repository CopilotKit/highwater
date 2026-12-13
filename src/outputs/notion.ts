import { NotionError, type NotionApi } from "../notion-http.ts";
import { LEVEL_NAMES } from "../types.ts";
import type { AlertRow, AlertState } from "../spend/alerts.ts";
import { alertTitle, checkName } from "../spend/messages.ts";

type Log = (m: Record<string, unknown>) => void;
const noLog: Log = () => {};

/**
 * Notion surface (optional): a summary page rewritten each morning, an Alerts database (one row per alert,
 * upserted by "Alert ID"; a person answers an alert by changing its State), and computed properties on
 * the service registry rows. The token is sent in a header only and never logged; errors carry status only.
 */
export const ALERT_COLUMNS = {
  title: "Alert",
  id: "Alert ID",
  check: "Check",
  scope: "Scope",
  level: "Level",
  state: "State",
  opened: "Opened",
  lastFlagged: "Last flagged",
  summary: "Summary",
} as const;

export const SERVICE_COLUMNS = { mtd: "Month to date", status: "Spend status", lastData: "Last data" } as const;

/**
 * Notion State option <-> alert state. People set State; the collector writes it only when the caller says so
 * (a new row, an alert the collector closed, or a decision made in the CLI). Which one wins is decided in spend/*.
 */
const STATE_FROM_NOTION: Record<string, AlertState> = { Open: "open", Acknowledged: "acknowledged", "Re-baselined": "re-baselined", Closed: "closed" };
const STATE_TO_NOTION: Record<AlertState, string> = { open: "Open", acknowledged: "Acknowledged", "re-baselined": "Re-baselined", closed: "Closed" };

const text = (s: string | null) => ({ rich_text: s ? [{ type: "text", text: { content: s.slice(0, 2000) } }] : [] });
const select = (s: string | null) => ({ select: s ? { name: s.replace(/,/g, " ").slice(0, 100) } : null });

/** `localDay` maps a vendor (UTC) day to the local date it is shown on (local-day.ts). */
export function alertProperties(a: AlertRow, summary: string, includeState: boolean, localDay: (utcDay: string) => string): Record<string, unknown> {
  return {
    [ALERT_COLUMNS.title]: { title: [{ type: "text", text: { content: alertTitle(a).slice(0, 2000) } }] },
    [ALERT_COLUMNS.id]: text(a.alertKey),
    [ALERT_COLUMNS.check]: select(checkName(a.check)),
    [ALERT_COLUMNS.scope]: text(a.scopeLabel),
    [ALERT_COLUMNS.level]: select(LEVEL_NAMES[a.level]),
    ...(includeState ? { [ALERT_COLUMNS.state]: select(STATE_TO_NOTION[a.state]) } : {}),
    [ALERT_COLUMNS.opened]: { date: { start: localDay(a.openedOn) } },
    [ALERT_COLUMNS.lastFlagged]: { date: { start: localDay(a.lastFlaggedOn) } },
    [ALERT_COLUMNS.summary]: text(summary),
  };
}

/** Whether to write State on an existing row, given the State a person may have set there (null = none). */
export type StateWriter = (alert: AlertRow, theirs: AlertState | null) => boolean;

export interface UpsertAlertsResult {
  pageIds: Map<string, string>;
  /** The State each existing row had in Notion before this write (null = none or unknown option). */
  notionState: Map<string, AlertState | null>;
  created: number;
  updated: number;
}

const stateOf = (props: any): AlertState | null => STATE_FROM_NOTION[props?.[ALERT_COLUMNS.state]?.select?.name ?? ""] ?? null;

/** A stored page id that Notion no longer serves (deleted: 404; archived or in the trash: 400 on write). */
const isGone = (e: unknown) => e instanceof NotionError && (e.status === 404 || e.status === 400);

/**
 * Upsert alert rows by "Alert ID". New rows get State. An existing row gets State only when `writeState` says
 * so; the State found there is returned for the caller to reconcile. A stored page id that was deleted or
 * archived falls back to the query, then to a new row.
 */
export async function upsertAlerts(api: NotionApi, databaseId: string, rows: { alert: AlertRow; summary: string }[], writeState: StateWriter, localDay: (utcDay: string) => string, log: Log = noLog): Promise<UpsertAlertsResult> {
  const out: UpsertAlertsResult = { pageIds: new Map(), notionState: new Map(), created: 0, updated: 0 };
  for (const { alert, summary } of rows) {
    let pageId: string | null = alert.notionPageId;
    let theirs: AlertState | null = null;
    if (pageId) {
      try {
        const page = await api.call("read", "GET", `/pages/${pageId}`);
        if (page?.archived || page?.in_trash) throw new NotionError("read", 400);
        theirs = stateOf(page?.properties);
      } catch (e) {
        if (!isGone(e)) throw e;
        log({ event: "notion_page_missing", alert: alert.alertKey, page: pageId, status: e instanceof NotionError ? e.status : null });
        pageId = null;
      }
    }
    if (!pageId) {
      const q = await api.call("query", "POST", `/databases/${databaseId}/query`, { filter: { property: ALERT_COLUMNS.id, rich_text: { equals: alert.alertKey } }, page_size: 1 });
      const hit = q?.results?.[0];
      pageId = hit?.id ?? null;
      theirs = stateOf(hit?.properties);
    }
    if (pageId) {
      out.notionState.set(alert.alertKey, theirs);
      await api.call("update", "PATCH", `/pages/${pageId}`, { properties: alertProperties(alert, summary, writeState(alert, theirs), localDay) });
      out.updated++;
    } else {
      const created = await api.call("create", "POST", "/pages", { parent: { database_id: databaseId }, properties: alertProperties(alert, summary, true, localDay) });
      pageId = created?.id ?? null;
      out.created++;
    }
    if (pageId) out.pageIds.set(alert.alertKey, pageId);
  }
  return out;
}

/** Notion caps one rich_text item at 2000 characters: longer text is split across items, not cut. */
const NOTION_TEXT_MAX = 2000;
function richText(s: string): unknown[] {
  const out: unknown[] = [];
  for (let i = 0; i < s.length; i += NOTION_TEXT_MAX) out.push({ type: "text", text: { content: s.slice(i, i + NOTION_TEXT_MAX) } });
  return out;
}

/** Markdown-ish lines -> Notion blocks: "# " heading, "- " bullet, "```" code fences, else paragraph. */
export function toBlocks(markdown: string): unknown[] {
  const blocks: unknown[] = [];
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith("```")) {
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].startsWith("```"); i++) code.push(lines[i]);
      blocks.push({ object: "block", type: "code", code: { language: "plain text", rich_text: richText(code.join("\n")) } });
    } else if (l.startsWith("# ")) blocks.push({ object: "block", type: "heading_2", heading_2: { rich_text: richText(l.slice(2)) } });
    else if (l.startsWith("- ")) blocks.push({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: richText(l.slice(2)) } });
    else if (l.trim()) blocks.push({ object: "block", type: "paragraph", paragraph: { rich_text: richText(l.replace(/\*/g, "")) } });
  }
  return blocks;
}

/**
 * Replace the page body. Child pages and databases on the page (the Alerts database) are kept. The new body
 * is written first, where the old one was, and only then is the old body deleted: a failed write leaves the
 * old body (plus any part of the new one), never an empty page, and the next rewrite clears both.
 */
export async function rewritePage(api: NotionApi, pageId: string, markdown: string, log: Log = noLog): Promise<number> {
  let cursor: string | null = null;
  const old: { id: string; type: string }[] = [];
  do {
    const res = await api.call("children", "GET", `/blocks/${pageId}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    old.push(...(res?.results ?? []));
    cursor = res?.has_more ? res.next_cursor : null;
  } while (cursor);
  const stale = old.filter((b) => b.type !== "child_database" && b.type !== "child_page");
  const blocks = toBlocks(markdown);
  let after: string | null = stale.at(-1)?.id ?? null;
  for (let i = 0; i < blocks.length; i += 100) {
    const res = await api.call("append", "PATCH", `/blocks/${pageId}/children`, { children: blocks.slice(i, i + 100), ...(after ? { after } : {}) });
    const added: { id?: string }[] = res?.results ?? [];
    after = added.at(-1)?.id ?? null;
  }
  for (const b of stale) await api.call("delete", "DELETE", `/blocks/${b.id}`);
  log({ event: "notion_page_rewritten", page: pageId, blocks: blocks.length, deleted: stale.length });
  return blocks.length;
}

/** Computed properties on a service registry row. Only these three are written; the row is never created or deleted. */
export async function updateServiceRow(api: NotionApi, pageId: string, v: { mtd: number; status: string; lastData: string | null }): Promise<void> {
  await api.call("service", "PATCH", `/pages/${pageId}`, {
    properties: {
      [SERVICE_COLUMNS.mtd]: { number: Math.round(v.mtd * 100) / 100 },
      [SERVICE_COLUMNS.status]: select(v.status),
      [SERVICE_COLUMNS.lastData]: v.lastData ? { date: { start: v.lastData } } : { date: null },
    },
  });
}
