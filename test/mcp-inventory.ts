/**
 * The admin-only column inventory as data (spec section 9 "Admin-only column inventory", plan drift items 2 and 14), and
 * the column-name guard the leak sentinel suite runs over every migration: a column whose name matches `card`, `card_*`,
 * `*holder*`, `person`, `payload` or `summary` must be listed here or be one of the four allowlisted `mcp_*.person`
 * columns. A new admin-only column that does not match the pattern must be added here by its author.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface InventoryEntry {
  table: string;
  /** The column, or "*" when the row itself is admin-only. */
  column: string;
  /** Which rows: "all", or the condition that makes a row admin-only. */
  rows: string;
}

const all = (table: string, ...columns: string[]): InventoryEntry[] => columns.map((column) => ({ table, column, rows: "all" }));

/** Every admin-only column (spec section 9 table plus drift items 2 and 14). */
export const INVENTORY: readonly InventoryEntry[] = [
  ...all("held_charge", "card", "card_last4", "cardholder", "merchant", "detail", "reason", "mcc"),
  ...all("card_charge", "card", "card_last4", "cardholder", "item", "card_id"),
  ...all("payment_event", "card", "summary", "card_last4", "cardholder", "reason"),
  ...all("card", "name"),
  ...all("raw_record", "payload"),
  ...all("reported_usage", "person"),
  { table: "spend_fact", column: "*", rows: "connector ends in /excluded" },
  ...["name", "vendor_id", "path_key", "owner", "tags"].map((column) => ({ table: "contributor", column, rows: "path_key starts with pattern:" })),
  ...["scope_label", "alert_key", "scope_key", "evidence"].map((column) => ({ table: "alert", column, rows: "check_name in payment_failed, card_limit, unseen_account; evidence: every key except text on every other row" })),
  ...all("charge_review", "reviewed_by", "note"),
  ...all("flag_review", "reviewed_by"),
  ...all("always_accrue", "set_by"),
  ...all("prepaid_credits", "set_by"),
];

/** Exactly the four migration-016 columns that hold the signed-in person's own email (readable only through highwater_mcp). */
export const GUARD_ALLOWLIST: readonly string[] = ["mcp_auth_code.person", "mcp_device_code.person", "mcp_grant.person", "mcp_audit.person"];

/** The guarded column names: card, card_*, *holder*, person, payload, summary. */
export const GUARD_PATTERN = /^(card|card_.*|.*holder.*|person|payload|summary)$/;

export interface MigrationColumn {
  table: string;
  column: string;
  file: string;
}

const CONSTRAINT_START = /^(primary|unique|constraint|foreign|check|exclude|like)\b/i;
const unquote = (s: string) => s.replace(/"/g, "").replace(/^public\./i, "").toLowerCase();

/** Split `body` at commas that are not inside parentheses. */
function topLevelParts(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of body) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

/** Every column a migration's SQL creates: `create table` bodies, `alter table ... add [column]` and `rename column ... to`. */
export function migrationColumns(sql: string, file: string): MigrationColumn[] {
  const text = sql.replace(/--[^\n]*/g, "");
  const out: MigrationColumn[] = [];
  const create = /create\s+table\s+(?:if\s+not\s+exists\s+)?([\w."]+)\s*\(/gi;
  for (let m = create.exec(text); m; m = create.exec(text)) {
    const table = unquote(m[1]);
    let depth = 1;
    let i = create.lastIndex;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "(") depth++;
      if (text[i] === ")") depth--;
    }
    const body = text.slice(create.lastIndex, i - 1);
    for (const part of topLevelParts(body)) {
      const p = part.trim();
      if (!p || CONSTRAINT_START.test(p)) continue;
      const name = /^("[^"]+"|\w+)/.exec(p)?.[1];
      if (name) out.push({ table, column: unquote(name), file });
    }
  }
  const alter = /alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?([\w."]+)([^;]*);/gi;
  for (let m = alter.exec(text); m; m = alter.exec(text)) {
    const table = unquote(m[1]);
    for (const clause of topLevelParts(m[2])) {
      const add = /^\s*add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?("[^"]+"|\w+)/i.exec(clause);
      if (add && !CONSTRAINT_START.test(add[1])) out.push({ table, column: unquote(add[1]), file });
      const rename = /rename\s+column\s+("[^"]+"|\w+)\s+to\s+("[^"]+"|\w+)/i.exec(clause);
      if (rename) out.push({ table, column: unquote(rename[2]), file });
    }
  }
  return out;
}

/** Every column of every `migrations/*.sql`, in file order. */
export function allMigrationColumns(dir: string): MigrationColumn[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .flatMap((f) => migrationColumns(readFileSync(join(dir, f), "utf8"), f));
}

/** The guard: every pattern-matching column that is neither in `inventory` nor on the allowlist (empty = pass). */
export function guardViolations(columns: readonly MigrationColumn[], inventory: readonly InventoryEntry[] = INVENTORY, allowlist: readonly string[] = GUARD_ALLOWLIST): string[] {
  const listed = new Set(inventory.map((e) => `${e.table}.${e.column}`));
  const allowed = new Set(allowlist);
  const bad = columns.filter((c) => GUARD_PATTERN.test(c.column)).map((c) => `${c.table}.${c.column}`).filter((k) => !listed.has(k) && !allowed.has(k) && !listed.has(`${k.split(".")[0]}.*`));
  return [...new Set(bad)];
}
