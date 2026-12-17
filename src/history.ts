import type { NotionApi } from "./notion-http.ts";
import { LEVEL_NAMES, type Evaluation, type Platform } from "./types.ts";

/**
 * Daily history: one row per watch (key, balance, budget) per local day (`org.time_zone`) in the Notion database
 * "AI Key Spend (daily)". The row id `<date>|<watch id>` makes writes idempotent: a re-run
 * on the same day updates the row instead of adding a second one.
 */
export interface HistoryRow {
  rowId: string;
  date: string; // YYYY-MM-DD, local day in `org.time_zone`
  platform: Platform;
  kind: string;
  keyName: string;
  keyId: string;
  owner: string;
  team: string | null;
  project: string | null;
  spend24hUsd: number | null;
  spend7dUsd: number | null;
  limitUsd: number | null;
  limitSource: "api" | "config" | null;
  remainingUsd: number | null;
  hoursLeft: number | null;
  level: string;
}

/** Notion database property names. They must match the property names of the database that `outputs.notion.history_database_id` names. */
export const COLUMNS = {
  keyName: "Key name", // title
  date: "Date", // date
  platform: "Platform", // select
  kind: "Kind", // select
  keyId: "Key ID", // text
  rowId: "Row ID", // text, unique per date + watch
  owner: "Owner", // select
  team: "Team", // select
  project: "Project / workspace", // text
  spend24h: "Spend 24 h (USD)", // number
  spend7d: "Spend 7 d (USD)", // number
  limit: "Limit (USD)", // number
  limitSource: "Limit source", // select
  remaining: "Remaining (USD)", // number
  hoursLeft: "Hours left", // number
  level: "Level", // select
} as const;

const round2 = (n: number | null) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
/** Notion select names cannot hold commas. */
const selectName = (s: string) => s.replace(/,/g, " ").slice(0, 100);

export function toRow(e: Evaluation, date: string): HistoryRow {
  const w = e.watch;
  // The USD columns hold dollars only: a credit quota (Watch.unit) leaves them empty.
  const dollars = (n: number | null) => (w.unit === "credits" ? null : round2(n));
  return {
    rowId: `${date}|${w.id}`,
    date,
    platform: w.platform,
    kind: w.kind,
    keyName: w.name,
    keyId: w.ref,
    owner: w.kind === "key" ? w.owner ?? "unowned" : "account",
    team: w.team,
    project: w.project,
    spend24hUsd: dollars(w.spend24hUsd),
    spend7dUsd: dollars(w.spend7dUsd),
    limitUsd: dollars(w.limitUsd),
    limitSource: w.limitUsd != null || w.kind !== "key" ? w.source : null,
    remainingUsd: dollars(w.remainingUsd),
    hoursLeft: e.hoursLeft == null ? null : Math.round(e.hoursLeft * 10) / 10,
    level: LEVEL_NAMES[e.level],
  };
}

/** Notion page `properties` payload for a row. */
export function toProperties(r: HistoryRow): Record<string, unknown> {
  const text = (s: string | null) => ({ rich_text: s ? [{ type: "text", text: { content: s.slice(0, 2000) } }] : [] });
  const select = (s: string | null) => ({ select: s ? { name: selectName(s) } : null });
  const number = (n: number | null) => ({ number: n });
  return {
    [COLUMNS.keyName]: { title: [{ type: "text", text: { content: r.keyName.slice(0, 2000) } }] },
    [COLUMNS.date]: { date: { start: r.date } },
    [COLUMNS.platform]: select(r.platform),
    [COLUMNS.kind]: select(r.kind),
    [COLUMNS.keyId]: text(r.keyId),
    [COLUMNS.rowId]: text(r.rowId),
    [COLUMNS.owner]: select(r.owner),
    [COLUMNS.team]: select(r.team),
    [COLUMNS.project]: text(r.project),
    [COLUMNS.spend24h]: number(r.spend24hUsd),
    [COLUMNS.spend7d]: number(r.spend7dUsd),
    [COLUMNS.limit]: number(r.limitUsd),
    [COLUMNS.limitSource]: select(r.limitSource),
    [COLUMNS.remaining]: number(r.remainingUsd),
    [COLUMNS.hoursLeft]: number(r.hoursLeft),
    [COLUMNS.level]: select(r.level),
  };
}

/** What the job needs from Notion. Swap in a fake for tests and dry runs. */
export interface HistoryStore {
  /** Page id of the row with this Row ID, or null. */
  find(rowId: string): Promise<string | null>;
  create(row: HistoryRow): Promise<void>;
  update(pageId: string, row: HistoryRow): Promise<void>;
}

export interface HistoryResult {
  created: number;
  updated: number;
}

/** Upsert every row. Sequential on purpose: Notion allows about 3 requests per second. */
export async function writeHistory(store: HistoryStore, evals: Evaluation[], date: string): Promise<HistoryResult> {
  let created = 0;
  let updated = 0;
  for (const e of evals) {
    const row = toRow(e, date);
    const pageId = await store.find(row.rowId);
    if (pageId) {
      await store.update(pageId, row);
      updated++;
    } else {
      await store.create(row);
      created++;
    }
  }
  return { created, updated };
}

/**
 * The daily history database over the shared Notion client (notion-http.ts: pacing, retries, NotionError).
 * The token lives in that client: it is sent in a header only and never logged.
 */
export class NotionHttpStore implements HistoryStore {
  private readonly api: NotionApi;
  private readonly databaseId: string;

  constructor(opts: { api: NotionApi; databaseId: string }) {
    this.api = opts.api;
    this.databaseId = opts.databaseId;
  }

  private call(op: string, method: string, path: string, body: unknown): Promise<unknown> {
    return this.api.call(op, method, path, body);
  }

  async find(rowId: string): Promise<string | null> {
    const out = await this.call("query", "POST", `/databases/${this.databaseId}/query`, {
      filter: { property: COLUMNS.rowId, rich_text: { equals: rowId } },
      page_size: 1,
    });
    const page = (out as { results?: { id?: unknown }[] } | null)?.results?.[0]?.id;
    return typeof page === "string" ? page : null;
  }

  async create(row: HistoryRow): Promise<void> {
    await this.call("create", "POST", "/pages", { parent: { database_id: this.databaseId }, properties: toProperties(row) });
  }

  async update(pageId: string, row: HistoryRow): Promise<void> {
    await this.call("update", "PATCH", `/pages/${pageId}`, { properties: toProperties(row) });
  }
}

/** In-memory store for tests and dry runs. Keeps every row it would write. */
export class MemoryHistoryStore implements HistoryStore {
  readonly rows = new Map<string, { pageId: string; row: HistoryRow }>();
  readonly ops: { op: "create" | "update"; row: HistoryRow }[] = [];
  private n = 0;
  async find(rowId: string) {
    return this.rows.get(rowId)?.pageId ?? null;
  }
  async create(row: HistoryRow) {
    this.rows.set(row.rowId, { pageId: `page_${++this.n}`, row });
    this.ops.push({ op: "create", row });
  }
  async update(pageId: string, row: HistoryRow) {
    this.rows.set(row.rowId, { pageId, row });
    this.ops.push({ op: "update", row });
  }
}
