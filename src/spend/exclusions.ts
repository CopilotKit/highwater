import type { FactInput } from "../connectors/types.ts";
import type { ContributorKind } from "../taxonomy.ts";
import type { LogFn } from "../types.ts";

/**
 * Excluded line items (config `collect.exclude_accounts`): case-insensitive substring patterns matched against the
 * display names of the line items that say whose spend it is (an AWS account, an API key, a repo, a project, an org;
 * the mechanism is not per vendor). Never a SKU or usage line: an account named "hq" that buys a product called
 * "Northwind - Subscription" is hq's spend, not Northwind's.
 * A matching fact is not dropped: it is stored from the source `<connector>/excluded` under a root line naming the
 * pattern, which never counts (countsFor), so it stays out of every total, chart, budget and alert. The dashboard shows
 * all excluded spend as ONE "Excluded" row (db.ts loadExcluded: these facts plus the card charges a spend source's rules exclude).
 * This is the one place the decision is made.
 */
export const EXCLUDED_SUFFIX = "/excluded";
/** The root line of a fact a pattern excluded: the pattern is its reason (the dashboard's Excluded row groups by it). */
export const patternLine = (pattern: string) => ({ kind: "other" as const, id: `pattern:${pattern}`, name: `Matches "${pattern}"` });

/** The source id excluded facts of a connector are stored under. */
export const excludedSource = (connector: string) => `${connector}${EXCLUDED_SUFFIX}`;

export const isExcludedSource = (connector: string) => connector.endsWith(EXCLUDED_SUFFIX);

/** Line-item kinds that name whose spend it is: the only names an exclusion pattern is matched against. */
const OWNER_KINDS: ReadonlySet<string> = new Set<ContributorKind>(["org", "account", "project", "repo", "key"]);

/** The first pattern a fact's path matches (an owner line item's name, case-insensitive substring), or null. */
export function excludedBy(f: Pick<FactInput, "path">, patterns: string[]): { pattern: string; name: string } | null {
  for (const p of patterns) {
    const needle = p.toLowerCase();
    const node = f.path.find((n) => OWNER_KINDS.has(n.kind) && n.name.toLowerCase().includes(needle));
    if (node) return { pattern: p, name: node.name };
  }
  return null;
}

/**
 * Splits a read into kept and excluded facts. Excluded facts get their pattern's line as the root (their own path
 * under it, so the matched names stay readable). Logs one debug line per matched name: pattern, facts, net.
 */
export function splitExcluded(facts: FactInput[], patterns: string[], connector: string, log: LogFn): { kept: FactInput[]; excluded: FactInput[] } {
  if (!patterns.length) return { kept: facts, excluded: [] };
  const kept: FactInput[] = [];
  const excluded: FactInput[] = [];
  const seen = new Map<string, { pattern: string; name: string; service: string; facts: number; net: number }>();
  for (const f of facts) {
    const m = excludedBy(f, patterns);
    if (!m) {
      kept.push(f);
      continue;
    }
    excluded.push({ ...f, path: [patternLine(m.pattern), ...f.path] });
    const k = `${f.service}|${m.pattern}|${m.name}`;
    const s = seen.get(k) ?? { pattern: m.pattern, name: m.name, service: f.service, facts: 0, net: 0 };
    s.facts++;
    s.net += f.net;
    seen.set(k, s);
  }
  for (const s of seen.values()) log({ event: "line_item_excluded", level: "debug", connector, service: s.service, pattern: s.pattern, name: s.name, facts: s.facts, net: Math.round(s.net * 100) / 100 });
  return { kept, excluded };
}
