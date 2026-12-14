import { isExcludedSource } from "./exclusions.ts";
import type { ContributorRule, SpendConfig } from "../config/index.ts";
import type { ContributorRow, FactRow, ServiceRow } from "../db.ts";
import { CONTRIBUTOR_KINDS } from "../taxonomy.ts";
import { addDays, addMonths, daysBetween, monthStart } from "../time.ts";
import { billingOf, paceAt, type Billing, type DailySeries, type Scope } from "./checks.ts";

export interface ScopedSeries {
  scope: Scope;
  series: DailySeries;
  /** Contributor scopes: the facts' connector, for budget matching. */
  connector: string | null;
  /** Contributor scopes: the contributor's display name. */
  name: string | null;
  /** Contributor scopes: the first day the contributor was seen, from all history (not the loaded window). */
  firstSeen: string | null;
}

export interface SeriesSet {
  first: string;
  last: string;
  /** Every scope, keyed by scope key. */
  all: Map<string, ScopedSeries>;
  services: ServiceRow[];
}

/** Every day from `start` to `end`, inclusive. */
export function denseDays(start: string, end: string): string[] {
  const n = daysBetween(start, end) + 1;
  return Array.from({ length: Math.max(0, n) }, (_, i) => addDays(start, i));
}

/** Glob with `*` only, case-insensitive. */
export function globMatch(pattern: string, text: string): boolean {
  const re = new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
  return re.test(text);
}

/** A config `connector` field (a connector id or a connector type) against the connector id of a fact. */
export function connectorMatches(config: SpendConfig, pattern: string, connectorId: string | null): boolean {
  return pattern === connectorId || pattern === config.connectors.find((c) => c.id === connectorId)?.type;
}

/**
 * The first `contributors` rule that matches a contributor node (connector, service, kind, name glob).
 * Rules that match by vendor `id` are not applied here: the stored contributor rows do not carry it.
 */
function ruleFor(config: SpendConfig, connector: string, service: string, node: ContributorRow): ContributorRule | undefined {
  return config.contributors.find((r) => {
    const m = r.match;
    if (m.id) return false;
    if (m.connector && !connectorMatches(config, m.connector, connector)) return false;
    if (m.service && m.service !== service) return false;
    if (m.kind && m.kind !== node.kind) return false;
    return !m.name || globMatch(m.name, node.name);
  });
}

/** A contributor node's own owner: its `contributors` rule's owner, else the stored one (null: neither). Shared with the dashboard. */
export function contributorOwner(config: SpendConfig, connector: string, service: string, node: ContributorRow): string | null {
  return ruleFor(config, connector, service, node)?.set.owner ?? node.owner ?? null;
}

/** Which facts count: the service's primary connector only (no double counting). Shared with the dashboard. */
export function countsTowardTotal(f: FactRow, svc: ServiceRow | undefined): boolean {
  return countsFor(f.connector, svc?.primaryConnector);
}

/**
 * The spend-source rule: a service with a primary connector counts that connector only; another source's
 * facts for it (e.g. the card charge that pays a vendor whose usage is read directly) are its payment, kept
 * for reconciliation and never added. A service with none counts every source.
 */
export function countsFor(connector: string, primary: string | null | undefined): boolean {
  // Excluded line items (spend/exclusions.ts) never count, whatever the spend source.
  if (isExcludedSource(connector)) return false;
  return !primary || primary === connector;
}

/** One read's facts per service, split into counted spend and payment-only (another source is primary). */
export function spendSourceCounts(config: SpendConfig, connector: string, facts: { service: string }[]): { counted: Record<string, number>; paymentOnly: Record<string, number> } {
  const primary = new Map(config.services.map((s) => [s.id, s.primary_connector]));
  const counted: Record<string, number> = {};
  const paymentOnly: Record<string, number> = {};
  for (const f of facts) {
    const m = countsFor(connector, primary.get(f.service)) ? counted : paymentOnly;
    m[f.service] = (m[f.service] ?? 0) + 1;
  }
  return { counted, paymentOnly };
}

/**
 * Build daily series for the company, each category, each service and each contributor of the kinds
 * a service checks (config `services.<id>.check_kinds`). List price sums `usage` facts only (credits,
 * refunds and tax never feed a baseline); net sums every kind (the bill).
 * Contributor series start on the first day with list price in the loaded window; a contributor's owner
 * is its `contributors` rule's owner, else the stored owner, else the service's. Contributor scopes are
 * keyed by the contributor id, so same-named contributors stay apart and a vendor rename keeps the key.
 */
export function buildSeries(config: SpendConfig, services: ServiceRow[], contributors: ContributorRow[], facts: FactRow[], today: string): SeriesSet {
  const svcById = new Map(services.map((s) => [s.id, s]));
  const svcCfg = new Map(config.services.map((s) => [s.id, s]));
  const catName = new Map(config.categories.map((c) => [c.id, c.name]));
  const byId = new Map(contributors.map((c) => [c.id, c]));
  const chainCache = new Map<number, ContributorRow[]>();
  const chain = (id: number): ContributorRow[] => {
    let ch = chainCache.get(id);
    if (ch) return ch;
    ch = [];
    for (let c = byId.get(id); c; c = c.parent != null ? byId.get(c.parent) : undefined) ch.unshift(c);
    chainCache.set(id, ch);
    return ch;
  };

  const used = facts.filter((f) => countsTowardTotal(f, svcById.get(f.service)));
  const first = used.reduce((m, f) => (f.day < m ? f.day : m), today);
  const last = today;
  const days = denseDays(first, last);
  const idx = new Map(days.map((d, i) => [d, i]));

  const acc = new Map<string, { scope: Scope; list: number[]; net: number[]; firstList: string | null; firstAny: string | null; connector: string | null; name: string | null; firstSeen: string | null }>();
  const get = (scope: Scope, connector: string | null = null, name: string | null = null, firstSeen: string | null = null) => {
    let a = acc.get(scope.key);
    if (!a) {
      a = { scope, list: new Array(days.length).fill(0), net: new Array(days.length).fill(0), firstList: null, firstAny: null, connector, name, firstSeen };
      acc.set(scope.key, a);
    }
    return a;
  };

  for (const f of used) {
    const i = idx.get(f.day);
    if (i == null) continue;
    const svc = svcById.get(f.service);
    const category = svc?.category ?? "uncategorized";
    const list = f.kind === "usage" ? f.list : 0;
    const targets: { scope: Scope; connector?: string; name?: string; firstSeen?: string | null }[] = [
      { scope: { key: "company", label: "All spend", level: "company", service: null, category: null, owner: null, kind: null } },
      { scope: { key: `category:${category}`, label: catName.get(category) ?? category, level: "category", service: null, category, owner: null, kind: null } },
      { scope: { key: serviceKey(f.service), label: svc?.name ?? f.service, level: "service", service: f.service, category, owner: svc?.owner ?? null, kind: null } },
    ];
    const kinds = svcCfg.get(f.service)?.check_kinds ?? [];
    if (kinds.length) {
      for (const node of chain(f.contributor)) {
        if (!kinds.includes(node.kind as (typeof kinds)[number])) continue;
        targets.push({
          scope: {
            key: contributorKey(f.service, node.kind, node.id),
            label: `${svc?.name ?? f.service} ${node.kind} ${node.name}`,
            level: "contributor",
            service: f.service,
            category,
            owner: contributorOwner(config, f.connector, f.service, node) ?? svc?.owner ?? null,
            kind: node.kind,
          },
          connector: f.connector,
          name: node.name,
          firstSeen: node.firstSeen,
        });
      }
    }
    for (const t of targets) {
      const a = get(t.scope, t.connector ?? null, t.name ?? null, t.firstSeen ?? null);
      a.list[i] += list;
      a.net[i] += f.net;
      if (list > 0 && (a.firstList == null || f.day < a.firstList)) a.firstList = f.day;
      if ((list !== 0 || f.net !== 0) && (a.firstAny == null || f.day < a.firstAny)) a.firstAny = f.day;
    }
  }

  const all = new Map<string, ScopedSeries>();
  for (const a of acc.values()) {
    // Contributors start when first seen; aggregates on their own first day with money in the loaded window.
    // Zero days padded before a scope's first spend would read as a month of history (month pace taking a few
    // days as "last month") or as a $0 baseline.
    const from = idx.get((a.scope.level === "contributor" ? a.firstList : a.firstAny) ?? last) ?? 0;
    all.set(a.scope.key, {
      scope: a.scope,
      connector: a.connector,
      name: a.name,
      firstSeen: a.firstSeen,
      series: { start: days[from] ?? last, days: days.slice(from), list: a.list.slice(from), net: a.net.slice(from) },
    });
  }
  return { first, last, all, services };
}

/** Sum of the last `n` days ending at `day` (inclusive). */
export function sumWindow(s: DailySeries, values: number[], day: string, n: number): number {
  const end = s.days.indexOf(day);
  if (end < 0) return 0;
  let sum = 0;
  for (let i = Math.max(0, end - n + 1); i <= end; i++) sum += values[i];
  return sum;
}

/** Month to date (net) through `day`. */
export function monthToDate(s: DailySeries, day: string): number {
  const first = monthStart(day);
  let sum = 0;
  for (let i = 0; i < s.days.length && s.days[i] <= day; i++) if (s.days[i] >= first) sum += s.net[i];
  return sum;
}

/** Net total of the calendar month before `day`'s month. */
export function lastMonthTotal(s: DailySeries, day: string): number {
  const first = monthStart(day);
  const prevFirst = addMonths(first, -1);
  let sum = 0;
  for (let i = 0; i < s.days.length; i++) if (s.days[i] >= prevFirst && s.days[i] < first) sum += s.net[i];
  return sum;
}

/**
 * Month-end projection, as the month pace check makes it (checks.ts paceAt): a monthly bill's month to date; metered
 * spend's month to date plus the average of the last 7 days (or fewer), first-of-month fees left out.
 */
export function monthProjection(s: DailySeries, day: string, billing: Billing = "metered"): number {
  const end = s.days.indexOf(day);
  const mtd = monthToDate(s, day);
  return end < 0 ? mtd : paceAt(s, end, mtd, billing);
}

/**
 * How a scope is billed: its service's cost type (card and invoice services are monthly bills). Company and category
 * scopes mix both and are treated as metered (they are not in the default trend scopes).
 */
export function scopeBilling(services: ServiceRow[], scope: Pick<Scope, "service">): Billing {
  return scope.service ? billingOf(services.find((s) => s.id === scope.service)?.costType) : "metered";
}

/**
 * Whether spike and week over week check a scope: metered scopes only. A card or invoice service is billed now and then
 * (usually once a month), so a charge day is never a daily rate (a monthly prepayment against a month of $0 days is not a spike).
 * evaluateTrends, the dashboard's spike days and the close reason of an open alert (evaluate.ts trendScope) all ask here.
 */
export const trendChecked = (services: ServiceRow[], scope: Pick<Scope, "service">): boolean => scopeBilling(services, scope) === "metered";

/** A service's scope key: the format keyService reads back. */
export const serviceKey = (service: string): string => `service:${service}`;

/** A contributor's scope key: the format keyService reads back. `id` is the contributor's row id (contributor.id, bigserial). */
export const contributorKey = (service: string, kind: string, id: number): string => `contributor:${service}:${kind}:${id}`;

/**
 * A contributor scope key split as built: `contributor:<service>:<kind>:<row id>`. The kind is one of CONTRIBUTOR_KINDS
 * and the row id is digits, so the service is everything between, whatever ":" it holds.
 */
const CONTRIBUTOR_KEY = new RegExp(`^contributor:(.+):(?:${CONTRIBUTOR_KINDS.join("|")}):\\d+$`);

/**
 * The registered service a service or contributor scope key belongs to; null for company and category keys and for a
 * service not in `services` (the rows, or their ids as a set, for a caller that asks for many keys). The key is split
 * by its format, then looked up exactly: a service id holding ":" (a connector's `service` option is free text), or one
 * that is another's id plus ":card", cannot take another's keys.
 */
export function keyService(services: readonly ServiceRow[] | ReadonlySet<string>, key: string): string | null {
  const id = key.startsWith("service:") ? key.slice("service:".length) : CONTRIBUTOR_KEY.exec(key)?.[1];
  if (id == null) return null;
  return ("has" in services ? services.has(id) : services.some((s) => s.id === id)) ? id : null;
}

/** Contributor scopes of one service and kind, ranked by list price over the last `days` days. */
export function topContributors(set: SeriesSet, service: string, kind: string, day: string, n: number, days = 28): ScopedSeries[] {
  return [...set.all.values()]
    .filter((x) => x.scope.level === "contributor" && x.scope.service === service && x.scope.kind === kind)
    .map((x) => ({ x, v: sumWindow(x.series, x.series.list, day, days) }))
    .sort((a, b) => b.v - a.v)
    .slice(0, n)
    .map((r) => r.x);
}

/** The contributor of a service with the most list-price spend on `day`. */
export function topOnDay(set: SeriesSet, service: string, day: string): { label: string; name: string; kind: string; list: number } | null {
  let best: { label: string; name: string; kind: string; list: number } | null = null;
  for (const x of set.all.values()) {
    if (x.scope.level !== "contributor" || x.scope.service !== service) continue;
    const i = x.series.days.indexOf(day);
    const v = i >= 0 ? x.series.list[i] : 0;
    if (v > 0 && (!best || v > best.list)) best = { label: x.scope.label, name: x.name ?? x.scope.label, kind: x.scope.kind ?? "", list: v };
  }
  return best;
}
