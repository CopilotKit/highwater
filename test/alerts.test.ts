import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { actionsFrom, openScopeKeys, planAlerts, reconcileHuman, type AlertRow } from "../src/spend/alerts.ts";
import type { Episode, Scope } from "../src/spend/checks.ts";
import type { Condition } from "../src/spend/evaluate.ts";
import { Level, type LevelValue } from "../src/types.ts";

const scope: Scope = { key: "service:ci-runner", label: "CI runner", level: "service", service: "ci-runner", category: "ci", owner: null, kind: null };

function ep(openedOn: string, lastFlaggedOn: string, level: LevelValue, peak: LevelValue = level, closedOn: string | null = null): Episode {
  return {
    check: "spike",
    scope,
    openedOn,
    lastFlaggedOn,
    closedOn,
    closeReason: closedOn ? "back in range for 3 days" : null,
    level,
    peakLevel: peak,
    baseline: 100,
    days: [{ day: lastFlaggedOn, value: 900, baseline: 100, ratio: 9, level, partial: false }],
  };
}

function row(over: Partial<AlertRow>): AlertRow {
  return {
    id: 1,
    alertKey: "spike|service:ci-runner|2026-12-01",
    check: "spike",
    scopeKey: scope.key,
    scopeLabel: scope.label,
    level: Level.WARN,
    peakLevel: Level.WARN,
    sentLevel: Level.WARN,
    state: "open",
    openedOn: "2026-12-01",
    lastFlaggedOn: "2026-12-10",
    closedOn: null,
    closeReason: null,
    actionOn: null,
    actionBy: null,
    evidence: {},
    owner: null,
    notionPageId: null,
    lastSentDay: "2026-12-10",
    ...over,
  };
}

const base = { conditions: [] as Condition[], todayVendor: "2026-12-12", todayLocal: "2026-12-12", notifyWindowDays: 2, localDayOf: (d: Date) => d.toISOString().slice(0, 10), trendScope: () => "checked" as const, paymentEvent: () => null };

describe("alert life cycle", () => {
  it("posts when a recent alert opens", () => {
    const [p] = planAlerts({ ...base, existing: [], episodes: [ep("2026-12-12", "2026-12-12", Level.WARN)] });
    assert.equal(p.notice, "opened");
    assert.equal(p.row.state, "open");
  });

  it("records history quietly (backfill) and never 'raises' it later", () => {
    const [p] = planAlerts({ ...base, existing: [], episodes: [ep("2026-11-01", "2026-11-05", Level.URGENT, Level.CRITICAL, "2026-11-08")] });
    assert.equal(p.notice, null);
    // Not announced: sentLevel stays OK (nothing was posted), and an unannounced alert never "rises".
    assert.equal(p.row.sentLevel, Level.OK);
    assert.equal(p.row.state, "closed");
    const old = { ...p.row, id: 2, state: "open" as const, closedOn: null };
    assert.equal(planAlerts({ ...base, existing: [old], episodes: [ep("2026-11-01", "2026-11-06", Level.CRITICAL)] })[0].notice, null);
  });

  it("an alert still open from the past posts once on the first run", () => {
    const [p] = planAlerts({ ...base, existing: [], episodes: [ep("2026-11-08", "2026-12-12", Level.CRITICAL)] });
    assert.equal(p.notice, "opened");
  });

  it("posts again when the level rises", () => {
    const [p] = planAlerts({ ...base, existing: [row({})], episodes: [ep("2026-12-01", "2026-12-12", Level.URGENT)] });
    assert.equal(p.notice, "raised");
  });

  it("never repeats only because it is still critical on a new day, acknowledged or not", () => {
    const crit = row({ level: Level.CRITICAL, peakLevel: Level.CRITICAL, sentLevel: Level.CRITICAL, lastSentDay: "2026-12-11" });
    assert.equal(planAlerts({ ...base, existing: [crit], episodes: [ep("2026-12-01", "2026-12-12", Level.CRITICAL)] })[0].notice, null);
    assert.equal(planAlerts({ ...base, existing: [{ ...crit, lastSentDay: "2026-12-12" }], episodes: [ep("2026-12-01", "2026-12-12", Level.CRITICAL)] })[0].notice, null);
    const acked = planAlerts({ ...base, existing: [{ ...crit, state: "acknowledged" }], episodes: [ep("2026-12-01", "2026-12-12", Level.CRITICAL)] })[0];
    assert.equal(acked.notice, null);
    assert.equal(acked.row.state, "acknowledged");
  });

  it("a digest-only check says 'opened' once: the next run, still open and never posted, plans no second 'opened'", () => {
    const wow = { ...ep("2026-12-12", "2026-12-12", Level.WARN), check: "week_over_week" };
    const [first] = planAlerts({ ...base, existing: [], episodes: [wow] });
    assert.equal(first.notice, "opened");
    // Stored as the collector stores a digest-only notice: never marked sent.
    const [again] = planAlerts({ ...base, existing: [{ ...first.row, id: 7 }], episodes: [wow] });
    assert.equal(again.notice, null, again.reason);
    // A check that posts on its own and was never announced (a failed post) still says "opened" again: it is retried.
    const spike = ep("2026-12-12", "2026-12-12", Level.WARN);
    const [s1] = planAlerts({ ...base, existing: [], episodes: [spike] });
    assert.equal(planAlerts({ ...base, existing: [{ ...s1.row, id: 8 }], episodes: [spike] })[0].notice, "opened");
  });

  it("says so once when an alert closes", () => {
    const [p] = planAlerts({ ...base, existing: [row({})], episodes: [ep("2026-12-01", "2026-12-08", Level.WARN, Level.WARN, "2026-12-11")] });
    assert.equal(p.notice, "closed");
    assert.equal(p.row.state, "closed");
  });

  it("closes an alert the vendor's corrected data no longer supports", () => {
    const [p] = planAlerts({ ...base, existing: [row({})], episodes: [] });
    assert.equal(p.notice, "closed");
    assert.equal(p.row.closeReason, "corrected by vendor");
  });

  it("keeps a person's decision and feeds it to the replay", () => {
    const r = row({ state: "re-baselined", actionOn: "2026-12-11", actionBy: "notion", closedOn: "2026-12-11", closeReason: "re-baselined" });
    const [p] = planAlerts({ ...base, existing: [r], episodes: [ep("2026-12-01", "2026-12-10", Level.WARN, Level.WARN, "2026-12-11")] });
    assert.equal(p.row.state, "re-baselined");
    assert.equal(p.notice, null);
    assert.deepEqual(actionsFrom([r]).get("spike|service:ci-runner"), [{ day: "2026-12-11", action: "re-baselined" }]);
  });

  it("opens point-in-time conditions and closes them when they clear", () => {
    const cond: Condition = { check: "payment_failed", scope: { ...scope, key: "payment:mail:m1", label: "Vendor payment" }, level: Level.CRITICAL, text: "declined", evidence: {}, since: new Date("2026-12-11T18:00:00Z") };
    const [opened] = planAlerts({ ...base, existing: [], episodes: [], conditions: [cond] });
    assert.equal(opened.notice, "opened");
    assert.equal(opened.row.openedOn, "2026-12-11");
    const prev = { ...opened.row, id: 5, sentLevel: Level.CRITICAL as LevelValue, lastSentDay: "2026-12-12" };
    const [cleared] = planAlerts({ ...base, existing: [prev], episodes: [], conditions: [] });
    assert.equal(cleared.notice, "closed");
    assert.equal(cleared.row.closeReason, "resolved");
  });
});

describe("alert life cycle: announcements and people's decisions", () => {
  const payment = (since: string): Condition => ({ check: "payment_failed", scope: { ...scope, key: "payment:mail:m1", label: "Vendor payment" }, level: Level.CRITICAL, text: "declined", evidence: {}, since: new Date(`${since}T18:00:00Z`) });

  it("A2: an alert recorded quietly from history never posts CLOSED", () => {
    const [quiet] = planAlerts({ ...base, existing: [], episodes: [ep("2026-11-01", "2026-11-05", Level.WARN)] });
    assert.equal(quiet.notice, null);
    const saved = { ...quiet.row, id: 7 };
    const [closed] = planAlerts({ ...base, existing: [saved], episodes: [ep("2026-11-01", "2026-11-05", Level.WARN, Level.WARN, "2026-11-08")] });
    assert.equal(closed.row.state, "closed");
    assert.equal(closed.notice, null);
    const [gone] = planAlerts({ ...base, existing: [saved], episodes: [] });
    assert.equal(gone.row.state, "closed");
    assert.equal(gone.notice, null);
  });

  it("A21: an alert never announced (dry run, failed post) says 'opened', never 'raised'", () => {
    const [first] = planAlerts({ ...base, existing: [], episodes: [ep("2026-12-11", "2026-12-12", Level.WARN)] });
    assert.equal(first.notice, "opened");
    const unsent = { ...first.row, id: 3 }; // a dry run never marks it sent
    assert.equal(planAlerts({ ...base, existing: [unsent], episodes: [ep("2026-12-11", "2026-12-12", Level.WARN)] })[0].notice, "opened");
    assert.equal(planAlerts({ ...base, existing: [unsent], episodes: [ep("2026-12-11", "2026-12-12", Level.URGENT)] })[0].notice, "opened");
    // Never announced and no longer recent: it stays quiet at go-live.
    const old = { ...unsent, alertKey: "spike|service:ci-runner|2026-11-01", openedOn: "2026-11-01" };
    assert.equal(planAlerts({ ...base, existing: [old], episodes: [ep("2026-11-01", "2026-11-20", Level.URGENT)] })[0].notice, null);
    // Announced at WARN, now URGENT: that is a real rise.
    const sent = { ...unsent, sentLevel: Level.WARN as LevelValue };
    assert.equal(planAlerts({ ...base, existing: [sent], episodes: [ep("2026-12-11", "2026-12-12", Level.URGENT)] })[0].notice, "raised");
  });

  it("A3: a person's close of a point condition stands while the condition is still there", () => {
    const closed = row({ alertKey: "payment_failed|payment:mail:m1|2026-12-11", check: "payment_failed", scopeKey: "payment:mail:m1", scopeLabel: "Vendor payment", level: Level.CRITICAL, peakLevel: Level.CRITICAL, sentLevel: Level.CRITICAL, state: "closed", openedOn: "2026-12-11", lastFlaggedOn: "2026-12-12", closedOn: "2026-12-12", closeReason: "closed", actionOn: "2026-12-12", actionBy: "notion" });
    const [p] = planAlerts({ ...base, existing: [closed], episodes: [], conditions: [payment("2026-12-11")] });
    assert.equal(p.row.state, "closed");
    assert.equal(p.row.actionBy, "notion");
    assert.equal(p.notice, null);
    // Even after an outage of a few days (same event, same key), the decision stands.
    const [late] = planAlerts({ ...base, todayLocal: "2026-12-15", todayVendor: "2026-12-15", existing: [closed], episodes: [], conditions: [payment("2026-12-11")] });
    assert.equal(late.row.state, "closed");
    assert.equal(late.notice, null);
  });

  it("A3: a card condition that cleared and came back later opens a new alert", () => {
    const card: Condition = { check: "card_limit", scope: { ...scope, key: "card:brex:c1", label: "card Ops" }, level: Level.URGENT, text: "card Ops has used 96%", evidence: {}, since: new Date("2026-12-12T18:00:00Z") };
    const closed = row({ alertKey: "card_limit|card:brex:c1|2026-12-01", check: "card_limit", scopeKey: "card:brex:c1", state: "closed", openedOn: "2026-12-01", lastFlaggedOn: "2026-12-03", closedOn: "2026-12-03", closeReason: "closed", actionOn: "2026-12-03", actionBy: "cli", sentLevel: Level.URGENT });
    const [p] = planAlerts({ ...base, existing: [closed], episodes: [], conditions: [card] });
    assert.equal(p.row.alertKey, "card_limit|card:brex:c1|2026-12-12");
    assert.equal(p.row.state, "open");
    assert.equal(p.notice, "opened");
  });

  it("A20: each planned alert says where it came from and why", () => {
    const [opened] = planAlerts({ ...base, existing: [], episodes: [ep("2026-12-12", "2026-12-12", Level.WARN)] });
    assert.equal(opened.from, null);
    assert.match(opened.reason, /\w/);
    const [closed] = planAlerts({ ...base, existing: [row({})], episodes: [ep("2026-12-01", "2026-12-08", Level.WARN, Level.WARN, "2026-12-11")] });
    assert.equal(closed.from, "open");
    assert.match(closed.reason, /back in range/);
  });
});

describe("A18: reconcileHuman (the Notion State rule)", () => {
  it("records a person's decision on an open alert", () => {
    assert.deepEqual(reconcileHuman("acknowledged", row({})), { record: "acknowledged", overwrite: false });
    assert.deepEqual(reconcileHuman("closed", row({ state: "acknowledged" })), { record: "closed", overwrite: false });
  });
  it("never reopens: Acknowledged or Open on an alert the collector closed is overwritten with Closed", () => {
    const closed = row({ state: "closed", closedOn: "2026-12-12", closeReason: "resolved" });
    assert.deepEqual(reconcileHuman("acknowledged", closed), { record: null, overwrite: true });
    assert.deepEqual(reconcileHuman("open", closed), { record: null, overwrite: true });
  });
  it("lets a person change their own close to a re-baseline, and shows CLI decisions in Notion", () => {
    const mine = row({ state: "closed", actionBy: "notion", actionOn: "2026-12-11", closeReason: "closed" });
    assert.deepEqual(reconcileHuman("re-baselined", mine), { record: "re-baselined", overwrite: false });
    assert.deepEqual(reconcileHuman("open", row({ state: "acknowledged", actionBy: "cli" })), { record: null, overwrite: true });
    assert.deepEqual(reconcileHuman("open", row({})), { record: null, overwrite: false });
    assert.deepEqual(reconcileHuman(null, row({})), { record: null, overwrite: true });
  });
  it("openScopeKeys lists open trend alerts only", () => {
    const keys = openScopeKeys([row({}), row({ alertKey: "x", scopeKey: "contributor:a", state: "closed" }), row({ alertKey: "y", check: "card_limit", scopeKey: "card:b" })]);
    assert.deepEqual([...keys], ["service:ci-runner"]);
  });
});
