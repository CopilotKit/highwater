import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PaymentEventRow } from "../src/db.ts";
import { PAYMENT_AGED_OUT, PAYMENT_MERGED, planAlerts, type AlertRow, type PlanInput } from "../src/spend/alerts.ts";
import { paymentAlertEvent, paymentConditions, paymentScopeKey } from "../src/spend/evaluate.ts";
import { noticePosting } from "../src/spend/notices.ts";
import { localParts } from "../src/time.ts";
import { Level, type LevelValue } from "../src/types.ts";

/**
 * One payment problem, one alert (the life cycle of payment alerts). The case recorded on Dec 14: one merchant declined
 * the same $4,000 on the same card four times in three seconds, with two reasons, and opened four alerts; each repeated
 * "still critical" every night; and each would close as "resolved" 7 days after its attempt though nothing was fixed.
 * Invented ids, card and holder.
 */
const TZ = "America/Los_Angeles";
const decline = (id: number, externalId: string, seenAt: string, reason: string, o: Partial<PaymentEventRow> = {}): PaymentEventRow => ({
  id,
  connector: "brex",
  externalId,
  vendor: "EXAMPLE AI",
  type: "declined",
  amount: 4000,
  attempted: true,
  card: "card-a",
  cardLast4: "0000",
  cardholder: "Example Holder",
  reason,
  summary: "card declined at EXAMPLE AI",
  seenAt: new Date(seenAt),
  ...o,
});
const CVV = "wrong security code (CVV)";
const LIMIT = "card budget limit reached";
/** Dec 14, 9:06 AM PST: four attempts, two reasons. */
const FOUR = [
  decline(1, "decline:expense_1", "2026-12-14T17:06:29Z", CVV),
  decline(2, "decline:expense_2", "2026-12-14T17:06:30Z", LIMIT),
  decline(3, "decline:expense_3", "2026-12-14T17:06:31Z", CVV),
  decline(4, "decline:expense_4", "2026-12-14T17:06:32Z", LIMIT),
];

/** One collector run's alert plan at `now`, from the stored events, as spend/run.ts collectOnce plans it. */
function run(now: Date, events: PaymentEventRow[], existing: AlertRow[]) {
  const loaded = events.filter((e) => e.seenAt <= now);
  const local = localParts(now, TZ).date;
  const input: PlanInput = {
    existing,
    episodes: [],
    conditions: paymentConditions(loaded, now),
    todayVendor: now.toISOString().slice(0, 10),
    todayLocal: local,
    notifyWindowDays: 2,
    localDayOf: (d) => localParts(d, TZ).date,
    trendScope: () => "checked",
    paymentEvent: (r) => paymentAlertEvent(r, loaded),
  };
  return planAlerts(input);
}

/**
 * Store a run's plan as spend/run.ts collectOnce does after a live run whose posts all went through: only a notice that
 * posts on its own (notices.ts noticePosting "post") is marked sent (markSent); a CLOSED or digest-only notice is not.
 * The scope key stays as first stored.
 */
function store(plan: ReturnType<typeof run>, existing: AlertRow[], now: Date): AlertRow[] {
  const day = localParts(now, TZ).date;
  return plan.map((p, i) => {
    const prev = existing.find((r) => r.alertKey === p.row.alertKey);
    const row = { ...p.row, id: prev?.id ?? 100 + existing.length + i, scopeKey: prev?.scopeKey ?? p.row.scopeKey };
    return p.notice && noticePosting(p) === "post" ? { ...row, sentLevel: Math.max(row.sentLevel, row.peakLevel) as LevelValue, lastSentDay: day } : row;
  });
}

/** As stored by the earlier release: one announced alert per attempt, its evidence without a problem key. */
function legacyRow(e: PaymentEventRow, id: number): AlertRow {
  const { problem: _p, attempts: _a, last_seen: _l, ...evidence } = paymentConditions([e], new Date("2026-12-14T17:10:00Z"))[0].evidence;
  return {
    id,
    alertKey: `payment_failed|${paymentScopeKey(e)}|2026-12-14`,
    check: "payment_failed",
    scopeKey: paymentScopeKey(e),
    scopeLabel: "EXAMPLE AI payment",
    level: Level.CRITICAL,
    peakLevel: Level.CRITICAL,
    sentLevel: Level.CRITICAL,
    state: "open",
    openedOn: "2026-12-14",
    lastFlaggedOn: "2026-12-16",
    closedOn: null,
    closeReason: null,
    actionOn: null,
    actionBy: null,
    evidence: { text: "EXAMPLE AI: declined", ...evidence },
    owner: null,
    notionPageId: null,
    lastSentDay: "2026-12-16",
  };
}

describe("payment alerts: one problem, one alert", () => {
  it("four declines of one card at one merchant, with two reasons, are one condition at the newest attempt", () => {
    const now = new Date("2026-12-14T17:10:00Z");
    const c = paymentConditions(FOUR, now);
    assert.equal(c.length, 1, JSON.stringify(c.map((x) => x.scope.key)));
    assert.equal(c[0].problem, "brex|EXAMPLE AI|0000");
    assert.equal(c[0].scope.key, paymentScopeKey(FOUR[3]));
    assert.equal(c[0].level, Level.CRITICAL);
    assert.equal(c[0].since.getTime(), FOUR[0].seenAt.getTime());
    assert.deepEqual([c[0].evidence.attempts, c[0].evidence.last_seen, c[0].evidence.reason], [4, FOUR[3].seenAt.toISOString(), LIMIT]);
  });

  it("another card at the same merchant, or the same card at another merchant, is another problem", () => {
    const now = new Date("2026-12-14T17:10:00Z");
    const other = [decline(5, "decline:expense_5", "2026-12-14T17:07:00Z", LIMIT, { cardLast4: "1111" }), decline(6, "decline:expense_6", "2026-12-14T17:08:00Z", LIMIT, { vendor: "OTHER CO" })];
    assert.deepEqual(paymentConditions([...FOUR, ...other], now).map((c) => c.problem).sort(), ["brex|EXAMPLE AI|0000", "brex|EXAMPLE AI|1111", "brex|OTHER CO|0000"]);
  });

  it("the problem's level is its worst attempt's, though the newest is below the critical line", () => {
    const small = decline(7, "decline:expense_7", "2026-12-14T17:09:00Z", LIMIT, { amount: 20 });
    assert.equal(paymentConditions([...FOUR, small], new Date("2026-12-14T17:10:00Z"))[0].level, Level.CRITICAL);
  });

  it("posts once, and a new attempt the next day updates that alert without a post", () => {
    const t1 = new Date("2026-12-14T17:10:00Z");
    const p1 = run(t1, FOUR, []);
    assert.deepEqual(p1.map((p) => p.notice), ["opened"]);
    let stored = store(p1, [], t1);
    // The next run at 12:07 AM PST, a new local day: no repeat.
    const t2 = new Date("2026-12-15T08:07:00Z");
    const p2 = run(t2, FOUR, stored);
    assert.deepEqual(p2.map((p) => [p.row.alertKey, p.notice]), [[stored[0].alertKey, null]]);
    stored = store(p2, stored, t2);
    // Dec 15, 10:00 AM PST: the merchant tries again. Same alert, updated, no post.
    const again = [...FOUR, decline(8, "decline:expense_8", "2026-12-15T18:00:00Z", LIMIT)];
    const t3 = new Date("2026-12-15T18:07:00Z");
    const p3 = run(t3, again, stored);
    assert.deepEqual(p3.map((p) => [p.row.alertKey, p.notice, p.row.state]), [[stored[0].alertKey, null, "open"]]);
    assert.equal(p3[0].row.scopeKey, stored[0].scopeKey, "the alert keeps the scope key it opened with");
    assert.deepEqual([p3[0].row.evidence.attempts, p3[0].row.evidence.last_seen], [5, "2026-12-15T18:00:00.000Z"]);
  });

  it("posts again when the problem gets worse", () => {
    const warn = [decline(9, "decline:expense_9", "2026-12-14T17:06:29Z", LIMIT, { amount: 20 })];
    const t1 = new Date("2026-12-14T17:10:00Z");
    const stored = store(run(t1, warn, []), [], t1);
    assert.equal(stored[0].sentLevel, Level.WARN);
    const worse = [...warn, decline(10, "decline:expense_10", "2026-12-14T19:00:00Z", LIMIT)];
    assert.deepEqual(run(new Date("2026-12-14T19:07:00Z"), worse, stored).map((p) => p.notice), ["raised"]);
  });

  it("never reposts 'still critical' on a new local day", () => {
    const t1 = new Date("2026-12-14T17:10:00Z");
    let stored = store(run(t1, FOUR, []), [], t1);
    const notices: (string | null)[] = [];
    for (let day = 15; day <= 20; day++) {
      const t = new Date(`2026-12-${day}T08:07:00Z`);
      const p = run(t, FOUR, stored);
      notices.push(...p.map((x) => x.notice));
      stored = store(p, stored, t);
    }
    assert.deepEqual(notices.filter((n) => n != null), []);
  });

  it("an alert whose problem had no new attempt for 7 days closes quietly, never as 'resolved'", () => {
    const t1 = new Date("2026-12-14T17:10:00Z");
    const stored = store(run(t1, FOUR, []), [], t1);
    // Dec 21, 9:07 AM PST: the newest attempt is 7 days old. Nothing settled it.
    const [p] = run(new Date("2026-12-21T17:07:00Z"), FOUR, stored);
    assert.deepEqual([p.row.state, p.row.closeReason, p.notice], ["closed", PAYMENT_AGED_OUT, null]);
    // The day before, it is still open.
    assert.deepEqual(run(new Date("2026-12-20T17:07:00Z"), FOUR, stored).map((x) => [x.row.state, x.notice]), [["open", null]]);
  });

  it("a later successful payment resolves it, and its CLOSED notice goes to the digest (never posted on its own)", () => {
    const t1 = new Date("2026-12-14T17:10:00Z");
    const stored = store(run(t1, FOUR, []), [], t1);
    const paid = [...FOUR, { ...decline(11, "payment:ok", "2026-12-15T17:00:00Z", ""), type: "succeeded", reason: null }];
    const [p] = run(new Date("2026-12-15T17:07:00Z"), paid, stored);
    assert.deepEqual([p.row.state, p.row.closeReason, p.notice, noticePosting(p)], ["closed", "resolved", "closed", "digest"]);
  });

  it("across the fall-back hour, a problem 7 x 24 hours without a new attempt closes as aged out, not 'resolved'", () => {
    // Oct 26, 12:30 AM PDT: the last attempt. Nov 1, 11:40 PM PST (DST ended that morning) is 168 hours and 10 minutes
    // on, so the attempt has left the window, but only 6 local days.
    const last = [decline(12, "decline:expense_12", "2026-10-26T07:30:00Z", LIMIT)];
    const t1 = new Date("2026-10-26T07:40:00Z");
    const stored = store(run(t1, last, []), [], t1);
    const [p] = run(new Date("2026-11-02T07:40:00Z"), last, stored);
    assert.deepEqual([p.row.state, p.row.closeReason, p.notice], ["closed", PAYMENT_AGED_OUT, null]);
  });

  it("a malformed last_seen in a stored alert neither breaks the run nor reads as 'resolved': it ages out by the day it opened", () => {
    const t1 = new Date("2026-12-14T17:10:00Z");
    const [a] = store(run(t1, FOUR, []), [], t1);
    const bad = { ...a, evidence: { ...a.evidence, last_seen: "not a time" } };
    const [p] = run(new Date("2026-12-21T17:07:00Z"), FOUR, [bad]);
    assert.deepEqual([p.row.state, p.row.closeReason], ["closed", PAYMENT_AGED_OUT]);
  });

  it("a failed payment merged into its problem is not said to be a card and merchant", () => {
    const failed = (id: number, seenAt: string) => decline(id, `invoice:${id}`, seenAt, "", { type: "failed", card: null, cardLast4: null, cardholder: null, connector: "billing-mail" });
    const two = [failed(20, "2026-12-14T17:00:00Z"), failed(21, "2026-12-14T18:00:00Z")];
    const plan = run(new Date("2026-12-16T20:07:00Z"), two, two.map((e, i) => legacyRow(e, 30 + i)));
    assert.deepEqual(plan.map((p) => [p.row.id, p.row.state, p.row.closeReason]).sort(), [[30, "open", null], [31, "closed", PAYMENT_MERGED]]);
    assert.doesNotMatch(PAYMENT_MERGED, /card|merchant/);
  });

  it("the one alert keeps the highest peak of the alerts merged into it", () => {
    const legacy = FOUR.map((e, i) => ({ ...legacyRow(e, 10 + i), level: Level.WARN, peakLevel: i === 2 ? Level.CRITICAL : Level.WARN }));
    const small = FOUR.map((e) => ({ ...e, amount: 20 }));
    const [carrier] = run(new Date("2026-12-16T20:07:00Z"), small, legacy).filter((p) => p.row.state === "open");
    assert.equal(carrier.row.level, Level.WARN, "control: the attempts as read now are WARN");
    assert.equal(carrier.row.peakLevel, Level.CRITICAL);
  });

  it("an alert an earlier release opened is planned once, though its stored card differs from the event as read now", () => {
    // Stored when its card read as 1111; the same event reads 0000 now, the newest of the 0000 problem. A 1111 problem is open too.
    const other = decline(22, "decline:expense_22", "2026-12-14T17:00:00Z", LIMIT, { cardLast4: "1111" });
    const stale = legacyRow(FOUR[3], 40);
    const plan = run(new Date("2026-12-16T20:07:00Z"), [...FOUR, other], [{ ...stale, evidence: { ...stale.evidence, cardLast4: "1111" } }]);
    const keys = plan.map((p) => p.row.alertKey);
    assert.equal(new Set(keys).size, keys.length, JSON.stringify(keys));
  });

  it("the alerts an earlier release opened per attempt merge quietly into the first one", () => {
    const legacy = FOUR.map((e, i) => legacyRow(e, 10 + i));
    const plan = run(new Date("2026-12-16T20:07:00Z"), FOUR, legacy);
    assert.deepEqual(
      plan.map((p) => [p.row.id, p.row.state, p.row.closeReason, p.notice]).sort(),
      [
        [10, "open", null, null],
        [11, "closed", PAYMENT_MERGED, null],
        [12, "closed", PAYMENT_MERGED, null],
        [13, "closed", PAYMENT_MERGED, null],
      ],
    );
  });
});
