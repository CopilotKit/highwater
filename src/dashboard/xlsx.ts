import { strToU8, zipSync } from "fflate";

/**
 * A minimal Office Open XML workbook (.xlsx) writer for the dashboard's exports: one worksheet per table, strings as
 * inline strings, numbers as numeric cells (money with a #,##0.00 format), nothing evaluated (no formulas, so a vendor's
 * text can never run as one). The parts are the ones Excel, Numbers, LibreOffice and Google Sheets need; fflate zips them.
 */

/** One cell: text, a number, money (a number shown with cents), or empty. */
export type XCell = string | number | { money: number } | null;

export interface XSheet {
  /** The tab's name (cut to 31 characters, without the characters Excel refuses). */
  name: string;
  rows: XCell[][];
  /** Column widths in characters, first column first. */
  widths?: number[];
}

/** Characters XML 1.0 does not allow. */
const INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const xml = (s: string) => s.replace(INVALID, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** "A", "B", ..., "Z", "AA": a column's letters. */
export function colName(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** A tab name Excel accepts: no []:*?/\ and at most 31 characters; duplicates get a number. */
function tabNames(names: string[]): string[] {
  const seen = new Set<string>();
  return names.map((n) => {
    const base = (n.replace(/[[\]:*?/\\]/g, " ").trim() || "Sheet").slice(0, 31);
    let name = base;
    for (let i = 2; seen.has(name.toLowerCase()); i++) name = `${base.slice(0, 31 - String(i).length - 1)} ${i}`;
    seen.add(name.toLowerCase());
    return name;
  });
}

/** Style ids in styles.xml: 0 plain, 1 money (#,##0.00), 2 bold. */
const MONEY = 1;
const BOLD = 2;

function cellXml(ref: string, c: XCell, bold: boolean): string {
  if (c == null || c === "") return "";
  if (typeof c === "number") return Number.isFinite(c) ? `<c r="${ref}"><v>${c}</v></c>` : "";
  if (typeof c === "object") return Number.isFinite(c.money) ? `<c r="${ref}" s="${MONEY}"><v>${Math.round(c.money * 100) / 100}</v></c>` : "";
  return `<c r="${ref}"${bold ? ` s="${BOLD}"` : ""} t="inlineStr"><is><t xml:space="preserve">${xml(c)}</t></is></c>`;
}

function sheetXml(s: XSheet, boldRows: Set<number>): string {
  const cols = s.widths?.length ? `<cols>${s.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>` : "";
  const rows = s.rows.map((r, i) => `<row r="${i + 1}">${r.map((c, j) => cellXml(`${colName(j)}${i + 1}`, c, boldRows.has(i))).join("")}</row>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${cols}<sheetData>${rows}</sheetData></worksheet>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

/**
 * The workbook's bytes. `bold`: per sheet, the row indexes (0-based) whose text is bold (the title and the header row).
 * The zip's timestamps are fixed, so the same sheets give the same bytes.
 */
export function xlsx(sheets: XSheet[], bold: number[][] = []): Uint8Array {
  const names = tabNames(sheets.map((s) => s.name));
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`,
    ),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    "xl/workbook.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${names.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ),
    "xl/styles.xml": strToU8(STYLES),
  };
  sheets.forEach((s, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetXml(s, new Set(bold[i] ?? [])))));
  return zipSync(files, { level: 6, mtime: new Date("2000-01-01T00:00:00Z") });
}

/**
 * A text a spreadsheet can read as a formula: =, +, - or @ first, after any leading whitespace or control characters
 * (a spreadsheet may trim them), or a tab or return first.
 */
const FORMULA_START = /^(?:[\t\r]|[\s\u0000-\u001f\u007f]*[=+\-@])/;

/**
 * One sheet as CSV (RFC 4180: every text field quoted, quotes doubled). Money and numbers are plain numbers with two
 * decimals for money. A text field that a spreadsheet would read as a formula (FORMULA_START) is prefixed with ' so
 * opening the file never runs one.
 */
export function csv(s: XSheet): string {
  const field = (c: XCell): string => {
    if (c == null) return "";
    if (typeof c === "number") return Number.isFinite(c) ? String(c) : "";
    if (typeof c === "object") return Number.isFinite(c.money) ? c.money.toFixed(2) : "";
    const t = FORMULA_START.test(c) ? `'${c}` : c;
    return `"${t.replace(/"/g, '""')}"`;
  };
  return `${s.rows.map((r) => r.map(field).join(",")).join("\r\n")}\r\n`;
}
