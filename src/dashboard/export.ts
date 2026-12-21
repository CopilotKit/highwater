import type { XCell, XSheet } from "./xlsx.ts";

/**
 * What a page exports (Download .xlsx): its tables as on screen, with a header that states the period, the mode
 * (Accrued or Cash) and when it was made, in the org time zone. Pure: no I/O.
 *
 * Privacy: a non-admin's export never carries a person or a card. forViewer is the one gate, run on the server with the
 * viewer's admin flag from the session (never from the request): it drops every admin-only table and column, replaces
 * a card's name in a row with a placeholder, then refuses (throws) when anything that names a person or a card is still
 * there, so a column added later without its admin mark fails closed instead of leaking.
 */

export interface ExportColumn {
  key: string;
  label: string;
  /** Shown with cents, stored as a number. */
  money?: boolean;
  /** Only an admin's export carries it (the column is dropped for anyone else). */
  admin?: true;
}

/** One row: cells by column key. `_card: "card"`: its `name` is a card's name (admin only), replaced for anyone else (never a column, so never exported). */
export type ExportRow = Record<string, XCell> & { _card?: "card" | null };
/** The row mark for a contributor of kind `kind`. */
export const cardMark = (kind: string | null | undefined): "card" | null => (kind === "card" ? "card" : null);

export interface ExportTable {
  /** The tab's name. */
  name: string;
  /** The table's title line, and its own notes (what it covers, how it is cut). */
  title: string;
  /** The mode line: "Accrued: ..." or "Cash (as charged): ...". */
  mode: string;
  notes?: string[];
  columns: ExportColumn[];
  rows: ExportRow[];
  /** A total row, bold. */
  total?: ExportRow;
  /** The whole table is admin only (dropped for anyone else). */
  admin?: true;
}

export interface Export {
  /** The download's file name, without the extension. */
  file: string;
  /** The period line every sheet's header carries. */
  period: string;
  /** When it was made, in the org time zone ("Dec 21, 2026, 11:00 AM PST"). */
  generated: string;
  tables: ExportTable[];
}

/**
 * The column keys (field identities) that hold a person or a card: never in a non-admin's export. Matched on the key,
 * never the label: a label can be a service's or month's name ("Card fees", "Email"), which is not personal data.
 */
export const PRIVATE_KEY = /^(holder|cardholder|card|card_?id|card_?name|card_?last_?4|last_?4|digits|person|people|owner|email|e_mail|user|member)$/i;
/** A cell that shows card digits ("••4242"), whatever column it is in. */
const CARD_DIGITS = /••\s?\d{4}/;
/** What a non-admin's export shows for a card's name. */
export const CARD_PLACEHOLDER = "A card (shown to admins)";

/** The export as the viewer may have it. Throws when a non-admin's export would still carry a person or a card. */
export function forViewer(e: Export, admin: boolean): Export {
  if (admin) return e;
  const tables = e.tables
    .filter((t) => !t.admin)
    .map((t) => {
      const columns = t.columns.filter((c) => !c.admin);
      const keep = (r: ExportRow): ExportRow => {
        const out: ExportRow = {};
        for (const c of columns) out[c.key] = r._card && c.key === "name" ? CARD_PLACEHOLDER : (r[c.key] ?? null);
        return out;
      };
      return { ...t, columns, rows: t.rows.map(keep), ...(t.total ? { total: keep(t.total) } : {}) };
    });
  const out = { ...e, tables };
  assertPublic(out);
  return out;
}

/** Refuses an export that names a person or a card field, or shows card digits: what a non-admin may never get. */
export function assertPublic(e: Export): void {
  for (const t of e.tables) {
    if (t.admin) throw new Error(`export_private_field: table "${t.name}" is admin only`);
    for (const c of t.columns) if (c.admin || PRIVATE_KEY.test(c.key)) throw new Error(`export_private_field: column "${c.key}" of "${t.name}"`);
    for (const r of [...t.rows, ...(t.total ? [t.total] : [])]) {
      if (r._card) throw new Error(`export_private_field: a card's name in "${t.name}"`);
      for (const v of Object.values(r)) if (typeof v === "string" && CARD_DIGITS.test(v)) throw new Error(`export_private_field: card digits in "${t.name}"`);
    }
  }
}

/** "Dec 21, 2026, 11:00 AM PST": when an export was made, in the zone. */
export const generatedAt = (now: Date, timeZone: string): string =>
  new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(now);

/** The sheets of an export: a header (title, period, mode, generated, notes), a blank row, the column labels, the rows, the total. */
export function sheetsOf(e: Export): { sheets: XSheet[]; bold: number[][] } {
  const bold: number[][] = [];
  const sheets = e.tables.map((t): XSheet => {
    const head: XCell[][] = [[t.title], ["Period", e.period], ["Mode", t.mode], ["Generated", e.generated], ...(t.notes ?? []).map((n): XCell[] => ["Note", n]), []];
    const cell = (c: ExportColumn, v: XCell | undefined): XCell => (c.money && typeof v === "number" ? { money: v } : (v ?? null));
    const rows: XCell[][] = [...head, t.columns.map((c) => c.label), ...t.rows.map((r) => t.columns.map((c) => cell(c, r[c.key]))), ...(t.total ? [t.columns.map((c) => cell(c, t.total![c.key]))] : [])];
    bold.push([0, head.length, ...(t.total ? [rows.length - 1] : [])]);
    return { name: t.name, rows, widths: t.columns.map((c, i) => (i === 0 ? 32 : c.money ? 14 : Math.min(60, Math.max(12, c.label.length + 2)))) };
  });
  return { sheets, bold };
}
