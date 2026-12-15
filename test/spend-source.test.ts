import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { object } from "../src/config/schema.ts";
import { reviewedIdsOf, spendSource, spendSourceOptions, type LedgerRead, type SpendSourceOptions } from "../src/connectors/spend-source/index.ts";
import type { RawRecord } from "../src/connectors/types.ts";

/** A made-up second ledger ("acme-card"): its records already carry the normalized ledger. */
const read: LedgerRead = {
  cards: [{ id: "c1", ruleName: "Eng", displayName: "Eng", last4: "1234", userId: "u1", active: true, limitCents: 100000, availableCents: 2500, period: "MONTHLY", currency: "USD" }, { id: "c2", ruleName: "Old", displayName: "Old", last4: "9999", userId: null, active: false, limitCents: null, availableCents: null, period: null, currency: "USD" }],
  users: [{ id: "u1", name: "Robin Example" }],
  charges: [
    { id: "t1", kind: "usage", date: "2026-12-03", usd: { cents: 12000 }, descriptor: "VERCEL INC.", merchantName: "Vercel", mcc: "5734", cardId: "c1" },
    { id: "t2", kind: "refund", date: "2026-12-04", usd: { cents: 2000 }, descriptor: "VERCEL INC.", merchantName: "Vercel", mcc: "5734", cardId: "c1" },
    { id: "t3", kind: "usage", date: "2026-12-05", usd: { cents: 900 }, descriptor: "CVS PHARMACY", merchantName: "", mcc: "5912", cardId: "c1" },
    { id: "t4", kind: "usage", date: "2026-12-05", usd: null, descriptor: "EUR SHOP", merchantName: "", mcc: null, cardId: null },
    { id: "t5", kind: "usage", date: "2026-12-06", usd: { cents: "x" }, descriptor: "BAD", merchantName: "", mcc: null, cardId: null },
  ],
  declines: [{ id: "d1", descriptor: "VERCEL INC.", mcc: null, attemptedUsdCents: 5000, reason: "card budget limit reached", cardId: "c1", seenAt: "2026-12-07T10:00:00Z" }],
};

const acme = spendSource<SpendSourceOptions & { auth: Record<string, never> }>({
  describe: { type: "acme-card", vendor: "acme", name: "Acme card", defaultCategory: "payments-billing", costType: "card", kinds: ["sku", "other"], credentials: [], everyHours: 1, settleDays: 3, rereadDays: 10, history: { by: "cap", days: 730, why: "test fixture" } },
  options: spendSourceOptions(/^\d{4}$/, object({})),
  fetch: async () => ({ records: [{ kind: "acme.ledger", key: "all", day: null, payload: read }], complete: [], unreadable: 0 }),
  normalize: (records: RawRecord[]) => records[0].payload as LedgerRead,
});

describe("SpendSource", () => {
  it("any ledger adapter gets the common rules, cash-basis facts, held charges, card rows, cards and declines", () => {
    const options = { merchants: [{ match: "vercel", card: null, service: "vercel", items: [] }], exclude: [], personal: { rules: [{ label: "drugstore", mcc: ["5912"], match: null }], allow: [] }, card_owners: { "1234": "Robin" }, auth: {} };
    const logs: Record<string, unknown>[] = [];
    const out = acme.derive!([{ kind: "acme.ledger", key: "all", day: null, payload: read }], { id: "acme", options, window: { from: "2026-12-01", to: "2026-12-31", backfill: false }, now: new Date(), log: (m) => logs.push(m) });
    assert.deepEqual(out.facts.map((f) => [f.service, f.date, f.kind, f.basis, f.net]), [["vercel", "2026-12-03", "usage", "charge", 120], ["vercel", "2026-12-04", "refund", "charge", -20]]);
    assert.deepEqual(out.held.map((h) => [h.externalId, h.disposition, h.reason, h.cardholder]), [["t3", "excluded", "personal-looking", "Robin"]]);
    assert.deepEqual((out.cardCharges ?? []).map((c) => [c.externalId, c.cardLast4, c.cardholder]), [["t1", "1234", "Robin"]]);
    assert.deepEqual(out.cards.map((c) => [c.externalId, c.limit, c.available]), [["c1", 1000, 25]]);
    assert.deepEqual(out.paymentEvents.map((p) => [p.externalId, p.vendor, p.amount, p.reason, p.card, p.cardLast4, p.cardholder]), [["decline:d1", "vercel", 50, "card budget limit reached", "Eng", "1234", "Robin"]]);
    assert.equal(out.unreadable, 2); // one charge with no USD amount, one unreadable amount
    assert.deepEqual(logs.map((l) => l.event), ["acme-card_cardholders", "acme-card_classified"]);
    assert.deepEqual(acme.serviceRefs!(options), [{ path: "merchants[0].service", id: "vercel" }]);
  });
});

describe("reviewed charges across spend sources", () => {
  it("every SpendSource's reviewed business charges count, whatever its vendor; a connector that is not a ledger never does", async () => {
    const { brex } = await import("../src/connectors/brex/index.ts");
    const { vercel } = await import("../src/connectors/vercel/index.ts");
    const reviewed = (...ids: string[]) => ({ reviewed_charges: ids.map((id) => ({ id, verdict: "business", category: "gifts and rewards", note: null })) });
    const connectors = [
      { type: "brex", connector: brex, options: reviewed("b1") },
      { type: "acme-card", connector: acme, options: { ...reviewed("a1", "a2"), reviewed_charges: [...reviewed("a1", "a2").reviewed_charges, { id: "a3", verdict: "personal", category: null, note: null }] } },
      { type: "vercel", connector: vercel, options: reviewed("v1") },
    ];
    assert.deepEqual(reviewedIdsOf(connectors).sort(), ["a1", "a2", "b1"]);
  });
});
