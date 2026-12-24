import { PERSONAL_REASON } from "../connectors/spend-source/classify.ts";
import { CASH_BASES } from "../connectors/types.ts";
import { EXCLUDED_SUFFIX } from "../spend/exclusions.ts";
import { loadUncovered } from "../spend/uncovered.ts";
import { countReviewedCharges, lastRuns, loadCardPeople, type CardPersonRow, loadCards, loadExcluded, loadPersonalCharges, loadContributors, loadReported, type ReportedRow, loadFacts, loadRecentPaymentEvents, loadServices, type CardRow, type ContributorRow, type Db, type ExcludedSpend, type FactRow, type PersonalCharge, type PaymentEventRow, type RunInfo, type ServiceRow } from "../db.ts";
import { loadRecentAlerts } from "../spend/alert-store.ts";
import type { AlertRow } from "../spend/alerts.ts";

/**
 * The dashboard's reads: the one place the web pages touch the database. SELECT only (the web service
 * runs as a read-only login), parameterized, and bounded by a date window or a row limit.
 */

/** At most this many alerts on the Alerts page (open first, then the newest closed). */
export const ALERT_LIMIT = 200;
/** At most this many payment events on the Payment health page. */
export const PAYMENT_EVENT_LIMIT = 100;
/** Payment event types the Payment health page lists. "succeeded" is read only to settle earlier failures. */
export const PAYMENT_TYPES = ["failed", "declined", "past_due", "limit_warning", "succeeded"] as const;

/** Facts from `fromDay` on, with the services and contributors they point at. */
export interface SpendRead {
  services: ServiceRow[];
  contributors: ContributorRow[];
  facts: FactRow[];
  /**
   * Every card charge and invoice ever stored (not excluded), by service, source and day: what Cash pairs (v2 model.ts
   * cashByService), so which charge paid which invoice does not depend on the window. Absent: the facts are used.
   */
  payments?: PaymentRow[];
}

/** A day's card charges or invoices of one service from one source. */
export interface PaymentRow {
  service: string;
  connector: string;
  day: string;
  basis: "charge" | "invoice";
  net: number;
}

/** Every card charge and invoice (CASH_BASES), excluded line items aside: one aggregate, a row per service, source, day and basis. */
export async function readPayments(db: Db): Promise<PaymentRow[]> {
  const r = await db.query<{ service_id: string; connector: string; day: string; basis: "charge" | "invoice"; net: number }>(
    `select service_id, connector, day::text as day, basis, sum(net_amount)::float8 as net
       from spend_fact where basis = any($1) and right(connector, length($2)) <> $2
      group by service_id, connector, day, basis`,
    [[...CASH_BASES], EXCLUDED_SUFFIX],
  );
  return r.rows.map((x) => ({ service: x.service_id, connector: x.connector, day: x.day, basis: x.basis, net: Number(x.net) }));
}

/**
 * `arrears`: the connectors charged in arrears (spend/uncovered.ts arrearsConnectors): their card charges beyond the
 * closed usage they pay (a plan, seats) are read as counted facts of the connector, beside the stored facts.
 */
export async function readSpend(db: Db, fromDay: string, arrears: readonly string[] = []): Promise<SpendRead> {
  const [services, contributors, facts, uncovered, payments] = await Promise.all([loadServices(db), loadContributors(db), loadFacts(db, fromDay), loadUncovered(db, arrears, fromDay), readPayments(db)]);
  return { services, contributors, facts: uncovered.length ? [...facts, ...uncovered] : facts, payments };
}

/**
 * Each connector's first day of stored spend (a vendor day, YYYY-MM-DD). Before it a source has no data, which is
 * not the same as no spend: a comparison with a window that starts earlier is incomplete. One row per connector.
 */
export async function readCoverage(db: Db): Promise<Map<string, string>> {
  const r = await db.query<{ connector: string; first_day: string }>("select connector, to_char(min(day), 'YYYY-MM-DD') as first_day from spend_fact group by connector");
  return new Map(r.rows.map((x) => [x.connector, x.first_day]));
}

/** What the charts know about a service over all of its stored history, not only the window a page reads. */
export interface ServiceProfile {
  /** All-time spend from its primary source (every source when it has none), by size: what orders its chart color. */
  total: number;
  /** It has ever had a card charge or an invoice (excluded line items aside): when it has none this period, it is paid later, not unpaid. */
  paid: boolean;
}

/**
 * The spend-source rule in SQL (spend/series.ts countsFor): a row from `connector` counts as its service's spend when it
 * is not an excluded line item (its source does not end in EXCLUDED_SUFFIX, as isExcludedSource tests) and the service
 * (`primary`, its primary_connector column) names no primary connector, or names that one. Both arguments are column
 * references, never input; EXCLUDED_SUFFIX is a constant with no quote in it.
 */
export const fromSpendSource = (connector: string, primary: string): string =>
  `(right(${connector}, ${EXCLUDED_SUFFIX.length}) <> '${EXCLUDED_SUFFIX}' and (${primary} is null or ${connector} = ${primary}))`;

/** Each service's ServiceProfile, one row per service with stored spend: one aggregate over every fact. */
export async function readServiceProfiles(db: Db): Promise<Map<string, ServiceProfile>> {
  const r = await db.query<{ service_id: string; total: number; paid: boolean }>(
    `select f.service_id,
            coalesce(sum(abs(f.net_amount)) filter (where ${fromSpendSource("f.connector", "s.primary_connector")}), 0)::float8 as total,
            coalesce(bool_or(f.basis = any($1) and right(f.connector, length($2)) <> $2), false) as paid
       from spend_fact f join service s on s.id = f.service_id
      group by f.service_id`,
    [[...CASH_BASES], EXCLUDED_SUFFIX],
  );
  return new Map(r.rows.map((x) => [x.service_id, { total: Number(x.total), paid: x.paid }]));
}

export function readAlerts(db: Db, closedSince: string): Promise<AlertRow[]> {
  return loadRecentAlerts(db, closedSince, ALERT_LIMIT);
}

export function readPaymentEvents(db: Db, since: Date): Promise<PaymentEventRow[]> {
  return loadRecentPaymentEvents(db, since, PAYMENT_TYPES, PAYMENT_EVENT_LIMIT);
}

export function readCards(db: Db): Promise<CardRow[]> {
  return loadCards(db);
}

export function readRuns(db: Db): Promise<Map<string, RunInfo>> {
  return lastRuns(db);
}

/** The dashboard's one Excluded row: all spend kept out of the totals, by reason, then account or merchant. */
export function readExcluded(db: Db, fromDay: string, toDay: string): Promise<ExcludedSpend> {
  return loadExcluded(db, fromDay, toDay);
}

/**
 * Personal-looking card charges (excluded as PERSONAL_REASON) posted in [fromDay, toDay]: the overview's last section.
 * A charge marked as company in the dashboard (charge_review) is left out, unless the config's reviewed_charges name
 * it (`configured`: their ids; the config wins). With `businessIds`, the charges reviewed as business come too, marked
 * `reviewed` (db.ts loadPersonalCharges), to match their refunds.
 */
export function readPersonal(db: Db, fromDay: string, toDay: string, configured: string[] = [], businessIds: string[] | null = null): Promise<PersonalCharge[]> {
  return loadPersonalCharges(db, PERSONAL_REASON, fromDay, toDay, configured, businessIds);
}

/**
 * How many charges (not refunds or credits) posted in [fromDay, toDay] were reviewed as business: by the config (`businessIds`, of the ids
 * its reviewed_charges name, `configured`) or marked as company in the dashboard.
 */
export function readReviewedCount(db: Db, businessIds: string[], configured: string[], fromDay: string, toDay: string): Promise<number> {
  return countReviewedCharges(db, businessIds, configured, fromDay, toDay);
}

/**
 * A push source's reported usage (e.g. Claude Code's) over [fromDay, toDay] (local days), by model and metric; with
 * `byPerson` (admins only) also by person. Without it the person is not read at all.
 */
export function readReported(db: Db, connector: string, fromDay: string, toDay: string, byPerson: boolean): Promise<ReportedRow[]> {
  return loadReported(db, connector, fromDay, toDay, byPerson);
}

/**
 * A card-paid service's charges posted in [fromDay, toDay] by cardholder, card and line item: the drill-down's By person
 * card. Admins only: the caller reads it for an admin and for no one else, so a member's request never reads a name.
 */
export function readCardPeople(db: Db, service: string, connector: string, fromDay: string, toDay: string): Promise<CardPersonRow[]> {
  return loadCardPeople(db, service, connector, fromDay, toDay);
}
