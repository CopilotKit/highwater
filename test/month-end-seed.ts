/**
 * A SYNTHETIC month-end data set shaped like a real GitHub, Depot and Brex install: invented amounts, repos, cards and
 * people. GitHub Actions and Depot are read from their own APIs (usage, on the day it happened); the card ledger has
 * their card charges, which pay them and are never counted. GitHub's card is charged mid-month (the 22nd, the 27th) and
 * on Dec 3; Depot's early in the next month. A card-paid service is counted from its charges. The clock is pinned to
 * Dec 21 2026, 11:00 AM PST, so November is the last closed month.
 */
import { parseConfig, type SpendConfig } from "../src/config/index.ts";
import type { FactInput, HeldChargeInput } from "../src/connectors/types.ts";
import { PERSONAL_REASON } from "../src/connectors/spend-source/classify.ts";
import { finishRun, startRun, syncRegistry, upsertFacts, upsertHeldCharges, type Db } from "../src/db.ts";

export const ME_YAML = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
people:
  alex: { name: Alex Example, team: platform }
connectors:
  github: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
  depot: { type: depot, price_per_minute: { default: 0.006 } }
  brex: { type: brex, merchants: [{ match: "^github", service: github-actions }, { match: "depot", service: depot }, { match: "example saas", service: saas }] }
services:
  github-actions: { name: GitHub Actions, category: ci, owner: alex, primary_connector: github, check_kinds: [repo, sku] }
  depot: { name: Depot, category: ci, primary_connector: depot }
  saas: { name: Example SaaS, category: dev-tools, cost_type: card, primary_connector: brex }
`;

export const meConfig = (): SpendConfig => parseConfig(ME_YAML);

/** The pinned clock: Monday Dec 21 2026, 11:00 AM PST. */
export const ME_NOW = new Date("2026-12-21T19:00:00Z");
export const ME_TODAY = "2026-12-21";

/** The person and card strings no non-admin export may carry. */
export const PRIVATE_STRINGS = ["Ada Lovelace", "Grace Hopper", "Ops card", "4242", "Alex Example"];

const usage = (service: string, date: string, repo: string, sku: string, net: number): FactInput => ({
  service,
  date,
  kind: "usage",
  basis: "usage",
  path: [
    { kind: "repo", id: repo, name: repo },
    { kind: "sku", id: sku, name: sku },
  ],
  list: net,
  discount: 0,
  net,
  currency: "USD",
  quantity: null,
  unit: null,
});

/** A Brex card charge: the leaf is the card (admin only on an export), the line item under it. */
const charge = (service: string, date: string, item: string, net: number): FactInput => ({
  service,
  date,
  kind: "usage",
  basis: "charge",
  path: [
    { kind: "card", id: "card-ops", name: "Ops card" },
    { kind: "other", id: item, name: item },
  ],
  list: net,
  discount: 0,
  net,
  currency: "USD",
  quantity: null,
  unit: null,
});

const held = (id: string, date: string, merchant: string, amount: number, holder: string): HeldChargeInput => ({
  externalId: id,
  date,
  merchant,
  mcc: null,
  card: "4242",
  amount,
  currency: "USD",
  disposition: "excluded",
  reason: PERSONAL_REASON,
  detail: "drugstore (MCC 5912)",
  cardLast4: "4242",
  cardholder: holder,
});

/**
 * What the seed books, by usage month (US dollars):
 *   GitHub Actions  Sep 1,564.50  Oct 1,722.85  Nov 35,029.05  Dec 1–21 57,708.34
 *     card: Sep 23 1,117.39 (Aug)  Oct 22 1,506.30 (Sep)  Nov 27 1,780.04 (Oct)  Dec 3 1,200.00 (Nov)
 *   Depot (estimate) Oct 6,452.81  Nov 4,581.29  Dec 47,610.99
 *     card: Nov 2 6,055.85 (Oct)  Dec 3 4,559.41 (Nov)
 *   Example SaaS (card-paid): Oct 5 300.00, Nov 5 300.00, Dec 5 300.00
 */
export async function seedMonthEnd(db: Db, config: SpendConfig): Promise<void> {
  await syncRegistry(db, config);
  await upsertFacts(db, "github", "metered", [
    usage("github-actions", "2026-09-15", "web", "Actions Linux", 1564.5),
    usage("github-actions", "2026-10-15", "web", "Actions Linux", 1722.85),
    usage("github-actions", "2026-11-10", "api", "Actions Linux 16-core", 20000),
    usage("github-actions", "2026-11-20", "api", "Actions Linux 16-core", 15029.05),
    usage("github-actions", "2026-12-05", "api", "Actions Linux 16-core", 57708.34),
  ], 2, ME_TODAY);
  await upsertFacts(db, "depot", "metered", [
    usage("depot", "2026-10-12", "example-org/web", "runner minutes", 6452.81),
    usage("depot", "2026-11-12", "example-org/web", "runner minutes", 4581.29),
    usage("depot", "2026-12-10", "example-org/api", "runner minutes", 47610.99),
  ], 2, ME_TODAY);
  await upsertFacts(db, "brex", "card", [
    charge("github-actions", "2026-09-23", "GITHUB, INC.", 1117.39),
    charge("github-actions", "2026-10-22", "GITHUB, INC.", 1506.3),
    charge("github-actions", "2026-11-27", "GITHUB, INC.", 1780.04),
    charge("github-actions", "2026-12-03", "GITHUB, INC.", 1200),
    charge("depot", "2026-11-02", "DEPOT.DEV", 6055.85),
    charge("depot", "2026-12-03", "DEPOT.DEV", 4559.41),
    charge("saas", "2026-10-05", "EXAMPLE SAAS", 300),
    charge("saas", "2026-11-05", "EXAMPLE SAAS", 300),
    charge("saas", "2026-12-05", "EXAMPLE SAAS", 300),
  ], 2, ME_TODAY);
  // Personal-looking charges: their holders and card are admin only, on screen and in an export.
  await upsertHeldCharges(db, "brex", [held("p1", "2026-11-09", "CVS/PHARMACY #01234", 4.19, "Ada Lovelace"), held("p2", "2026-11-14", "CVS/PHARMACY #01234", 9.99, "Grace Hopper")]);
  // The card ledger's charges for the card-paid service (what the admin-only By person card reads): a holder and a card.
  await db.query(
    `insert into card_charge (connector, external_id, service_id, day, amount, card, card_last4, cardholder, item)
     values ('brex', 'saas-11', 'saas', '2026-11-05', 300, 'Ops card', '4242', 'Grace Hopper', 'Team plan')
     on conflict do nothing`,
  );
  const run = async (connector: string) => finishRun(db, await startRun(db, connector, new Date(ME_NOW.getTime() - 3_600_000)), true, 10, 0, ME_TODAY, null);
  for (const c of ["github", "depot", "brex"]) await run(c);
}
