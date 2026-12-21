/**
 * SYNTHETIC month-end edge cases (invented vendors and amounts), each on its own service so one case never moves
 * another's numbers. Every service but the card-paid one is read from its vendor (depot here, standing in for any
 * usage API) and paid by card charges in the ledger (payment only). The clock is month-end-seed.ts ME_NOW (Dec 21 2026).
 */
import { parseConfig, type SpendConfig } from "../src/config/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { finishRun, startRun, syncRegistry, upsertFacts, type Db } from "../src/db.ts";
import { ME_NOW, ME_TODAY } from "./month-end-seed.ts";

export const EDGE_YAML = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  depot: { type: depot, price_per_minute: { default: 0.006 } }
  github: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
  brex: { type: brex, merchants: [{ match: "late", service: late }, { match: "annual", service: annual }] }
services:
  late: { name: Late Co, category: ci, primary_connector: depot }
  annual: { name: Annual Co, category: ci, primary_connector: depot }
  retry: { name: Retry Co, category: ci, primary_connector: github }
  slow: { name: Slow Co, category: ci, primary_connector: github }
  card-fees: { name: Card fees, category: dev-tools, cost_type: card, primary_connector: brex }
`;

export const edgeConfig = (): SpendConfig => parseConfig(EDGE_YAML);

const usage = (service: string, date: string, net: number): FactInput => ({
  service,
  date,
  kind: "usage",
  basis: "usage",
  path: [{ kind: "sku", id: "minutes", name: "minutes" }],
  list: net,
  discount: 0,
  net,
  currency: "USD",
  quantity: null,
  unit: null,
});

const charge = (service: string, date: string, item: string, net: number): FactInput => ({
  service,
  date,
  kind: "usage",
  basis: "charge",
  path: [{ kind: "other", id: item, name: item }],
  list: net,
  discount: 0,
  net,
  currency: "USD",
  quantity: null,
  unit: null,
});

/** A card charge booked to the card alone (no line item): the card is the service's contributor, its name admin only in an export. */
const cardOnly = (service: string, date: string, net: number): FactInput => ({
  service,
  date,
  kind: "usage",
  basis: "charge",
  path: [{ kind: "card", id: "card-ops", name: "Ops card" }],
  list: net,
  discount: 0,
  net,
  currency: "USD",
  quantity: null,
  unit: null,
});

/**
 * Late Co: Oct 1,000.00 and Nov 1,000.00 of usage. October's bill is paid late, on Dec 2 (inside both October's and
 * November's payment windows); November's is not paid yet. So November is unbilled, October is paid.
 * Annual Co: Nov 1,000.00 of usage, and a 12,000.00 annual prepayment charged Dec 5: November is 11,000.00 prepaid, a
 * credit that must not net against anything else's accrual.
 * Card fees (card-paid): a service whose NAME reads like a card field, paid on a card booked with no line item, so the
 * card ("Ops card") is its contributor.
 * Retry Co and Slow Co are vendor-reported dollars (github-type), where a month's usage is what its bill should be.
 * Retry Co: Sep, Oct and Nov 100.00 each. Charged Oct 2 100.00 (September), Nov 28 60.00 (part of October), and a Dec 3
 * retry of 40.00 for the rest of October. November is not paid yet.
 * Slow Co: Oct and Nov 100.00 each. October's bill is paid Dec 20, past its 45-day window. November is not paid yet.
 */
export async function seedEdge(db: Db, config: SpendConfig): Promise<void> {
  await syncRegistry(db, config);
  await upsertFacts(
    db,
    "depot",
    "metered",
    [
      usage("late", "2026-10-15", 1000),
      usage("late", "2026-11-15", 1000),
      usage("annual", "2026-11-15", 1000),
    ],
    2,
    ME_TODAY,
  );
  // Vendor-reported dollars (a github-type source): a month's usage is its bill, so a shortfall is still owed.
  await upsertFacts(
    db,
    "github",
    "metered",
    [usage("retry", "2026-09-15", 100), usage("retry", "2026-10-15", 100), usage("retry", "2026-11-15", 100), usage("slow", "2026-10-15", 100), usage("slow", "2026-11-15", 100)],
    2,
    ME_TODAY,
  );
  await upsertFacts(
    db,
    "brex",
    "card",
    [
      charge("late", "2026-12-02", "LATE CO", 1000),
      charge("annual", "2026-12-05", "ANNUAL CO", 12000),
      cardOnly("card-fees", "2026-11-03", 50),
      cardOnly("card-fees", "2026-10-03", 50),
      charge("retry", "2026-10-02", "RETRY CO", 100),
      charge("retry", "2026-11-28", "RETRY CO", 60),
      charge("retry", "2026-12-03", "RETRY CO", 40),
      charge("slow", "2026-12-20", "SLOW CO", 100),
    ],
    2,
    ME_TODAY,
  );
  const run = async (connector: string) => finishRun(db, await startRun(db, connector, new Date(ME_NOW.getTime() - 3_600_000)), true, 10, 0, ME_TODAY, null);
  for (const c of ["depot", "github", "brex"]) await run(c);
}
