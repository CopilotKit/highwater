/**
 * A SYNTHETIC data set for the dashboard: invented services, repos, cards and amounts, relative to
 * `today` (a UTC billing day). Used by the dashboard tests and to look at the pages locally.
 */
import { parseConfig, type SpendConfig } from "../src/config/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { finishRun, startRun, syncRegistry, upsertCards, upsertFacts, upsertPaymentEvents, type Db } from "../src/db.ts";
import { recordAction, saveAlert } from "../src/spend/alert-store.ts";
import type { AlertRow } from "../src/spend/alerts.ts";
import { contributorKey, denseDays } from "../src/spend/series.ts";
import { addDays } from "../src/time.ts";
import { Level, type LevelValue } from "../src/types.ts";

export const DASH_YAML = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
people:
  alex: { name: Alex, team: platform }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
  builds: { type: depot, price_per_minute: { default: 0.004 } }
  cards: { type: brex, merchants: [{ match: "example hosting", service: hosting }] }
services:
  ci-runner: { name: CI runner, category: ci, owner: alex, primary_connector: ci, check_kinds: [repo, sku] }
  build-cache: { name: Build cache, category: ci, primary_connector: builds }
  hosting: { name: Hosting, category: cloud, cost_type: card, primary_connector: cards }
  quiet-tool: { name: Quiet tool, category: ci, primary_connector: ci }
`;

export const dashConfig = (): SpendConfig => parseConfig(DASH_YAML);

/** The CI runner's card charge today: less than last month's CI usage (about $1,500), so it is payment only. */
export const CI_CHARGE = 987;

/** A repo whose name must come out escaped. */
export const HOSTILE_REPO = `<img src=x onerror=alert(1)>`;

const ci = (date: string, repo: string, sku: string, net: number): FactInput => ({
  service: "ci-runner",
  date,
  kind: "usage",
  basis: "usage",
  path: [
    { kind: "repo", id: repo, name: repo },
    { kind: "sku", id: sku, name: sku },
  ],
  list: net * 1.25,
  discount: net * 0.25,
  net,
  currency: "USD",
  quantity: null,
  unit: null,
});

/** What the seed wrote, so tests can compute expected values on their own. */
export interface Seeded {
  facts: { connector: string; fact: FactInput }[];
  today: string;
}

/** Fill an empty, migrated database with the synthetic set. */
export async function seedDashboard(db: Db, config: SpendConfig, today: string, now: Date): Promise<Seeded> {
  await syncRegistry(db, config);
  const from = addDays(`${addDays(`${today.slice(0, 7)}-01`, -1).slice(0, 7)}-01`, -10);
  const days = denseDays(from, today);
  const ciFacts: FactInput[] = [];
  const buildFacts: FactInput[] = [];
  const cardFacts: FactInput[] = [];
  days.forEach((d, i) => {
    const wobble = [1, 1.1, 0.9, 1.05, 0.95, 1.2, 0.8][i % 7];
    ciFacts.push(ci(d, "web", "linux-2core", 40 * wobble), ci(d, "docs", "linux-2core", 12 * wobble));
    // A new big runner in the last 10 days.
    if (i >= days.length - 10) ciFacts.push(ci(d, "api", "linux-16core", 180 + i));
    if (i === days.length - 3) ciFacts.push(ci(d, HOSTILE_REPO, "linux-2core", 3));
    buildFacts.push({ service: "build-cache", date: d, kind: "usage", basis: "usage", path: [{ kind: "project", id: "p1", name: "monorepo" }], list: 20 * wobble, discount: 0, net: 20 * wobble, currency: "USD", quantity: null, unit: null });
    if (d.endsWith("-03")) cardFacts.push({ service: "hosting", date: d, kind: "usage", basis: "charge", path: [{ kind: "card", id: "card-ops", name: "Ops card" }, { kind: "other", id: "example-hosting", name: "Example Hosting" }], list: 450, discount: 0, net: 450, currency: "USD", quantity: null, unit: null });
  });
  // A card charge for the CI runner from the card source: it pays last month's usage (no more than it), so it is kept
  // for reconciliation and cash, never counted as spend (spend/uncovered.ts counts only a charge beyond the closed usage).
  cardFacts.push({ service: "ci-runner", date: today, kind: "usage", basis: "charge", path: [{ kind: "card", id: "card-ops", name: "Ops card" }], list: CI_CHARGE, discount: 0, net: CI_CHARGE, currency: "USD", quantity: null, unit: null });
  await upsertFacts(db, "ci", "metered", ciFacts, 2, today);
  await upsertFacts(db, "builds", "metered", buildFacts, 2, today);
  await upsertFacts(db, "cards", "card", cardFacts, 2, today);

  // Sources: ci and builds fresh, cards stale with an error.
  const run = async (connector: string, hoursAgo: number, ok: boolean, error: string | null) =>
    finishRun(db, await startRun(db, connector, new Date(now.getTime() - hoursAgo * 3_600_000)), ok, 10, 0, ok ? today : null, error);
  await run("ci", 1, true, null);
  await run("builds", 1.5, true, null);
  await run("cards", 60, true, null);
  await run("cards", 1, false, "HTTP 503 from the card API");

  const alert = (key: string, check: string, scopeKey: string, label: string, level: LevelValue, opened: string, text: string): AlertRow => ({
    id: null, alertKey: key, check, scopeKey, scopeLabel: label, level, peakLevel: level, sentLevel: Level.OK, state: "open", openedOn: opened, lastFlaggedOn: today,
    closedOn: null, closeReason: null, actionOn: null, actionBy: null, evidence: { text }, owner: "alex", notionPageId: null, lastSentDay: null,
  });
  await saveAlert(db, alert("spike|service:ci-runner|a", "spike", "service:ci-runner", "CI runner", Level.CRITICAL, addDays(today, -9), "CI runner is 4.1x its usual day"));
  // A contributor's key holds its row id (series.ts contributorKey), as the collector writes it.
  const api = (await db.query<{ id: number }>("select id from contributor where service_id = 'ci-runner' and kind = 'repo' and name = 'api'")).rows[0].id;
  const apiKey = contributorKey("ci-runner", "repo", Number(api));
  const ack = await saveAlert(db, alert(`new_spender|${apiKey}|a`, "new_spender", apiKey, "CI runner repo api", Level.WARN, addDays(today, -9), "new repo api spent $189"));
  await recordAction(db, ack, "acknowledged", addDays(today, -8), "sam@example.com");
  const closed = await saveAlert(db, alert("month_pace|service:build-cache|a", "month_pace", "service:build-cache", "Build cache", Level.URGENT, addDays(today, -20), "on pace for 140% of last month"));
  await recordAction(db, closed, "closed", addDays(today, -5), "alex@example.com");
  await saveAlert(db, { ...alert("spike|service:hosting|old", "spike", "service:hosting", "Hosting", Level.WARN, addDays(today, -80), "old"), state: "closed", closedOn: addDays(today, -70), closeReason: "back in range" });

  await upsertPaymentEvents(db, "cards", [
    { externalId: "ev-1", vendor: "Example Hosting", type: "declined", amount: 450, currency: "USD", card: "Ops card", summary: "card declined: limit reached", seenAt: new Date(now.getTime() - 26 * 3_600_000) },
    { externalId: "ev-2", vendor: "Example Mail", type: "failed", amount: 19.5, currency: "USD", card: "Ops card", summary: "payment failed", seenAt: new Date(now.getTime() - 5 * 86_400_000) },
    { externalId: "ev-3", vendor: "Example Mail", type: "succeeded", amount: 19.5, currency: "USD", card: "Ops card", summary: "payment received", seenAt: new Date(now.getTime() - 4 * 86_400_000) },
    { externalId: "ev-old", vendor: "Example Old", type: "failed", amount: 1, currency: "USD", card: null, summary: "long ago", seenAt: new Date(now.getTime() - 90 * 86_400_000) },
    // A card decline that names its card's last four and holder (admin only): what the merchant tried, and why.
    { externalId: "ev-4", vendor: "Example Suite", type: "declined", amount: 30.94, currency: "USD", card: "Eng card", cardLast4: "4242", cardholder: "Robin Example", reason: "card budget limit reached", summary: "card declined at EXAMPLE*SUITE", seenAt: new Date(now.getTime() - 3 * 3_600_000) },
    // A card check: the card ledger says the merchant tried $0.00. Not a failed payment, so not a payment problem.
    { externalId: "ev-5", vendor: "Example Store", type: "declined", amount: 0, currency: "USD", card: "Eng card", reason: "invalid expiration date", summary: "card declined at EXAMPLE*CARDCHECK", attempted: true, seenAt: new Date(now.getTime() - 2 * 3_600_000) },
  ]);
  await upsertCards(db, "cards", [
    { externalId: "card-ops", name: "Ops card", limit: 5000, available: 400, period: "monthly", currency: "USD" },
    { externalId: "card-dev", name: "Dev card", limit: 2000, available: 1500, period: "monthly", currency: "USD" },
  ]);
  await db.query("update card set service_id = 'hosting' where external_id = 'card-ops'");

  return {
    today,
    facts: [...ciFacts.map((fact) => ({ connector: "ci", fact })), ...buildFacts.map((fact) => ({ connector: "builds", fact })), ...cardFacts.map((fact) => ({ connector: "cards", fact }))],
  };
}
