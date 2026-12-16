import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../src/config/index.ts";
import { alertsV2, context, serviceV2 } from "../src/dashboard/v2/model.ts";
import { alertsV2View } from "../src/dashboard/v2/views.ts";
import { attemptedCents, parseBrexMoney } from "../src/connectors/brex/index.ts";
import { parseCents } from "../src/connectors/money.ts";
import type { ContributorRow, FactRow, PaymentEventRow, ServiceRow } from "../src/db.ts";
import { PAYMENT_CHECKS_OFF, PAYMENT_EVENT_MISSING, planAlerts, SCOPE_UNREGISTERED, TREND_SKIPS_BILLED, ZERO_DECLINE_NOT_FAILED, type AlertRow } from "../src/spend/alerts.ts";
import { evaluateTrends, isZeroDecline, paymentAlertEvent, paymentConditions, paymentLevel, trendScope } from "../src/spend/evaluate.ts";
import { buildSeries, contributorKey, keyService, serviceKey, type SeriesSet } from "../src/spend/series.ts";
import { addDays, localParts } from "../src/time.ts";
import { Level } from "../src/types.ts";

/**
 * The alert noise of Dec 13-14, 2026, rebuilt with invented amounts and ids of the same shape: a card service billed once a
 * month, a metered service with a late surge, and two $0.00 card checks a minute and a half apart. Pure: no database.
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
    // The contributor scope does run (check_kinds: [card]): were Railway metered, its card contributor would raise a spike or week-over-week episode.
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

describe("trendScope: which open alert scopes spike and week over week no longer check", () => {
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
  const skipped = (k: string) => trendScope(set, k) === "skipped";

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
    assert.equal(trendScope(odd, "contributor:x:sku:1:sku:5"), "skipped");
    assert.equal(keyService(odd.services, "contributor:x:sku:5"), "x");
  });

  it("a service or contributor key that names no registered service is unresolved, not skipped, and is logged", () => {
    const logs: Record<string, unknown>[] = [];
    assert.equal(trendScope(set, "service:gone", (m) => logs.push(m)), "unresolved");
    assert.equal(trendScope(set, "contributor:gone:card:1", (m) => logs.push(m)), "unresolved");
    assert.deepEqual(logs, [
      { event: "scope_key_unresolved", key: "service:gone" },
      { event: "scope_key_unresolved", key: "contributor:gone:card:1" },
    ]);
  });

  it("company and category scopes are checked, and are not unresolved", () => {
    const logs: Record<string, unknown>[] = [];
    assert.equal(trendScope(set, "company", (m) => logs.push(m)), "checked");
    assert.equal(trendScope(set, "category:hosting", (m) => logs.push(m)), "checked");
    assert.deepEqual(logs, []);
  });
});

const decline = (id: number, externalId: string, seenAt: string, amount: number | null, vendor = "APPLE.COM/BILL", reason: string | null = "invalid expiration date", attempted: boolean | null = amount != null): PaymentEventRow => ({
  id,
  connector: "brex",
  externalId,
  vendor,
  type: "declined",
  amount,
  attempted,
  card: "card-a",
  cardLast4: "0000",
  cardholder: null,
  reason,
  summary: `card declined at ${vendor}`,
  seenAt: new Date(seenAt),
});
/**
 * The two Apple declines Brex returned on Dec 13 at 7:40 and 7:41 PM PST (invented ids): same merchant, same card. Brex's purchased and
 * original amounts are $0.00 USD: $0 tried (a card check).
 */
const APPLE = [decline(101, "decline:expense_check_a", "2026-12-14T03:40:00Z", 0), decline(102, "decline:expense_check_b", "2026-12-14T03:41:30Z", 0)];
/**
 * A card ledger's decline stored before this release and not read since (`attempted` null): its amount can be what Brex
 * billed ($0), not what was tried, so its amount is unknown.
 */
const LEGACY = decline(3001, "decline:expense_legacy", "2026-12-14T03:40:00Z", 0, "docusign", null, null);
/** A billing email "Your payment was declined. Balance due: $0.00": the parsed amount is not what a merchant tried. */
const MAIL_ZERO: PaymentEventRow = { ...decline(9, "mail-msg-0001", "2026-12-14T03:40:00Z", 0, "Acme", null, null), connector: "billing-mail", card: null, cardLast4: null, summary: "Your payment was declined. Balance due: $0.00" };
/** The collector run that posted them: 8:08 PM PST, Dec 13. */
const NOW = new Date("2026-12-14T04:08:00Z");

function plan(events: PaymentEventRow[], existing: AlertRow[] = [], now = NOW) {
  const tz = CONFIG.org.time_zone;
  const conditions = paymentConditions(events, now, CONFIG.checks.payment);
  return { conditions, plan: planAlerts({ existing, episodes: [], conditions, trendScope: () => "checked", paymentEvent: (r) => paymentAlertEvent(r, events), todayVendor: now.toISOString().slice(0, 10), todayLocal: localParts(now, tz).date, notifyWindowDays: 3, localDayOf: (d) => localParts(d, tz).date }) };
}

describe("card declines", () => {
  it("a decline Brex says tried $0.00 in USD is not a failed payment: no alert", () => {
    assert.deepEqual(plan(APPLE).conditions, []);
  });

  it("a decline that tried money still alerts", () => {
    const [c] = plan(APPLE.slice(0, 1).map((e) => ({ ...e, amount: 30.94 }))).conditions;
    assert.equal(c.level, Level.WARN);
  });

  it("a decline whose amount is unknown still alerts (CRITICAL)", () => {
    const [c] = plan([decline(1, "decline:a", "2026-12-14T03:40:00Z", null)]).conditions;
    assert.equal(c.level, Level.CRITICAL);
  });

  it("a card decline stored before this release with the billed $0.00 alerts as an unknown amount (CRITICAL), not as $0.00", () => {
    const [c] = plan([LEGACY]).conditions;
    assert.equal(c?.scope.key, "payment:brex:decline:expense_legacy");
    assert.equal(c.level, Level.CRITICAL);
    assert.doesNotMatch(c.text, /\$0\.00/);
  });

  it("a card decline the ledger marked not attempted is an unknown amount whatever amount it holds", () => {
    assert.equal(paymentLevel(decline(8, "decline:x", "2026-12-14T03:40:00Z", 5, "docusign", null, false), []), Level.CRITICAL);
    assert.equal(paymentLevel(decline(8, "decline:x", "2026-12-14T03:40:00Z", 5, "docusign", null, true), []), Level.WARN);
  });

  it("a billing-mail decline read as $0.00 still alerts: its amount is the first dollar figure in the email", () => {
    const [c] = paymentConditions([MAIL_ZERO], NOW, CONFIG.checks.payment);
    assert.equal(c?.scope.key, "payment:billing-mail:mail-msg-0001");
    assert.equal(c.level, Level.WARN);
  });
});

describe("a card check needs a known $0.00 tried (isZeroDecline), and the evidence says what was tried", () => {
  it("an amount the ledger marked tried but did not give is not $0.00", () => {
    assert.equal(isZeroDecline({ type: "declined", amount: null, attempted: true }), false);
    assert.equal(isZeroDecline({ type: "declined", amount: 0, attempted: true }), true);
    assert.equal(isZeroDecline({ type: "failed", amount: 0, attempted: true }), false);
  });

  it("an alert's evidence records whether its amount is what the merchant tried", () => {
    const [tried] = paymentConditions([decline(5, "decline:tried", "2026-12-14T03:40:00Z", 42)], NOW, CONFIG.checks.payment);
    assert.equal(tried.evidence.attempted, true);
    const [legacy] = paymentConditions([LEGACY], NOW, CONFIG.checks.payment);
    assert.equal(legacy.evidence.attempted, null);
    const [unknown] = paymentConditions([decline(6, "decline:unknown", "2026-12-14T03:40:00Z", null)], NOW, CONFIG.checks.payment);
    assert.equal(unknown.evidence.attempted, false);
    // Stored as JSON: the key stays when false or null, and when a row leaves it out.
    const { attempted: _, ...bare } = decline(7, "decline:bare", "2026-12-14T03:40:00Z", 5);
    for (const e of [legacy, unknown, paymentConditions([bare as PaymentEventRow], NOW, CONFIG.checks.payment)[0]]) assert.ok("attempted" in JSON.parse(JSON.stringify(e.evidence)), JSON.stringify(e.evidence));
  });
});

/**
 * What a Brex decline tried, read from its expense as stored (the connector's derive, no vendor call). A card check needs
 * the purchased amount known, in USD (a missing currency is USD, Brex's default) and exactly 0 cents. The original amount
 * is used only where it cannot silence a decline: in USD and not $0.00.
 */
describe("Brex declines: the amount tried and whether it is a card check", () => {
  const BREX = CONFIG.connectors.find((k) => k.id === "brex")!;
  type Money = { amount?: unknown; currency?: string | null } | null;
  const expense = (id: string, purchased?: Money, original?: Money) => ({
    id,
    purchased_at: "2026-12-14T03:40:00Z",
    payment_status: "DECLINED",
    merchant: { raw_descriptor: "EXAMPLE*STORE" },
    billing_amount: { amount: 0, currency: "USD" },
    usd_equivalent_amount: { amount: 0, currency: "USD" },
    ...(purchased !== undefined ? { purchased_amount: purchased } : {}),
    ...(original !== undefined ? { original_amount: original } : {}),
  });
  const derive = (expenses: ReturnType<typeof expense>[], logs: Record<string, unknown>[] = []) =>
    BREX.connector.derive!(
      expenses.map((e) => ({ kind: "brex.expense", key: e.id, day: "2026-12-14", payload: e })),
      { id: "brex", options: BREX.options, timeZone: CONFIG.org.time_zone, window: { from: "2026-12-04", to: "2026-12-14", backfill: false }, now: NOW, log: (m) => logs.push(m) },
    ).paymentEvents;
  /** [amount, attempted, a card check] of one decline. */
  const read = (purchased?: Money, original?: Money) => {
    const [e] = derive([expense("exp_1", purchased, original)]);
    return [e.amount, e.attempted, isZeroDecline({ type: e.type, amount: e.amount, attempted: e.attempted === true })];
  };

  it("$0.00 purchased in USD is a card check, whatever case the currency is in", () => {
    assert.deepEqual(read({ amount: 0, currency: "USD" }), [0, true, true]);
    assert.deepEqual(read({ amount: 0, currency: "usd" }), [0, true, true]);
  });

  it("a purchased amount with a null or missing currency is USD: a card check at $0.00, and a real decline keeps its amount", () => {
    assert.deepEqual(read({ amount: 0, currency: null }), [0, true, true]);
    assert.deepEqual(read({ amount: 0 }), [0, true, true]);
    assert.deepEqual(read({ amount: 4200, currency: null }), [42, true, false]);
    assert.deepEqual(read({ amount: 4200 }), [42, true, false]);
  });

  it("a non-USD purchase is never a card check, whatever the original amount says", () => {
    assert.deepEqual(read({ amount: 5000, currency: "EUR" }, { amount: 0, currency: "USD" }), [null, false, false]);
    assert.deepEqual(read({ amount: 0, currency: "EUR" }, { amount: 0, currency: "USD" }), [null, false, false]);
    assert.deepEqual(read({ amount: 5000, currency: "EUR" }), [null, false, false]);
  });

  it("an original amount in USD gives a decline its amount when the purchase has none in USD, but never $0.00", () => {
    assert.deepEqual(read({ amount: 5000, currency: "EUR" }, { amount: 4200, currency: "USD" }), [42, true, false]);
    assert.deepEqual(read(undefined, { amount: 4200, currency: "USD" }), [42, true, false]);
    assert.deepEqual(read({ amount: null, currency: "USD" }, { amount: 4200, currency: "USD" }), [42, true, false]);
    assert.deepEqual(read(undefined, { amount: 0, currency: "USD" }), [null, false, false]);
    assert.deepEqual(read(undefined, undefined), [null, false, false]);
  });

  it("$0.00 is decided on whole cents: a fraction of a cent, or an unreadable amount, is unknown, not a card check", () => {
    assert.deepEqual(read({ amount: 0.4, currency: "USD" }), [null, false, false]);
    assert.deepEqual(read({ amount: "0.4", currency: "USD" }), [null, false, false]);
    assert.deepEqual(read({ amount: "n/a", currency: "USD" }), [null, false, false]);
    assert.deepEqual(read({ amount: "0", currency: "USD" }), [0, true, true]);
  });

  it("the read logs how many declines had no USD amount and how many had an unreadable one", () => {
    const logs: Record<string, unknown>[] = [];
    derive([expense("a", { amount: 0, currency: "USD" }), expense("b", { amount: 5000, currency: "EUR" }), expense("c"), expense("d", { amount: 0.4, currency: "USD" })], logs);
    const c = logs.find((l) => l.event === "brex_classified");
    assert.deepEqual([c?.declines, c?.declines_no_usd_amount, c?.declines_invalid_amount], [4, 2, 1]);
  });
});

describe("the dashboard's level of a payment problem (paymentLevel)", () => {
  it("a decline that tried $0.00 is OK, not WARN or CRITICAL: a card check", () => {
    assert.equal(paymentLevel(APPLE[0], APPLE), Level.OK);
    assert.equal(paymentLevel(APPLE[1], APPLE, { decline_critical_at: 0, decline_repeat_days: 1 }), Level.OK);
  });

  it("a billing-mail decline read as $0.00 keeps its level; a billed $0.00 card decline stored before this release is unknown (CRITICAL)", () => {
    assert.equal(paymentLevel(MAIL_ZERO, [MAIL_ZERO]), Level.WARN);
    assert.equal(paymentLevel(LEGACY, [LEGACY]), Level.CRITICAL);
  });
});

describe("open alerts these rules retire close with the reason", () => {
  /** The registered services (Railway card billed, Depot metered), no data: the real trendScope decides from the key. */
  const SET: SeriesSet = { first: "2026-09-01", last: TODAY, all: new Map(), services: SERVICES };
  const close = (r: AlertRow, events: PaymentEventRow[] = [], logs: Record<string, unknown>[] = []) =>
    planAlerts({ existing: [r], episodes: [], conditions: [], todayVendor: TODAY, todayLocal: TODAY, notifyWindowDays: 3, localDayOf: (d) => d.toISOString().slice(0, 10), trendScope: (k) => trendScope(SET, k, (m) => logs.push(m)), paymentEvent: (x) => paymentAlertEvent(x, events, (m) => logs.push(m)) })[0];
  /**
   * An open alert on a decline, with the evidence an earlier release recorded when it opened it, one alert per event
   * (paymentConditions without `attempted`, and without what one alert per problem records: `problem`, `attempts`,
   * `last_seen`): the alerts open at deploy. This release never opens one on a card check.
   */
  const onDecline = (e: PaymentEventRow) => {
    const { attempted: _, problem: _p, attempts: _a, last_seen: _l, ...evidence } = paymentConditions([{ ...e, attempted: false }], NOW, CONFIG.checks.payment)[0].evidence;
    return openTrend("payment_failed", `payment:${e.connector}:${e.externalId}`, evidence);
  };

  it("Railway's open spike: spike and week over week no longer check card and invoice services", () => {
    const p = close(openTrend("spike", "service:railway"));
    assert.equal(p.row.state, "closed");
    assert.equal(p.row.closeReason, TREND_SKIPS_BILLED);
  });

  it("a metered service's vanished spike is still 'corrected by vendor'", () => {
    assert.equal(close(openTrend("spike", "service:depot")).row.closeReason, "corrected by vendor");
  });

  it("the trend-skip reason is for spike and week over week only, not month pace or a budget on the same scope", () => {
    assert.equal(close(openTrend("week_over_week", "contributor:railway:card:1")).row.closeReason, TREND_SKIPS_BILLED);
    assert.equal(close(openTrend("month_pace", "service:railway", { billing: "monthly" })).row.closeReason, "corrected by vendor");
    assert.equal(close(openTrend("budget", "service:railway")).row.closeReason, "corrected by vendor");
  });

  it("a spike or week-over-week alert whose key names no registered service closes as such, not 'corrected by vendor', and is logged", () => {
    const logs: Record<string, unknown>[] = [];
    assert.equal(close(openTrend("spike", "service:gone"), [], logs).row.closeReason, SCOPE_UNREGISTERED);
    assert.equal(close(openTrend("week_over_week", "contributor:gone:card:3"), [], logs).row.closeReason, SCOPE_UNREGISTERED);
    assert.deepEqual(logs, [{ event: "scope_key_unresolved", key: "service:gone" }, { event: "scope_key_unresolved", key: "contributor:gone:card:3" }]);
  });

  it("an open alert on a decline that tried $0.00: not a failed payment, by the decline as stored", () => {
    assert.equal(close(onDecline(APPLE[0]), APPLE).row.closeReason, ZERO_DECLINE_NOT_FAILED);
  });

  it("an open alert on a decline that tried money, or of unknown amount, still closes as resolved", () => {
    const tried = decline(5, "decline:tried", "2026-12-14T03:40:00Z", 42);
    const unknown = decline(6, "decline:unknown", "2026-12-14T03:40:00Z", null);
    assert.equal(close(onDecline(tried), [tried]).row.closeReason, "resolved");
    assert.equal(close(onDecline(unknown), [unknown]).row.closeReason, "resolved");
  });

  it("an open alert whose $0.00 is not known to be tried (stored before this release, or a billing email) closes as resolved", () => {
    assert.equal(close(onDecline(LEGACY), [LEGACY]).row.closeReason, "resolved");
    assert.equal(close(onDecline(MAIL_ZERO), [MAIL_ZERO]).row.closeReason, "resolved");
  });

  it("an open alert whose decline is no longer stored closes as such, not 'resolved', and is logged", () => {
    const logs: Record<string, unknown>[] = [];
    assert.equal(close(onDecline(APPLE[0]), [], logs).row.closeReason, PAYMENT_EVENT_MISSING);
    assert.deepEqual(logs, [{ event: "payment_alert_event_missing", key: "payment:brex:decline:expense_check_a" }]);
  });

  it("with payment checks off, the alerts they made close as such (quietly), never 'resolved'; a card near its limit still closes resolved", () => {
    const off = (r: AlertRow) =>
      planAlerts({ existing: [r], episodes: [], conditions: [], todayVendor: TODAY, todayLocal: TODAY, notifyWindowDays: 3, localDayOf: (d) => d.toISOString().slice(0, 10), trendScope: () => "checked", paymentEvent: () => "found", paymentChecks: false })[0];
    const tried = decline(5, "decline:tried", "2026-12-14T03:40:00Z", 42);
    const problem = openTrend("payment_failed", "payment:brex:decline:tried", paymentConditions([tried], NOW, CONFIG.checks.payment)[0].evidence);
    for (const r of [problem, onDecline(tried), openTrend("card_limit", "limit-notice:brex:notice_1")]) {
      const p = off(r);
      assert.deepEqual([p.row.closeReason, p.notice], [PAYMENT_CHECKS_OFF, null], r.scopeKey);
    }
    assert.equal(off(openTrend("card_limit", "card:brex:c1")).row.closeReason, "resolved");
  });

  it("paymentAlertEvent answers for payment alerts only: another check on a payment-shaped key is not a card check", () => {
    assert.equal(paymentAlertEvent({ check: "payment_failed", scopeKey: "payment:brex:decline:expense_check_a" }, APPLE), "card_check");
    assert.equal(paymentAlertEvent({ check: "card_limit", scopeKey: "payment:brex:decline:expense_check_a" }, APPLE), null);
    assert.equal(paymentAlertEvent({ check: "spike", scopeKey: "payment:brex:decline:expense_check_a" }, []), null);
  });
});

/** `hour` UTC (10 AM PST by default) on Dec 1 + `day`, 2026. */
const at = (day: number, hour = 18) => new Date(Date.UTC(2026, 11, 1 + day, hour));

describe("a $0.00 decline is no part of a run", () => {
  it("a $0 card check then one $30 decline 8 days later is one fresh WARN decline, not CRITICAL since the check", () => {
    const events = [decline(1, "decline:check", at(0).toISOString(), 0, "GRAMMARLY"), decline(2, "decline:real", at(8).toISOString(), 30.94, "GRAMMARLY")];
    const [c] = plan(events, [], at(8, 19)).conditions;
    assert.equal(c.level, Level.WARN, c.text);
    assert.doesNotMatch(c.text, /Declining since/);
    assert.equal(c.evidence.declining_since, at(8).toISOString());
    assert.equal(c.scope.key, "payment:brex:decline:real");
  });

  it("a billed $0.00 decline stored before this release still starts a run", () => {
    const events = [{ ...decline(1, "decline:old", at(0).toISOString(), 0, "GRAMMARLY"), attempted: false }, decline(2, "decline:real", at(8).toISOString(), 30.94, "GRAMMARLY")];
    const c = plan(events, [], at(8, 19)).conditions.find((x) => x.scope.key === "payment:brex:decline:real")!;
    assert.equal(c.level, Level.CRITICAL, c.text);
    assert.equal(c.evidence.declining_since, at(0).toISOString());
  });

  /** The open Apple alert as an earlier release stored it: its evidence holds the amount but not that it is the amount tried. */
  const stored: AlertRow = {
    id: 7,
    alertKey: `payment_failed|payment:brex:${APPLE[0].externalId}|2026-12-13`,
    check: "payment_failed",
    scopeKey: `payment:brex:${APPLE[0].externalId}`,
    scopeLabel: "APPLE.COM/BILL payment",
    level: Level.WARN,
    peakLevel: Level.WARN,
    sentLevel: Level.WARN,
    state: "open",
    openedOn: "2026-12-13",
    lastFlaggedOn: "2026-12-13",
    closedOn: null,
    closeReason: null,
    actionOn: null,
    actionBy: null,
    evidence: { text: "APPLE.COM/BILL: declined $0.00 (invalid expiration date)", vendor: "APPLE.COM/BILL", type: "declined", amount: 0, reason: "invalid expiration date", declining_since: "2026-12-14T03:40:00.000Z" },
    owner: null,
    notionPageId: null,
    lastSentDay: "2026-12-13",
  };

  it("the open Apple alert as an earlier release stored it closes as a $0 decline once the decline is read with its attempted amount", () => {
    const [p] = plan(APPLE, [stored]).plan;
    assert.equal(p.row.state, "closed");
    assert.equal(p.row.closeReason, ZERO_DECLINE_NOT_FAILED);
  });

  it("the same alert, its decline not stored and its evidence not proof of $0 tried, closes as its event no longer stored", () => {
    const [p] = plan([], [stored]).plan;
    assert.equal(p.row.state, "closed");
    assert.equal(p.row.closeReason, PAYMENT_EVENT_MISSING);
  });
});

/**
 * The one strict Brex money reader (parseBrexMoney over money.ts parseCents) and what a decline tried (attemptedCents), by
 * table. Currency: trimmed and upper-cased; null, missing or "" is USD. Amount: integer cents in the safe range, not
 * negative. Invented amounts.
 */
describe("Brex money, strictly: parseCents, parseBrexMoney and attemptedCents by table", () => {
  it("parseCents takes integer cents in the safe range only", () => {
    const table: [unknown, number | null][] = [
      [0, 0], [4200, 4200], [-500, -500], ["4200", 4200], [" 4200 ", 4200], ["-5", -5], ["0", 0],
      [0.4, null], [12.5, null], ["12.5", null], ["1e3", null], [1e3, 1000], ["0x10", null], ["", null], [" ", null], ["n/a", null],
      [null, null], [undefined, null], [NaN, null], [Infinity, null], [2 ** 53, null], [2 ** 53 - 1, 2 ** 53 - 1], ["9007199254740993", null], [true, null], [{}, null],
    ];
    for (const [v, want] of table) assert.equal(parseCents(v), want, `parseCents(${JSON.stringify(v)})`);
  });

  it("parseBrexMoney: USD by currency rule, whole cents, not negative", () => {
    const table: [{ amount?: unknown; currency?: string | null } | null | undefined, number | null][] = [
      [{ amount: 4200, currency: "USD" }, 4200], [{ amount: 0, currency: "USD" }, 0],
      [{ amount: 4200, currency: "usd" }, 4200], [{ amount: 4200, currency: " USD " }, 4200], [{ amount: 4200, currency: "USD " }, 4200],
      [{ amount: 4200, currency: null }, 4200], [{ amount: 4200 }, 4200], [{ amount: 4200, currency: "" }, 4200], [{ amount: 4200, currency: "  " }, 4200],
      [{ amount: 4200, currency: "EUR" }, null], [{ amount: 4200, currency: "US" }, null],
      [{ amount: -500, currency: "USD" }, null], [{ amount: 0.4, currency: "USD" }, null], [{ amount: "1e3", currency: "USD" }, null],
      [{ amount: 2 ** 53, currency: "USD" }, null], [{ amount: "n/a", currency: "USD" }, null], [{ amount: null, currency: "USD" }, null], [{ currency: "USD" }, null], [null, null], [undefined, null],
    ];
    for (const [m, want] of table) assert.equal(parseBrexMoney(m as never), want, `parseBrexMoney(${JSON.stringify(m)})`);
  });

  it("attemptedCents: purchased first, else a usable non-zero original, else the unreadable USD amount, else null", () => {
    const usd = (amount: unknown, currency: string | null = "USD") => ({ amount, currency });
    const table: [unknown, unknown, unknown][] = [
      [usd(0), usd(0), 0],
      [usd(4200), usd(9900), 4200],
      [usd(0, ""), undefined, 0],
      [usd(5000, "EUR"), usd(4200), 4200],
      [usd(5000, "EUR"), usd(0), null],
      [usd("n/a"), usd(4200), 4200],
      [usd(-500), usd(4200), 4200],
      [usd(-500), undefined, -500],
      [usd("1e3"), undefined, "1e3"],
      [usd(0.4), usd(0), 0.4],
      [undefined, usd(0), null],
      [undefined, undefined, null],
      [usd(5000, "EUR"), usd(5000, "EUR"), null],
    ];
    for (const [purchased, original, want] of table) {
      const e = { id: "exp_t", ...(purchased !== undefined ? { purchased_amount: purchased } : {}), ...(original !== undefined ? { original_amount: original } : {}) };
      assert.deepEqual(attemptedCents(e as never), want, `attemptedCents(${JSON.stringify(e)})`);
    }
  });
});

describe("a $0.00 purchased amount is a card check only when no original amount says more was tried (attemptedCents)", () => {
  const usd = (amount: unknown, currency: string | null = "USD") => ({ amount, currency });
  const tried = (purchased: unknown, original?: unknown) => attemptedCents({ id: "exp_t", purchased_amount: purchased, ...(original !== undefined ? { original_amount: original } : {}) } as never);

  it("a non-zero USD original amount is what was tried, not a $0.00 card check", () => {
    assert.equal(tried(usd(0), usd(9900)), 9900);
    assert.equal(tried(usd(0, ""), usd(4200, null)), 4200);
  });

  it("a non-zero original amount that does not read as USD makes the amount unknown (critical), never a card check", () => {
    assert.equal(tried(usd(0), usd(5000, "EUR")), null);
    assert.equal(tried(usd(0), usd("n/a")), "n/a");
    assert.equal(tried(usd(0), usd(-500)), -500);
  });

  it("with no original amount, or a $0.00 one in any currency, a $0.00 purchase is still a card check", () => {
    assert.equal(tried(usd(0)), 0);
    assert.equal(tried(usd(0), usd(0)), 0);
    assert.equal(tried(usd(0), usd(0, "EUR")), 0);
    assert.equal(tried(usd(0), { amount: null, currency: "USD" }), 0);
  });
});

describe("Brex declines: strict amounts through the derive, and the unknown ones logged by id", () => {
  const BREX = CONFIG.connectors.find((k) => k.id === "brex")!;
  const expense = (id: string, purchased: unknown, original?: unknown) => ({ id, purchased_at: "2026-12-14T03:40:00Z", payment_status: "DECLINED", merchant: { raw_descriptor: "EXAMPLE*STORE" }, billing_amount: { amount: 0, currency: "USD" }, purchased_amount: purchased, ...(original !== undefined ? { original_amount: original } : {}) });
  const derive = (expenses: ReturnType<typeof expense>[], logs: Record<string, unknown>[] = []) =>
    BREX.connector.derive!(
      expenses.map((e) => ({ kind: "brex.expense", key: e.id, day: "2026-12-14", payload: e })),
      { id: "brex", options: BREX.options, timeZone: CONFIG.org.time_zone, window: { from: "2026-12-04", to: "2026-12-14", backfill: false }, now: NOW, log: (m) => logs.push(m) },
    ).paymentEvents;
  /** [amount, attempted] of one decline. */
  const read = (purchased: unknown, original?: unknown) => {
    const [e] = derive([expense("exp_1", purchased, original)]);
    return [e.amount, e.attempted];
  };

  it("an empty or padded currency is USD: a $0.00 there is a card check, and an amount keeps its value", () => {
    assert.deepEqual(read({ amount: 0, currency: "" }), [0, true]);
    assert.deepEqual(read({ amount: 4200, currency: "USD " }), [42, true]);
    assert.deepEqual(read({ amount: 4200, currency: " usd" }), [42, true]);
  });

  it("an amount that is not integer cents in range is unknown: 1e3 notation, beyond 2^53, a negative amount", () => {
    assert.deepEqual(read({ amount: "1e3", currency: "USD" }), [null, false]);
    assert.deepEqual(read({ amount: 2 ** 53, currency: "USD" }), [null, false]);
    assert.deepEqual(read({ amount: "9007199254740993", currency: "USD" }), [null, false]);
    assert.deepEqual(read({ amount: -500, currency: "USD" }), [null, false]);
  });

  it("an unreadable USD purchased amount falls back to a usable original amount", () => {
    assert.deepEqual(read({ amount: "n/a", currency: "USD" }, { amount: 4200, currency: "USD" }), [42, true]);
    assert.deepEqual(read({ amount: -500, currency: "USD" }, { amount: 4200, currency: "USD" }), [42, true]);
    assert.deepEqual(read({ amount: "n/a", currency: "USD" }, { amount: 0, currency: "USD" }), [null, false]);
  });

  it("a $0.00 purchase with a non-zero original amount is a decline of that amount or of unknown amount, not a card check", () => {
    assert.deepEqual(read({ amount: 0, currency: "USD" }, { amount: 9900, currency: "USD" }), [99, true]);
    assert.deepEqual(read({ amount: 0, currency: "USD" }, { amount: 5000, currency: "EUR" }), [null, false]);
    assert.deepEqual(read({ amount: 0, currency: "USD" }, { amount: 0, currency: "USD" }), [0, true]);
  });

  it("each decline of unknown amount is logged with its expense id and why", () => {
    const logs: Record<string, unknown>[] = [];
    derive([expense("exp_ok", { amount: 0, currency: "USD" }), expense("exp_eur", { amount: 5000, currency: "EUR" }), expense("exp_bad", { amount: "1e3", currency: "USD" })], logs);
    assert.deepEqual(logs.filter((l) => l.event === "brex_decline_amount_unknown").sort((a, b) => String(a.id).localeCompare(String(b.id))), [
      { event: "brex_decline_amount_unknown", id: "exp_bad", reason: "invalid_amount" },
      { event: "brex_decline_amount_unknown", id: "exp_eur", reason: "no_usd_amount" },
    ]);
  });
});

describe("spike and week over week skip an invoice billed service too (evaluateTrends)", () => {
  it("the same prepayments on an invoice billed service raise no spike or week-over-week episode", () => {
    const invoice = SERVICES.map((s) => (s.id === "railway" ? { ...s, costType: "invoice" } : s));
    const trend = (e: { check: string; scope: { key: string } }) => (e.check === "spike" || e.check === "week_over_week") && e.scope.key === "service:railway";
    assert.ok(trendEpisodes(RAILWAY_METERED).some(trend), "control: metered, the prepayments raise trend episodes");
    assert.deepEqual(trendEpisodes(invoice).filter(trend), []);
  });
});

describe("contributor keys: contributorKey and keyService round-trip", () => {
  it("every built key reads back to its service, for plain ids, ids holding ':' and overlapping ids", () => {
    const services: ServiceRow[] = ["depot", "vendor:x", "aws", "aws:card", "x:sku:1"].map((id) => ({ id, name: id, category: "ci", owner: null, primaryConnector: "ci", costType: "metered" }));
    for (const s of services) {
      for (const kind of ["card", "sku", "repo", "org"]) {
        for (const id of [1, 42, 9007199254740991]) assert.equal(keyService(services, contributorKey(s.id, kind, id)), s.id, contributorKey(s.id, kind, id));
      }
      assert.equal(keyService(services, serviceKey(s.id)), s.id);
      assert.equal(keyService(new Set(services.map((x) => x.id)), contributorKey(s.id, "repo", 7)), s.id, "the same by a set of ids");
    }
  });
});

describe("the dashboard's payment problems leave a card check out themselves (model.ts paymentProblems)", () => {
  it("a $0.00 card check handed to the model is not listed; a real decline and a billed $0.00 one are", () => {
    const real = decline(41, "decline:real", "2026-12-14T03:40:00Z", 30.94, "EXAMPLE*SUITE");
    const events = [APPLE[0], real, LEGACY];
    const c = context(CONFIG, { read: { services: SERVICES, contributors: CONTRIBUTORS, facts: FACTS }, alerts: [], events, cards: [], fresh: [], coverage: new Map([["brex", "2026-09-01"]]), profiles: new Map() }, NOW);
    const m = alertsV2(c, "open");
    assert.deepEqual(m.payments.map((p) => p.event.externalId).sort(), ["decline:expense_legacy", "decline:real"]);
    assert.equal(m.payments.find((p) => p.event.externalId === "decline:expense_legacy")?.amount, null, "a billed $0.00 is shown as unknown, not $0.00");
  });
});

describe("the dashboard's payments-failing tile does not add an unknown amount as $0 (model.ts tiles.outstanding)", () => {
  const page = (events: PaymentEventRow[]) => {
    const c = context(CONFIG, { read: { services: SERVICES, contributors: CONTRIBUTORS, facts: FACTS }, alerts: [], events, cards: [], fresh: [], coverage: new Map([["brex", "2026-09-01"]]), profiles: new Map() }, NOW);
    const m = alertsV2(c, "open");
    return { m, shown: String(alertsV2View(m, { now: NOW, timeZone: CONFIG.org.time_zone, url: new URL("http://x/alerts") })) };
  };
  /** A critical decline of a known amount ($250 tried), and a stored ledger decline whose $500 is not what was tried (`attempted` null). */
  const BIG = decline(51, "decline:big", "2026-12-14T03:40:00Z", 250, "EXAMPLE*SUITE");
  const STORED = decline(3002, "decline:expense_stored", "2026-12-14T03:40:00Z", 500, "docusign", null, null);

  it("sums only the known amounts and counts the unknown ones apart", () => {
    const { m, shown } = page([BIG, STORED]);
    assert.equal(m.tiles.failing, 2);
    assert.equal(m.tiles.outstanding, 250, "the stored $500 is not what was tried: not added");
    assert.equal(m.tiles.unknownAmounts, 1);
    assert.match(shown, /about \$250 outstanding · 1 amount unknown/);
  });

  it("with only unknown amounts the tile says so, not 'about $0 outstanding'", () => {
    const { m, shown } = page([LEGACY]);
    assert.equal(m.tiles.failing, 1);
    assert.equal(m.tiles.unknownAmounts, 1);
    assert.doesNotMatch(shown, /about \$0 outstanding/);
    assert.match(shown, /1 amount unknown/);
  });
});
