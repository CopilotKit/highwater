import type { SpendConfig } from "../config/index.ts";
import { loadContributors, loadFacts, loadServices, type Db } from "../db.ts";
import { fmtDay } from "../time.ts";
import { LEVEL_NAMES } from "../types.ts";
import type { Episode } from "./checks.ts";
import { budgetFor, evaluateTrends } from "./evaluate.ts";
import { money } from "./messages.ts";
import { buildSeries, type SeriesSet } from "./series.ts";
import { arrearsConnectors, loadUncovered } from "./uncovered.ts";

/** Monthly list and net totals of a scope. */
export function monthTotals(set: SeriesSet, scopeKey: string): { month: string; list: number; net: number }[] {
  const x = set.all.get(scopeKey);
  if (!x) return [];
  const by = new Map<string, { list: number; net: number }>();
  x.series.days.forEach((d, i) => {
    const m = d.slice(0, 7);
    const t = by.get(m) ?? { list: 0, net: 0 };
    t.list += x.series.list[i];
    t.net += x.series.net[i];
    by.set(m, t);
  });
  return [...by.entries()].map(([month, t]) => ({ month, ...t }));
}

export function formatEpisodes(eps: Episode[], currency: string): string[] {
  const lines: string[] = [];
  for (const e of eps) {
    lines.push(`  ${e.check}: opened ${fmtDay(e.openedOn)}, peak ${LEVEL_NAMES[e.peakLevel]}, ${e.days.length} flagged day(s), ${e.closedOn ? `closed ${fmtDay(e.closedOn)} (${e.closeReason})` : "still open"}`);
    for (const d of e.days) {
      lines.push(`    ${d.day}  ${money(d.value, currency).padStart(10)}  vs ${money(d.baseline, currency).padStart(9)}  ${d.ratio != null ? `${d.ratio.toFixed(1)}x`.padStart(7) : "      -"}  ${LEVEL_NAMES[d.level]}${d.partial ? " (so far today)" : ""}`);
    }
  }
  return lines;
}

/** Replay the checks on stored facts up to `to` and print each check's episodes for one scope. */
export async function backtestReport(db: Db, config: SpendConfig, o: { scope: string; from: string | null; to: string }): Promise<string> {
  const historyStart = (await db.query<{ d: string | null }>("select min(day)::text as d from spend_fact")).rows[0]?.d ?? o.to;
  const from = o.from ?? historyStart;
  const facts = [...(await loadFacts(db, from)), ...(await loadUncovered(db, arrearsConnectors(config), from))].filter((f) => f.day <= o.to);
  const set = buildSeries(config, await loadServices(db), await loadContributors(db), facts, o.to);
  set.first = historyStart;
  const x = set.all.get(o.scope);
  if (!x) return `no data for scope ${o.scope} (known: ${[...set.all.keys()].filter((k) => !k.startsWith("contributor:")).join(", ")})`;
  const cur = config.org.currency;
  const lines = [`Backtest: ${x.scope.label} (${o.scope}), ${set.all.get(o.scope)!.series.start} to ${o.to}. Spike, week over week and new spender compare ${config.checks.spike.compare === "net" ? "net" : "list price"}; month pace and budget use net.`];
  lines.push("Month totals:");
  for (const m of monthTotals(set, o.scope)) lines.push(`  ${m.month}  list ${money(m.list, cur).padStart(10)}  net ${money(m.net, cur).padStart(10)}`);
  const b = budgetFor(config, x);
  lines.push(`Budget: ${b ? `${money(b.monthly, cur)} a month` : "none (month pace compares to last month)"}`);
  const eps = evaluateTrends({ config, set, today: o.to, actions: new Map() });
  const mine = eps.filter((e) => e.scope.key === o.scope);
  lines.push(`Episodes for this scope: ${mine.length}`);
  lines.push(...formatEpisodes(mine, cur));
  const contrib = eps.filter((e) => e.scope.level === "contributor" && e.scope.service === x.scope.service);
  if (x.scope.level === "service") {
    lines.push(`Contributor alerts in this service: ${contrib.length}`);
    for (const e of contrib.sort((a, b) => a.openedOn.localeCompare(b.openedOn))) lines.push(`  ${e.check}: ${e.scope.label}, opened ${fmtDay(e.openedOn)}, peak ${LEVEL_NAMES[e.peakLevel]}`);
  }
  return lines.join("\n");
}
