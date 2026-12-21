import type { SpendConfig } from "../config/index.ts";
import type { Db, FactRow } from "../db.ts";
import { addMonths, monthStart } from "../time.ts";
import { EXCLUDED_SUFFIX, excludedSource } from "./exclusions.ts";

/**
 * Card charges that a vendor's own usage connector does not cover (a plan, seats), counted as spend.
 *
 * A service with a primary connector counts that connector only, and the card charges that pay the vendor are payment
 * only (series.ts countsFor). That is right for the metered usage the connector reads, but a vendor such as GitHub also
 * charges the same card for what its usage report never shows: plan seats. Those dollars were counted nowhere.
 *
 * The rule, for a connector that is charged in arrears (ConnectorDescription.chargedInArrears), over all of its history:
 * each calendar month of the connector's usage (every service it is primary for) is owed once the month has closed.
 * The card charges to those services, oldest first, pay what is owed first. The part of a charge that is more than
 * what is owed (unpaid usage of closed months) is not usage the connector reports: it is counted, on the charge's day,
 * under the charge's own line item. A refund takes back what was counted first, then is owed again.
 *
 * So the metered usage is counted once (from the connector) and never again from the card, the counted part is never
 * more than what was charged, and nothing is listed by hand. Charges in the connector's first month, or before it, pay
 * usage it never read, so they stay payment only; its first month counts only when it starts on the 1st.
 */

/** One day's card charges to one service and line item (payment-only facts), as stored. */
export interface CardDay {
  service: string;
  day: string;
  contributor: number;
  net: number;
}

/** What one arrears connector's rule reads: its net usage per month and the card charges that pay it. */
export interface UncoveredInput {
  /** The connector id (the services' primary connector). */
  connector: string;
  /** Its net usage by calendar month (the month's first day), every service it is primary for. */
  usage: Map<string, number>;
  /** The card charges to those services, by day and line item. */
  charges: CardDay[];
}

const cents = (n: number) => Math.round(n * 100);

/**
 * The counted part of the card charges, as facts of the connector (so every total counts them), on the charge's day and
 * under the charge's own line item. Pure.
 */
export function uncoveredCharges(i: UncoveredInput): FactRow[] {
  const months = [...i.usage.keys()].sort();
  if (!months.length) return [];
  // The first whole month the connector read: its first month only when its first day is the 1st (usage is by day).
  const first = months[0];
  const out: FactRow[] = [];
  let owed = 0; // cents of closed-month usage not paid yet
  let added = first; // months before this one are added to `owed`
  const counted = new Map<string, number>(); // cents counted so far per service
  const charges = [...i.charges].sort((a, b) => a.day.localeCompare(b.day) || a.service.localeCompare(b.service) || a.contributor - b.contributor);
  for (const c of charges) {
    const month = monthStart(c.day);
    // A charge in the connector's first month (or before) pays usage it never read.
    if (month <= first) continue;
    for (; added < month; added = addMonths(added, 1)) owed += cents(i.usage.get(added) ?? 0);
    const amount = cents(c.net);
    let extra = 0;
    if (amount > 0) {
      const paid = Math.min(Math.max(owed, 0), amount);
      owed -= paid;
      extra = amount - paid;
    } else if (amount < 0) {
      // A refund takes back what was counted for the service first; the rest is owed again.
      const back = Math.min(counted.get(c.service) ?? 0, -amount);
      owed += -amount - back;
      extra = -back;
    }
    if (extra === 0) continue;
    counted.set(c.service, (counted.get(c.service) ?? 0) + extra);
    out.push({ service: c.service, connector: i.connector, day: c.day, kind: "usage", basis: "usage", list: extra / 100, net: extra / 100, contributor: c.contributor, uncovered: true });
  }
  return out;
}

/** The enabled connectors charged in arrears (ConnectorDescription.chargedInArrears). */
export function arrearsConnectors(config: Pick<SpendConfig, "connectors">): string[] {
  return config.connectors.filter((k) => k.enabled && k.connector.describe.chargedInArrears).map((k) => k.id);
}

/**
 * Every arrears connector's uncovered card charges over all of its stored history (the rule needs every month; a page
 * shows the days it reads), from `fromDay` on. Two aggregate reads, bounded by the number of months and charge days.
 */
export async function loadUncovered(db: Db, connectors: readonly string[], fromDay: string): Promise<FactRow[]> {
  if (!connectors.length) return [];
  const [usage, charges] = await Promise.all([
    // The usage the card pays includes the connector's excluded line items (`<id>/excluded`): the vendor bills them on
    // the same charge, so they are owed too (they still count nowhere).
    db.query<{ connector: string; month: string; net: number }>(
      `select case when connector = any($1) then connector else left(connector, length(connector) - length($3)) end as connector,
              to_char(date_trunc('month', day), 'YYYY-MM-DD') as month, sum(net_amount)::float8 as net
         from spend_fact where connector = any($1) or connector = any($2) group by 1, 2`,
      [connectors, connectors.map(excludedSource), EXCLUDED_SUFFIX],
    ),
    db.query<{ primary_connector: string; service_id: string; day: string; contributor_id: number; net: number }>(
      `select s.primary_connector, f.service_id, f.day::text as day, f.contributor_id, sum(f.net_amount)::float8 as net
         from spend_fact f join service s on s.id = f.service_id
        where s.primary_connector = any($1) and f.connector <> s.primary_connector and f.basis = 'charge'
          and right(f.connector, length($2)) <> $2
        group by s.primary_connector, f.service_id, f.day, f.contributor_id`,
      [connectors, EXCLUDED_SUFFIX],
    ),
  ]);
  const out: FactRow[] = [];
  for (const connector of connectors) {
    // A connector's first stored month is whole only from its 1st: before that, its usage is not all read.
    const months = usage.rows.filter((r) => r.connector === connector).map((r) => [r.month, Number(r.net)] as const);
    const firstDay = (await db.query<{ d: string | null }>("select min(day)::text as d from spend_fact where connector = $1", [connector])).rows[0]?.d ?? null;
    if (!firstDay) continue;
    const whole = firstDay.endsWith("-01") ? monthStart(firstDay) : addMonths(monthStart(firstDay), 1);
    const map = new Map(months.filter(([m]) => m >= whole));
    if (!map.has(whole)) map.set(whole, 0);
    const days = charges.rows.filter((r) => r.primary_connector === connector).map((r) => ({ service: r.service_id, day: r.day, contributor: Number(r.contributor_id), net: Number(r.net) }));
    for (const f of uncoveredCharges({ connector, usage: map, charges: days })) if (f.day >= fromDay) out.push(f);
  }
  return out;
}
