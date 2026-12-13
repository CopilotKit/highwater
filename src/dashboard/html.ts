/**
 * The HTML building blocks every page uses: markup that is already safe, and an escaping template tag. The dashboard's
 * own templates, formatters and charts are in v2/html.ts.
 */

/** Markup that is already safe. Only html`` and the helpers here make one. */
export class Html {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  toString(): string {
    return this.value;
  }
}

export type Part = Html | string | number | null | undefined | false | readonly Part[];

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ESC[c]);

function part(p: Part): string {
  if (p == null || p === false) return "";
  if (p instanceof Html) return p.value;
  if (Array.isArray(p)) return p.map(part).join("");
  return escapeHtml(String(p));
}

/** Template tag: every interpolated value is escaped unless it is Html. */
export function html(strings: TemplateStringsArray, ...values: Part[]): Html {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += part(values[i]) + strings[i + 1];
  return new Html(out);
}
