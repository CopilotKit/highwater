import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../src/config/index.ts";
import { context, serviceV2 } from "../src/dashboard/v2/model.ts";
import type { ContributorRow, FactRow, ServiceRow } from "../src/db.ts";
import { planAlerts, TREND_SKIPS_MONTHLY, type AlertRow } from "../src/spend/alerts.ts";
import { evaluateTrends, trendSkipped } from "../src/spend/evaluate.ts";
import { buildSeries, keyService, type SeriesSet } from "../src/spend/series.ts";
import { addDays } from "../src/time.ts";
import { Level } from "../src/types.ts";

/**
 * The alert noise of Dec 13-14, 2026, rebuilt with invented amounts of the same shape: a card service billed once a month
 * and a metered service with a late surge. Pure: no database.
 */
const CONFIG_YAML = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
  brex: { type: brex, auth: { token_env: TEST_BREX } }
services:
  railway: { name: Railway, category: hosting, primary_connector: brex, cost_type: card, owner: sam, check_kinds: [card] }
  depot: { name: Depot, category: ci, primary_connector: ci, owner: sam }
people:
  sam: { name: Sam, slack_id: U0SAM }
alerts: { default_route: alerts }
outputs: { slack: { channels: { alerts: { webhook_env: X } } } }
`;
const CONFIG = parseConfig(CONFIG_YAML);

const SERVICES: ServiceRow[] = [
  { id: "railway", name: "Railway", category: "hosting", owner: "sam", primaryConnector: "brex", costType: "card" },
  { id: "depot", name: "Depot", category: "ci", owner: "sam", primaryConnector: "ci", costType: "metered" },
];
const CONTRIBUTORS: ContributorRow[] = [
  { id: 1, service: "railway", parent: null, kind: "card", name: "Railway card", owner: null, firstSeen: "2026-09-14" },
  { id: 2, service: "depot", parent: null, kind: "org", name: "example-org", owner: null, firstSeen: "2026-09-01" },
];
const fact = (service: string, contributor: number, day: string, net: number, basis: string): FactRow => ({ service, connector: service === "railway" ? "brex" : "ci", day, kind: "usage", list: net, net, contributor, basis });

/** Railway: a monthly Brex card prepayment, nothing in between (no usage connector). Invented amounts. */
const RAILWAY_CHARGES: [string, number][] = [["2026-09-14", 1800], ["2026-10-14", 1850], ["2026-11-05", 1900], ["2026-12-14", 1950]];
/** Depot: metered usage by day, Nov 14 - Dec 14, with a late surge. Invented amounts. */
const DEPOT_USAGE = [20, 20, 150, 250, 250, 200, 200, 100, 50, 150, 150, 50, 100, 50, 50, 50, 200, 400, 200, 4500, 250, 100, 50, 350, 550, 500, 300, 12000, 16000, 2500, 750];

const TODAY = "2026-12-14";

const FACTS = [...RAILWAY_CHARGES.map(([d, v]) => fact("railway", 1, d, v, "charge")), ...DEPOT_USAGE.map((v, i) => fact("depot", 2, addDays("2026-11-14", i), v, "usage"))];

function trendEpisodes(services = SERVICES, config = CONFIG) {
  const set = buildSeries(config, services, CONTRIBUTORS, FACTS, TODAY);
  set.first = "2026-09-01";
  return evaluateTrends({ config, set, today: TODAY, actions: new Map() });
}
const openOn = (check: string, scope: string) => trendEpisodes().filter((e) => e.check === check && e.scope.key === scope && !e.closedOn && e.lastFlaggedOn === TODAY);
/** Every spike or week-over-week episode on a scope, open or closed, on any day. */
const anyTrend = (episodes: ReturnType<typeof trendEpisodes>, check: string, scope: string) => episodes.filter((e) => e.check === check && e.scope.key === scope);
/** Railway as if it were metered: the positive control, so an empty result below means skipped, not merely quiet. */
const RAILWAY_METERED = SERVICES.map((s) => (s.id === "railway" ? { ...s, costType: "metered" } : s));

/** An open alert as stored, opened and posted on Dec 14. */
const openTrend = (check: string, scopeKey: string, evidence: Record<string, unknown> = {}): AlertRow => ({
  id: 1,
  alertKey: `${check}|${scopeKey}|2026-12-14`,
  check,
  scopeKey,
  scopeLabel: scopeKey,
  level: Level.CRITICAL,
  peakLevel: Level.CRITICAL,
  sentLevel: Level.CRITICAL,
  state: "open",
  openedOn: "2026-12-14",
  lastFlaggedOn: "2026-12-14",
  closedOn: null,
  closeReason: null,
  actionOn: null,
  actionBy: null,
  evidence,
  owner: null,
  notionPageId: null,
  lastSentDay: "2026-12-14",
});

describe("spike and week over week skip card and invoice billed services", () => {
  it("Railway's monthly card prepayment is not a spike: no spike episode at all", () => {
    assert.ok(anyTrend(trendEpisodes(RAILWAY_METERED), "spike", "service:railway").length > 0, "control: metered, the prepayments spike");
    assert.deepEqual(anyTrend(trendEpisodes(), "spike", "service:railway"), []);
  });

  it("Railway's monthly card prepayment is not a week-over-week rise: no week-over-week episode at all", () => {
    assert.ok(anyTrend(trendEpisodes(RAILWAY_METERED), "week_over_week", "service:railway").length > 0, "control: metered, the prepayments rise week over week");
    assert.deepEqual(anyTrend(trendEpisodes(), "week_over_week", "service:railway"), []);
  });

  it("a card service's contributors are checked, and skipped too", () => {
    const trend = (e: { check: string; scope: { key: string } }) => (e.check === "spike" || e.check === "week_over_week") && e.scope.key === "contributor:railway:card:1";
    // The contributor scope does run (check_kinds: [card]): were Railway metered, its card contributor would spike.
    assert.ok(trendEpisodes(RAILWAY_METERED).some(trend), "the contributor scope is checked");
    assert.deepEqual(trendEpisodes().filter(trend), []);
  });

  it("a metered service's spike still fires (Depot, Dec 14)", () => {
    assert.equal(openOn("spike", "service:depot").length, 1, "depot spike open and flagged on Dec 14");
  });

  it("month pace still checks a card service (a budget under its monthly charge)", () => {
    const budgeted = parseConfig(CONFIG_YAML + "budgets:\n  - { scope: { service: railway }, monthly: 1000 }\n");
    const pace = trendEpisodes(SERVICES, budgeted).filter((e) => e.check === "month_pace" && e.scope.key === "service:railway");
    assert.ok(pace.some((e) => !e.closedOn && e.lastFlaggedOn === TODAY), JSON.stringify(pace.map((e) => [e.openedOn, e.closedOn])));
  });
});

/**
 * The dashboard's service page and status ask the same rules as the alerts: spike days are not flagged on a card or invoice
 * billed service, and an alert belongs to the service its scope key names exactly (series.ts keyService).
 */
describe("the dashboard agrees with the alerts", () => {
  const NOW_14 = new Date("2026-12-14T20:00:00Z");
  const ctx = (services: ServiceRow[], alerts: AlertRow[] = []) =>
    context(CONFIG, { read: { services, contributors: CONTRIBUTORS, facts: FACTS }, alerts, events: [], cards: [], fresh: [], coverage: new Map([["brex", "2026-09-01"], ["ci", "2026-09-01"]]), profiles: new Map() }, NOW_14);

  it("a card billed service's monthly charge day is not flagged as a spike, and has no spike close-up", () => {
    const metered = serviceV2(ctx(RAILWAY_METERED), "railway")!;
    assert.ok(metered.flaggedDays > 0 && metered.closeup != null, "control: metered, the charge day is a spike");
    const card = serviceV2(ctx(SERVICES), "railway")!;
    assert.equal(card.flaggedDays, 0);
    assert.equal(card.closeup, null);
    assert.equal(card.usual?.frozen ?? false, false);
  });

  it("a metered service's spike days are still flagged (Depot)", () => {
    assert.ok(serviceV2(ctx(SERVICES), "depot")!.flaggedDays > 0);
  });

  it("an alert on another service whose id starts with this one's plus ':' is not this service's", () => {
    const services: ServiceRow[] = [...SERVICES, { id: "depot:card", name: "Depot card", category: "ci", owner: null, primaryConnector: "brex", costType: "card" }];
    const theirs: AlertRow = { ...openTrend("spike", "contributor:depot:card:sku:7"), scopeLabel: "Depot card sku" };
    assert.equal(serviceV2(ctx(services, [theirs]), "depot")!.slack, null, "depot does not show depot:card's alert");
    assert.equal(serviceV2(ctx(services, [theirs]), "depot:card")!.slack?.alert.alertKey, theirs.alertKey);
    const ours: AlertRow = openTrend("spike", "contributor:depot:org:2");
    assert.equal(serviceV2(ctx(services, [ours]), "depot")!.slack?.alert.alertKey, ours.alertKey);
  });
});

describe("trendSkipped: which open alert scopes spike and week over week no longer check", () => {
  /** No data in the window: the scope key alone decides. */
  const set: SeriesSet = {
    first: "2026-09-01",
    last: TODAY,
    all: new Map(),
    services: [
      ...SERVICES,
      { id: "vendor:x", name: "Vendor X", category: "collaboration", owner: null, primaryConnector: "brex", costType: "invoice" },
      // A metered service and a card billed one whose id is the first's plus ":card" (a connector's `service` option is free text).
      { id: "aws", name: "AWS", category: "cloud", owner: null, primaryConnector: "aws", costType: "metered" },
      { id: "aws:card", name: "AWS card", category: "cloud", owner: null, primaryConnector: "brex", costType: "card" },
    ],
  };
  const skipped = (k: string) => trendSkipped(set, k);

  it("a card or invoice billed service", () => {
    assert.equal(skipped("service:railway"), true);
    assert.equal(skipped("service:depot"), false);
  });

  it("a card billed service's contributor", () => {
    assert.equal(skipped("contributor:railway:card:1"), true);
    assert.equal(skipped("contributor:depot:org:2"), false);
  });

  it("a service whose id holds a ':', and its contributors", () => {
    assert.equal(skipped("service:vendor:x"), true);
    assert.equal(skipped("contributor:vendor:x:card:1"), true);
  });

  it("overlapping ids: the metered service's card contributor is not the card service's", () => {
    // aws's card contributor 42 and aws:card's sku contributor 42 share the prefix "contributor:aws:card:".
    assert.equal(skipped("contributor:aws:card:42"), false);
    assert.equal(skipped("contributor:aws:card:sku:42"), true);
    assert.equal(skipped("service:aws"), false);
    assert.equal(skipped("service:aws:card"), true);
  });

  it("a service id that itself looks like a kind and row id: the service is everything before the last kind and id", () => {
    const odd: SeriesSet = { ...set, services: [...set.services, { id: "x", name: "X", category: "ci", owner: null, primaryConnector: "ci", costType: "metered" }, { id: "x:sku:1", name: "X sku 1", category: "ci", owner: null, primaryConnector: "brex", costType: "card" }] };
    assert.equal(keyService(odd.services, "contributor:x:sku:1:sku:5"), "x:sku:1");
    assert.equal(trendSkipped(odd, "contributor:x:sku:1:sku:5"), true);
    assert.equal(keyService(odd.services, "contributor:x:sku:5"), "x");
  });

  it("an unregistered service is metered to evaluateTrends (scopeBilling), so not skipped, and the unresolved key is logged", () => {
    const logs: Record<string, unknown>[] = [];
    assert.equal(trendSkipped(set, "service:gone", (m) => logs.push(m)), false);
    assert.equal(trendSkipped(set, "contributor:gone:card:1", (m) => logs.push(m)), false);
    assert.deepEqual(logs, [
      { event: "scope_key_unresolved", key: "service:gone" },
      { event: "scope_key_unresolved", key: "contributor:gone:card:1" },
    ]);
  });

  it("company and category scopes are not skipped, and are not unresolved", () => {
    const logs: Record<string, unknown>[] = [];
    assert.equal(trendSkipped(set, "company", (m) => logs.push(m)), false);
    assert.equal(trendSkipped(set, "category:hosting", (m) => logs.push(m)), false);
    assert.deepEqual(logs, []);
  });
});

describe("open alerts these rules retire close with the reason", () => {
  const close = (r: AlertRow, trendSkipped: (scopeKey: string) => boolean = () => false) =>
    planAlerts({ existing: [r], episodes: [], conditions: [], todayVendor: TODAY, todayLocal: TODAY, notifyWindowDays: 3, localDayOf: (d) => d.toISOString().slice(0, 10), trendSkipped })[0];
  it("Railway's open spike: spike and week over week no longer check card and invoice services", () => {
    const p = close(openTrend("spike", "service:railway"), (k) => k === "service:railway");
    assert.equal(p.row.state, "closed");
    assert.equal(p.row.closeReason, TREND_SKIPS_MONTHLY);
  });

  it("a metered service's vanished spike is still 'corrected by vendor'", () => {
    assert.equal(close(openTrend("spike", "service:depot"), (k) => k === "service:railway").row.closeReason, "corrected by vendor");
  });

  it("the trend-skip reason is for spike and week over week only, not month pace or a budget on the same scope", () => {
    const railway = (k: string) => k === "service:railway" || k === "contributor:railway:card:1";
    assert.equal(close(openTrend("week_over_week", "contributor:railway:card:1"), railway).row.closeReason, TREND_SKIPS_MONTHLY);
    assert.equal(close(openTrend("month_pace", "service:railway", { billing: "monthly" }), railway).row.closeReason, "corrected by vendor");
    assert.equal(close(openTrend("budget", "service:railway"), railway).row.closeReason, "corrected by vendor");
  });
});
