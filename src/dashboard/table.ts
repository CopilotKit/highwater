import { html, type Html } from "./html.ts";

/**
 * Sortable, expandable lists for every dashboard version: one home for the sort, the cap, and the query
 * parameters that carry them. Server-rendered, no script: sort choices and "Show all (N)" are plain links
 * that keep the page's other parameters (and each other), so a chosen sort survives expanding and back.
 * Each list on a page has its own key, so two lists never share parameters: `<key>_sort`, `<key>_all`.
 */

export interface SortOption<R> {
  id: string;
  label: string;
  compare: (a: R, b: R) => number;
}

export interface ListSpec<R> {
  /** Parameter prefix and the element id the links jump back to. Unique on the page. */
  key: string;
  /** Rows shown until expanded. */
  cap: number;
  /** The first is the default. */
  sorts: SortOption<R>[];
  /** What the rows are, for the toggle ("Show all repos (30)"). */
  noun?: string;
  /** The collapse link's words (default "Show top <cap>"). */
  less?: string;
}

export interface ListView<R> {
  /** The rows to render, sorted, capped unless expanded. */
  rows: R[];
  total: number;
  /** Rows not shown (0 when expanded or under the cap). */
  hidden: number;
  /** The rows not shown, in the same order (for a summary row). */
  rest: R[];
  expanded: boolean;
  sort: SortOption<R>;
  /** The sort links, the active one marked. Empty for fewer than two rows. */
  controls: Html;
  /** "Show all (N)" or "Show top N"; empty when everything fits under the cap. */
  toggle: Html;
  /** The expanded view's link with the current sort, for rows that expand in place (children). */
  expandHref: string;
}

/** Nulls (no value, no change to compare) sort last whichever way. */
function cmp(a: number | string | null, b: number | string | null, dir: 1 | -1): number {
  if (a == null || (typeof a === "number" && !Number.isFinite(a))) return b == null || (typeof b === "number" && !Number.isFinite(b)) ? 0 : 1;
  if (b == null || (typeof b === "number" && !Number.isFinite(b))) return -1;
  if (typeof a === "string" && typeof b === "string") return dir * a.localeCompare(b, "en", { sensitivity: "base" });
  return dir * (Number(a) - Number(b));
}

export const byValue = <R>(f: (r: R) => number | string | null, dir: "asc" | "desc"): ((a: R, b: R) => number) => (a, b) => cmp(f(a), f(b), dir === "asc" ? 1 : -1);

/** Change from `before` to `now` as a ratio, or null when there is nothing before to compare. */
export const changeOf = (now: number, before: number): number | null => (before > 0 ? (now - before) / before : now > 0 ? Number.POSITIVE_INFINITY : null);

/**
 * The usual sorts for a list with a cost column: highest cost (default), lowest cost, name A–Z, and when
 * given, biggest change and most recent.
 */
export function costSorts<R>(o: { cost: (r: R) => number; name: (r: R) => string; change?: (r: R) => number | null; recent?: (r: R) => string | null; recentLabel?: string }): SortOption<R>[] {
  const out: SortOption<R>[] = [
    { id: "cost", label: "Highest cost", compare: byValue(o.cost, "desc") },
    { id: "cost-asc", label: "Lowest cost", compare: byValue(o.cost, "asc") },
    { id: "name", label: "Name A–Z", compare: byValue(o.name, "asc") },
  ];
  if (o.change) {
    const ch = o.change;
    // Biggest rise first; "new" (nothing before) above every finite rise, no comparison last.
    out.push({ id: "change", label: "Biggest change %", compare: (a, b) => cmp(rank(ch(a)), rank(ch(b)), -1) });
  }
  if (o.recent) out.push({ id: "recent", label: o.recentLabel ?? "Most recent", compare: byValue(o.recent, "desc") });
  return out;
}

const rank = (c: number | null) => (c == null ? null : c === Number.POSITIVE_INFINITY ? Number.MAX_VALUE : c);

/** The page's URL with some list parameters changed, as a relative link that jumps back to the list. */
function hrefWith(url: URL, key: string, set: Record<string, string | null>): string {
  const u = new URL(url.toString());
  for (const [k, v] of Object.entries(set)) {
    if (v == null) u.searchParams.delete(`${key}_${k}`);
    else u.searchParams.set(`${key}_${k}`, v);
  }
  return `${u.pathname}${u.search}#${key}`;
}

/** Sort and cap `rows` as the page's URL asks (default sort, capped, when it asks nothing). */
export function list<R>(url: URL, spec: ListSpec<R>, rows: readonly R[]): ListView<R> {
  const asked = url.searchParams.get(`${spec.key}_sort`);
  const sort = spec.sorts.find((s) => s.id === asked) ?? spec.sorts[0];
  const expanded = url.searchParams.get(`${spec.key}_all`) === "1";
  const sorted = [...rows].sort(sort.compare);
  const shown = expanded ? sorted : sorted.slice(0, spec.cap);
  const isDefault = sort === spec.sorts[0];
  const controls =
    rows.length > 1 && spec.sorts.length > 1
      ? html`<div class="sorts" aria-label="Sort"><span>Sort:</span>${spec.sorts.map((s) =>
          s === sort ? html`<b aria-current="true">${s.label}</b>` : html`<a href="${hrefWith(url, spec.key, { sort: s === spec.sorts[0] ? null : s.id })}">${s.label}</a>`,
        )}</div>`
      : html``;
  const sortParam = isDefault ? null : sort.id;
  const noun = spec.noun ? ` ${spec.noun}` : "";
  const toggle =
    rows.length <= spec.cap
      ? html``
      : expanded
        ? html`<a class="more" href="${hrefWith(url, spec.key, { all: null, sort: sortParam })}">${spec.less ?? `Show top ${spec.cap}`}</a>`
        : html`<a class="more" href="${hrefWith(url, spec.key, { all: "1", sort: sortParam })}">Show all${noun} (${rows.length})</a>`;
  return { rows: shown, total: rows.length, hidden: rows.length - shown.length, rest: sorted.slice(shown.length), expanded, sort, controls, toggle, expandHref: hrefWith(url, spec.key, { all: "1", sort: sortParam }) };
}
