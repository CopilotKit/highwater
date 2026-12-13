import type { ContributorRow, FactRow, ReportedRow } from "../../db.ts";

/**
 * The Claude Team service page's "Claude Code by person → model" section, from Claude Code's pushed usage
 * (reported_usage) and the billed extra usage (the facts of the claude-code connector's `billed` line item). Pure: no I/O.
 *
 * Per-person rows are for admins only: for anyone else the usage is read without the person at all (db.ts
 * loadReported), so `people` is null and only per-model totals exist. Unattributed is billed minus Claude Code's reported
 * cost over the same days: the extra usage of chat and Cowork, which report nothing. It is never shown below zero:
 * when Claude Code reported more than was billed, `over` holds the difference and the page says so.
 */

export interface ModelUsage {
  model: string;
  cost: number;
  /** Tokens by type (input, output, cacheRead, cacheCreation). */
  tokens: Record<string, number>;
  tokenTotal: number;
}

export interface PersonUsage {
  /** user.email as Claude Code sent it; "" when it sent none. */
  email: string;
  cost: number;
  tokenTotal: number;
  models: ModelUsage[];
}

export interface ClaudeCodeSection {
  /** Claude Code's reported cost over the days shown. */
  reported: number;
  /** The billed extra usage over the same days (the configured line item's net). */
  billed: number;
  /** billed − reported, at least 0. */
  unattributed: number;
  /** reported − billed when Claude Code reported more than was billed, else null. */
  over: number | null;
  models: ModelUsage[];
  /** Admins only; null for anyone else. */
  people: PersonUsage[] | null;
}

function byModel(rows: ReportedRow[]): ModelUsage[] {
  const m = new Map<string, ModelUsage>();
  for (const r of rows) {
    const u: ModelUsage = m.get(r.model) ?? { model: r.model, cost: 0, tokens: {}, tokenTotal: 0 };
    if (r.metric === "cost") u.cost += r.value;
    else {
      u.tokens[r.type] = (u.tokens[r.type] ?? 0) + r.value;
      u.tokenTotal += r.value;
    }
    m.set(r.model, u);
  }
  return [...m.values()].sort((a, b) => b.cost - a.cost || b.tokenTotal - a.tokenTotal || a.model.localeCompare(b.model));
}

/**
 * The net billed over [from, to] for facts under the contributor named `item` (itself or an ancestor) of `service`.
 * `facts` and `from`/`to` are on the same (local) calendar.
 */
export function billedFor(facts: FactRow[], contributors: ContributorRow[], service: string, item: string, from: string, to: string): number {
  const byId = new Map(contributors.map((c) => [c.id, c]));
  const under = new Map<number, boolean>();
  const isUnder = (id: number): boolean => {
    const known = under.get(id);
    if (known != null) return known;
    const c = byId.get(id);
    const v = c ? c.name === item || (c.parent != null && isUnder(c.parent)) : false;
    under.set(id, v);
    return v;
  };
  return facts.filter((f) => f.service === service && f.day >= from && f.day <= to && isUnder(f.contributor)).reduce((t, f) => t + f.net, 0);
}

/** The section from the usage rows (with emails when `admin`) and the billed total. */
export function claudeCodeSection(rows: ReportedRow[], billed: number, admin: boolean): ClaudeCodeSection {
  const reported = rows.filter((r) => r.metric === "cost").reduce((t, r) => t + r.value, 0);
  let people: PersonUsage[] | null = null;
  if (admin) {
    const by = new Map<string, ReportedRow[]>();
    for (const r of rows) {
      const k = r.person ?? "";
      by.set(k, [...(by.get(k) ?? []), r]);
    }
    people = [...by.entries()]
      .map(([email, rs]) => {
        const models = byModel(rs);
        return { email, cost: models.reduce((t, m) => t + m.cost, 0), tokenTotal: models.reduce((t, m) => t + m.tokenTotal, 0), models };
      })
      .sort((a, b) => b.cost - a.cost || a.email.localeCompare(b.email));
  }
  // In cents, so float dust never reads as Claude Code reporting more than was billed.
  const gap = Math.round((billed - reported) * 100) / 100;
  return { reported, billed, unattributed: Math.max(0, gap), over: gap < 0 ? -gap : null, models: byModel(rows), people };
}
