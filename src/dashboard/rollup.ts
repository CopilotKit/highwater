import type { ContributorRow, FactRow, ServiceRow } from "../db.ts";
import { isExcludedSource } from "../spend/exclusions.ts";
import { countsTowardTotal, denseDays } from "../spend/series.ts";

/**
 * Net per contributor node per day, rolled up the contributor tree (a key's spend also counts for its
 * project and account). Counted facts only (the service's primary source); facts from other sources are
 * named in `otherSources`. Shared by both dashboard versions. Pure: no I/O.
 */
export interface Rollup {
  days: string[];
  /** Node id -> net per day, aligned with `days`. Only nodes that had a counted fact in the window. */
  net: Map<number, number[]>;
  byId: Map<number, ContributorRow>;
  /** A node and its parents, root first. */
  chain: (id: number) => ContributorRow[];
  otherSources: string[];
}

/** Line items that are how a service is paid, not what it is: v2 rolls through them (see `hide`). */
export const PAYMENT_KINDS: readonly string[] = ["card"];

/**
 * Every contributor of the services `pick` keeps (all of them by default), from `from` through `today`. `count` picks the
 * facts that are rolled up (default: the counted spend, its primary source); the others name their source in `otherSources`.
 * Nodes of a `hide` kind are taken out of each chain, so their children stand in their place (a card >
 * merchant charge becomes the merchant line). A fact with nothing left in its chain counts for one
 * "Charges" line of its service (a negative id, not a stored row).
 */
export function rollupContributors(services: ServiceRow[], contributors: ContributorRow[], facts: FactRow[], from: string, today: string, pick: (serviceId: string) => boolean = () => true, hide: readonly string[] = [], count: (f: FactRow, svc: ServiceRow | undefined) => boolean = countsTowardTotal): Rollup {
  const days = denseDays(from, today);
  const idx = new Map(days.map((d, i) => [d, i]));
  const svcById = new Map(services.map((s) => [s.id, s]));
  const byId = new Map(contributors.map((c) => [c.id, c]));
  const charges = new Map<string, ContributorRow>();
  const chargesOf = (service: string): ContributorRow => {
    let c = charges.get(service);
    if (!c) {
      c = { id: -(charges.size + 1), service, parent: null, kind: "other", name: "Charges", owner: null, firstSeen: null };
      charges.set(service, c);
      byId.set(c.id, c);
    }
    return c;
  };
  const cache = new Map<number, ContributorRow[]>();
  const chain = (leaf: number): ContributorRow[] => {
    let out = cache.get(leaf);
    if (out) return out;
    out = [];
    for (let c = byId.get(leaf); c; c = c.parent != null ? byId.get(c.parent) : undefined) out.unshift(c);
    if (hide.length) {
      const kept = out.filter((c) => !hide.includes(c.kind));
      // The node below a hidden one becomes a root: re-parent a copy, never the shared row.
      out = kept.map((c, i) => (i === 0 && c.parent != null ? { ...c, parent: null } : c));
      for (const c of out) byId.set(c.id, c);
      if (!out.length && leaf > 0) out = [chargesOf(byId.get(leaf)?.service ?? "")];
    }
    cache.set(leaf, out);
    return out;
  };
  const net = new Map<number, number[]>();
  const other = new Set<string>();
  for (const f of facts) {
    if (!pick(f.service)) continue;
    if (!count(f, svcById.get(f.service))) {
      // Excluded spend is the dashboard's one Excluded row (readExcluded), never a per-service "also seen" note.
      if (!isExcludedSource(f.connector)) other.add(f.connector);
      continue;
    }
    const i = idx.get(f.day);
    if (i == null) continue;
    for (const node of chain(f.contributor)) {
      let a = net.get(node.id);
      if (!a) net.set(node.id, (a = new Array(days.length).fill(0)));
      a[i] += f.net;
    }
  }
  return { days, net, byId, chain, otherSources: [...other].sort() };
}
