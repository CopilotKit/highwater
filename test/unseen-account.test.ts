/**
 * "Paying an account we can't see" (spend/unseen.ts), the decisions alone: which card charges the connected account's
 * payments account for, which are left (one alert per vendor and card), and the words with and without the card.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../src/config/index.ts";
import type { AccountPaymentRow, CardChargeRow } from "../src/db.ts";
import { Level } from "../src/types.ts";
import { boughtBy, ledgerOf, matchCharges, unseenAccountConditions, unseenAlertText, unseenText, type MonthTotal, type UnseenEvidence } from "../src/spend/unseen.ts";

const config = parseConfig(`
version: 1
org: { name: X, time_zone: America/Los_Angeles }
connectors:
  openrouter: { type: openrouter, auth: { management_key_env: TEST_OR } }
  datadog: { type: datadog, tax_rate: 0.105, auth: { api_key_env: TEST_DD_API, app_key_env: TEST_DD_APP } }
  anthropic: { type: anthropic, auth: { admin_key_env: TEST_ANTHROPIC } }
  brex:
    type: brex
    auth: { token_env: TEST_BREX }
    merchants:
      - { match: "^openrouter", service: openrouter }
      - { match: "^datadog", service: datadog }
      - { match: "^anthropic", service: anthropic }
services:
  openrouter: { name: OpenRouter, category: ai-api, cost_type: metered, primary_connector: openrouter }
  datadog: { name: Datadog, category: observability, cost_type: metered, primary_connector: datadog }
  anthropic: { name: Anthropic API, category: ai-api, cost_type: metered, primary_connector: anthropic }
alerts: { default_route: a }
outputs: { slack: { channels: { a: { webhook_env: TEST_SLACK } } } }
`);

const TODAY = "2026-12-12";
const charge = (id: string, service: string, day: string, amount: number, last4: string, holder: string | null = null, card: string | null = null): CardChargeRow => ({
  connector: "brex",
  externalId: id,
  service,
  day,
  amount,
  card: card ?? last4,
  cardLast4: last4,
  cardholder: holder,
});
const credits = (day: string, amount: number): AccountPaymentRow => ({ connector: "openrouter", service: "openrouter", day, amount, cumulative: true });
/** Our org: $1,500 then $2,500 of credits ($4,000 bought by Dec 12), paid by $1,582.50 and $2,638 on card 1111. */
const OURS = [charge("c1", "openrouter", "2026-11-11", 1582.5, "1111", "Alex Admin"), charge("c2", "openrouter", "2026-12-02", 2638, "1111", "Alex Admin")];
const run = (charges: CardChargeRow[], payments: AccountPaymentRow[] = [credits(TODAY, 4000)], months = new Map<string, MonthTotal[]>()) =>
  unseenAccountConditions({ config, charges, payments, months, today: TODAY });

describe("paying an account we can't see: matching", () => {
  it("card charges that bought the account's credits (plus the fee) do not alert", () => {
    const r = run(OURS);
    assert.deepEqual(r.conditions, []);
    const or = r.results.find((x) => x.service === "openrouter")!;
    assert.equal(or.state, "checked");
    assert.equal(or.paid, 2);
    assert.equal(or.unseen, 0);
  });

  it("charges the account's credits do not account for open one alert for their card, in the agreed words", () => {
    const r = run([...OURS, charge("x1", "openrouter", "2026-10-30", 318.42, "2222", "Pat Example"), charge("x2", "openrouter", "2026-11-12", 1203.27, "2222", "Pat Example")]);
    assert.equal(r.conditions.length, 1);
    const c = r.conditions[0];
    assert.equal(c.check, "unseen_account");
    assert.equal(c.level, Level.WARN);
    assert.equal(c.scope.key, "unseen:openrouter:2222");
    assert.equal(c.scope.service, "openrouter");
    // The stored scope label is the vendor alone: the dashboard renders it as is, and the card is admin only.
    assert.equal(c.scope.label, "OpenRouter");
    assert.equal(c.text, "A card (card and holder shown to admins only) bought $1,521.69 of OpenRouter credits since Oct 30 that never showed up in the OpenRouter account highwater watches. So those credits went to a different OpenRouter account, such as a personal one. Find out whose account it is, then either connect it to highwater or stop paying for it with this card.");
    assert.equal(c.evidence.title, "Credits bought for an OpenRouter account we don't monitor");
    assert.equal(c.evidence.total, 1521.69);
    assert.equal(c.evidence.since, "2026-10-30");
    assert.deepEqual((c.evidence.charges as { id: string }[]).map((x) => x.id), ["x1", "x2"]);
    assert.equal(c.since.toISOString().slice(0, 10), "2026-10-30");
  });

  it("one alert per (vendor, card): two cards on one vendor are two alerts, a second vendor is its own, one card's charges are one", () => {
    const months = new Map([["datadog", [{ month: "2026-09", net: 812.36, firstDay: "2026-09-01" }, { month: "2026-10", net: 966.43, firstDay: "2026-10-01" }, { month: "2026-11", net: 1104.18, firstDay: "2026-11-01" }]]]);
    const r = run(
      [
        ...OURS,
        charge("x1", "openrouter", "2026-10-30", 318.42, "2222"),
        charge("x2", "openrouter", "2026-11-12", 1203.27, "2222"),
        charge("x3", "openrouter", "2026-11-20", 400, "3333"),
        charge("d1", "datadog", "2026-10-10", 812.36, "4444"),
        charge("d2", "datadog", "2026-11-11", 966.44, "4444"),
        charge("d3", "datadog", "2026-11-14", 250, "5555"),
      ],
      [credits(TODAY, 4000)],
      months,
    );
    assert.deepEqual(r.conditions.map((c) => c.scope.key).sort(), ["unseen:datadog:5555", "unseen:openrouter:2222", "unseen:openrouter:3333"]);
    const two = r.conditions.find((c) => c.scope.key === "unseen:openrouter:2222")!;
    assert.equal((two.evidence.charges as unknown[]).length, 2, "both charges on the card are one alert");
    const dd = r.conditions.find((c) => c.scope.key === "unseen:datadog:5555")!;
    assert.match(dd.text, /^A card \(card and holder shown to admins only\) paid \$250\.00 of Datadog bills since Nov 14 that never showed up in the Datadog account highwater watches\. So those payments went to a different Datadog account, such as a personal one\./);
    assert.equal(dd.evidence.title, "Bills paid for a Datadog account we don't monitor");
  });

  it("each later rise in credits bought is a purchase between two reads; a charge newer than the reads (or the grace days) waits", () => {
    const reads = [credits("2026-12-01", 4000), credits("2026-12-05", 4500), credits("2026-12-08", 4500)];
    const r = run([...OURS.slice(0, 1), charge("c2", "openrouter", "2026-11-28", 2638, "1111"), charge("c3", "openrouter", "2026-12-06", 527.5, "1111"), charge("late", "openrouter", "2026-12-11", 999, "9999")], reads);
    assert.deepEqual(r.conditions, []);
    const or = r.results.find((x) => x.service === "openrouter")!;
    assert.equal(or.paid, 3);
    assert.equal(or.pending, 1, "the Dec 11 charge is newer than the newest read and inside the grace days");
  });

  it("a small top-up hides in no slack: what each charge bought is the charge less the vendor's fee (5.5%, at least $0.80)", () => {
    assert.equal(boughtBy(1582.5, { feeRate: 0.055, feeMin: 0.8 }), 1500);
    assert.equal(boughtBy(10.8, { feeRate: 0.055, feeMin: 0.8 }), 10);
    // $4,000 bought: $1,500 + $2,500. The $10.80 of July bought $10 somewhere else.
    const r = run([charge("tiny", "openrouter", "2026-07-23", 10.8, "2222"), ...OURS]);
    assert.deepEqual(r.conditions.map((c) => [c.scope.key, c.evidence.total, c.evidence.since]), [["unseen:openrouter:2222", 10.8, "2026-07-23"]]);
  });

  it("a replayed case: the org's $1,500 and $2,500 buys match $1,582.50 and $2,638; the three other-account buys ($1,532.49) stay unmatched", () => {
    const live = [
      charge("jul22", "openrouter", "2026-07-23", 10.8, "2222", "Pat Example"),
      charge("oct29", "openrouter", "2026-10-30", 318.42, "2222", "Pat Example"),
      charge("nov11a", "openrouter", "2026-11-12", 1203.27, "2222", "Pat Example"),
      charge("nov11b", "openrouter", "2026-11-12", 1582.5, "2222", "Pat Example"),
      charge("dec9", "openrouter", "2026-12-10", 2638, "2222", "Pat Example"),
    ];
    const r = run(live, [credits("2026-12-13", 4000)]);
    assert.equal(r.conditions.length, 1);
    assert.deepEqual((r.conditions[0].evidence.charges as { id: string }[]).map((x) => x.id), ["jul22", "oct29", "nov11a"]);
    assert.equal(r.conditions[0].evidence.total, 1532.49);
    assert.deepEqual(r.results.find((x) => x.service === "openrouter")!.ambiguous, [], "one set fits: $1,582.50 + $2,638");
  });

  it("when more than one set of charges fits a payment, none of them alerts (never a guess)", () => {
    const m = matchCharges([{ label: "x", amount: 100, from: null, to: TODAY }], [{ externalId: "a", day: "2026-12-01", amount: 104 }, { externalId: "b", day: "2026-12-02", amount: 104 }], { feeRate: 0, feeMin: 0, tolerance: 0.05 });
    assert.deepEqual([...m.paid].sort(), ["a", "b"]);
    assert.equal(m.ambiguous.length, 1);
  });

  it("a payment no set of charges fits leaves its charges unresolved, not alerted", () => {
    const r = run([charge("y1", "openrouter", "2026-11-01", 700, "1111")]);
    assert.deepEqual(r.conditions, []);
    assert.equal(r.results.find((x) => x.service === "openrouter")!.unresolved, 1);
  });

  it("a monthly bill: a charge within 2% of the month's spend pays it; months before the first whole month read are not judged", () => {
    const months = [{ month: "2026-10", net: 966.43, firstDay: "2026-10-01" }, { month: "2026-11", net: 1104.18, firstDay: "2026-11-01" }];
    const l = ledgerOf({ kind: "monthly", feeRate: 0, feeMin: 0, tolerance: 0.02, graceDays: 5, dueDays: 45 }, [], months, TODAY)!;
    assert.equal(l.judgeFrom, "2026-11-01");
    assert.deepEqual(l.receipts.map((x) => [x.label, x.amount, x.from, x.to]), [["2026-10 bill", 966.43, "2026-11-01", "2026-12-16"], ["2026-11 bill", 1104.18, "2026-12-01", "2027-01-15"]]);
    const r = run([charge("d0", "datadog", "2026-10-10", 812.36, "4444"), charge("d2", "datadog", "2026-11-11", 966.44, "4444"), charge("d4", "datadog", "2026-12-06", 1190, "4444")], [], new Map([["datadog", months]]));
    assert.deepEqual(r.conditions, [], "Oct 10 is before the first whole month's bill; Nov 11 pays October; Dec 6 is within 2% of November");
  });

  it("a connected vendor whose connector cannot see how its account is paid is skipped, with why", () => {
    const r = run([charge("a1", "anthropic", "2026-11-01", 500, "1111")]);
    assert.deepEqual(r.results.find((x) => x.service === "anthropic"), { service: "anthropic", connector: "anthropic", state: "skipped", reason: "the connector cannot see how the account is paid" });
    assert.ok(!r.conditions.some((c) => c.scope.service === "anthropic"));
  });
});

describe("paying an account we can't see: who sees the card", () => {
  const e: UnseenEvidence = { vendor: "OpenRouter", service: "openrouter", card: "AI tools", cardLast4: "2222", cardholder: "Pat Example", total: 1521.69, since: "2026-10-30", charges: [] };

  it("an admin's words name the card and its holder", () => {
    assert.equal(unseenText(e, false), 'Card ••2222 ("AI tools", Pat Example) bought $1,521.69 of OpenRouter credits since Oct 30 that never showed up in the OpenRouter account highwater watches. So those credits went to a different OpenRouter account, such as a personal one. Find out whose account it is, then either connect it to highwater or stop paying for it with this card.');
  });

  it("anyone else's words leave out the card and the holder; the vendor, amount and date stay", () => {
    const t = unseenAlertText({ ...e, text: unseenText(e, false) }, true);
    assert.equal(t, "A card (card and holder shown to admins only) bought $1,521.69 of OpenRouter credits since Oct 30 that never showed up in the OpenRouter account highwater watches. So those credits went to a different OpenRouter account, such as a personal one. Find out whose account it is, then either connect it to highwater or stop paying for it with this card.");
    for (const s of ["2222", "Pat Example", "AI tools"]) assert.ok(!t.includes(s), `no ${s}`);
  });

  it("stored evidence of another shape still gives Slack and Notion words, never the stored text and never an empty body", () => {
    const t = unseenAlertText({ text: 'Card ••2222 ("AI tools", Pat Example) bought $5.00 of OpenRouter credits', vendor: "OpenRouter" }, true);
    assert.ok(t.length > 0, "not empty");
    assert.match(t, /OpenRouter/);
    for (const s of ["2222", "Pat Example", "AI tools"]) assert.ok(!t.includes(s), `no ${s}: ${t}`);
    const none = unseenAlertText({ text: "Card ••2222" }, true);
    assert.ok(none.length > 0 && !none.includes("2222"), none);
  });
});
