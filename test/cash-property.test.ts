import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../src/config/index.ts";
import type { FactRow, ServiceRow } from "../src/db.ts";
import { context, overviewV2, serviceV2, type V2Read } from "../src/dashboard/v2/model.ts";
import { uncoveredCharges, type CardDay } from "../src/spend/uncovered.ts";
import { addDays } from "../src/time.ts";

/**
 * Properties, on generated data (a seeded generator, so a failure replays):
 *   - Cash (as charged): every service's total over the period is the sum of its card charges in it (its invoices when
 *     it has no card charge), excluded line items never; the range total is the sum over services.
 *   - Card charges beyond the closed usage they pay (spend/uncovered.ts) are never more than was charged, never below
 *     zero, and never count metered usage twice.
 */

/** mulberry32: a small seeded generator. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CONFIG = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  cards: { type: brex, auth: { token_env: TEST_BREX_TOKEN } }
`);
const cents = (n: number) => Math.round(n * 100);
const FROM = "2026-09-01";
const TO = "2026-11-30";
const NOW = new Date("2026-12-10T20:00:00Z");

/** One generated world: services, each with usage from its own connector, card charges (some excluded) and invoices. */
function world(r: () => number): { services: ServiceRow[]; facts: FactRow[] } {
  const n = 2 + Math.floor(r() * 5);
  const services: ServiceRow[] = [];
  const facts: FactRow[] = [];
  let contributor = 1;
  for (let i = 0; i < n; i++) {
    const id = `svc-${i}`;
    const shape = Math.floor(r() * 4); // 0 metered + card, 1 card only, 2 invoice only, 3 metered + invoice + card
    const primary = shape === 1 ? "cards" : shape === 2 ? "bills" : `usage-${i}`;
    services.push({ id, name: `Service ${i}`, category: "ci", primaryConnector: primary, owner: null, costType: shape === 1 ? "card" : shape === 2 ? "invoice" : "metered" });
    const days = 150;
    for (let d = 0; d < days; d++) {
      const day = addDays("2026-08-01", d);
      if ((shape === 0 || shape === 3) && r() < 0.7) facts.push({ service: id, connector: primary, day, kind: "usage", basis: "usage", list: 0, net: Math.round(r() * 5000) / 100, contributor: contributor });
      if (shape !== 2 && r() < 0.06) {
        const refund = r() < 0.15;
        const amount = Math.round(r() * 40000) / 100;
        facts.push({ service: id, connector: "cards", day, kind: refund ? "refund" : "usage", basis: "charge", list: 0, net: refund ? -amount : amount, contributor: contributor + 1 });
      }
      if (r() < 0.03) facts.push({ service: id, connector: "cards/excluded", day, kind: "usage", basis: "charge", list: 0, net: Math.round(r() * 9000) / 100, contributor: contributor + 2 });
      if ((shape === 2 || shape === 3) && r() < 0.04) facts.push({ service: id, connector: "bills", day, kind: "usage", basis: "invoice", list: 0, net: Math.round(r() * 60000) / 100, contributor: contributor + 3 });
    }
    contributor += 4;
  }
  return { services, facts };
}

/** What Cash must show for a service over [from, to]: its card charges (not excluded), else its invoices. */
function expectedCash(facts: FactRow[], service: string, from: string, to: string): number {
  const mine = facts.filter((f) => f.service === service && !f.connector.endsWith("/excluded"));
  const charges = mine.filter((f) => f.basis === "charge");
  const paid = charges.length ? charges : mine.filter((f) => f.basis === "invoice");
  return paid.filter((f) => f.day >= from && f.day <= to).reduce((t, f) => t + cents(f.net), 0);
}

const read = (w: { services: ServiceRow[]; facts: FactRow[] }): V2Read => ({
  read: { services: w.services, contributors: [], facts: w.facts },
  alerts: [],
  events: [],
  cards: [],
  fresh: [],
  coverage: new Map([...new Set(w.facts.map((f) => f.connector))].map((k) => [k, "2026-08-01"])),
  profiles: new Map(),
});

describe("property: Cash (as charged) is the card and invoice charges, for every service", () => {
  it("P1: the services table, its range total and each service page add up to the charges, over 60 generated worlds", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const w = world(rng(seed));
      const c = context(CONFIG, read(w), NOW, "2026-11-01", { span: 3, grain: "month", basis: "cash" });
      const m = overviewV2(c);
      let all = 0;
      for (const s of w.services) {
        const want = expectedCash(w.facts, s.id, FROM, TO);
        all += want;
        const line = m.services.find((l) => l.id === s.id);
        assert.equal(cents(line?.total ?? 0), want, `seed ${seed}: ${s.id} cash ${line?.total ?? "no row"} vs charges ${want / 100}`);
        const page = serviceV2(c, s.id);
        assert.equal(cents(page?.range?.total ?? 0), want, `seed ${seed}: ${s.id} service page range`);
      }
      assert.equal(cents(m.kpi.range?.total ?? 0), all, `seed ${seed}: range tile`);
      assert.equal(cents(m.chart.total), all, `seed ${seed}: chart total`);
    }
  });
});

describe("uncovered card charges (spend/uncovered.ts)", () => {
  const usage = (m: Record<string, number>) => new Map(Object.entries(m));
  const charge = (day: string, net: number, contributor = 7, service = "actions"): CardDay => ({ service, day, contributor, net });
  const total = (fs: FactRow[]) => fs.reduce((t, f) => t + cents(f.net), 0) / 100;

  it("U1: a seat charge beyond the closed usage counts; the usage charge does not", () => {
    const out = uncoveredCharges({ connector: "gh", usage: usage({ "2026-08-01": 300, "2026-09-01": 400 }), charges: [charge("2026-09-03", 300), charge("2026-09-27", 120), charge("2026-10-04", 400), charge("2026-10-27", 124)] });
    assert.deepEqual(out.map((f) => [f.day, f.net, f.connector, f.contributor, f.basis]), [["2026-09-27", 120, "gh", 7, "usage"], ["2026-10-27", 124, "gh", 7, "usage"]]);
  });

  it("U2: a month paid late (declined, then paid with the next month) is not counted as seats", () => {
    const out = uncoveredCharges({ connector: "gh", usage: usage({ "2026-04-01": 200, "2026-05-01": 150, "2026-06-01": 100 }), charges: [charge("2026-06-04", 350), charge("2026-06-27", 50), charge("2026-07-03", 100)] });
    assert.equal(total(out), 50);
  });

  it("U3: charges in the first month read pay usage before it: payment only", () => {
    assert.deepEqual(uncoveredCharges({ connector: "gh", usage: usage({ "2026-08-01": 10 }), charges: [charge("2026-08-27", 120), charge("2026-07-27", 120)] }), []);
  });

  it("U4: a refund takes back what was counted first", () => {
    const out = uncoveredCharges({ connector: "gh", usage: usage({ "2026-08-01": 0, "2026-09-01": 0 }), charges: [charge("2026-09-27", 120), charge("2026-10-02", -120)] });
    assert.equal(total(out), 0);
  });

  it("U5: usage of every service the connector is primary for is paid by the card (storage too)", () => {
    // $300 of Actions and $31 of storage in August: the $331 charge pays both, nothing is seats.
    const out = uncoveredCharges({ connector: "gh", usage: usage({ "2026-08-01": 331 }), charges: [charge("2026-09-04", 331)] });
    assert.deepEqual(out, []);
  });

  it("P2: over 300 generated histories, never below zero and never more than was charged", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const months = ["2026-01-01", "2026-02-01", "2026-03-01", "2026-04-01", "2026-05-01", "2026-06-01"];
      const u = usage(Object.fromEntries(months.map((m) => [m, Math.round(r() * 50000) / 100])));
      const charges: CardDay[] = [];
      for (let d = 0; d < 200; d++) if (r() < 0.08) charges.push(charge(addDays("2026-01-01", d), Math.round((r() < 0.1 ? -1 : 1) * r() * 60000) / 100, 7));
      const out = uncoveredCharges({ connector: "gh", usage: u, charges });
      // Running total never below zero.
      let run = 0;
      for (const f of [...out].sort((a, b) => a.day.localeCompare(b.day))) {
        run += cents(f.net);
        assert.ok(run >= 0, `seed ${seed}: counted ${run / 100} at ${f.day}`);
      }
      const after = charges.filter((c) => c.day >= "2026-02-01");
      const positive = after.reduce((t, c) => t + Math.max(0, cents(c.net)), 0);
      assert.ok(run <= positive, `seed ${seed}: counted ${run / 100} > charged ${positive / 100}`);
      // No dollar twice: what is counted is never more than the card's net charges (refunds taken off).
      const net = after.reduce((t, c) => t + cents(c.net), 0);
      assert.ok(run <= Math.max(0, net), `seed ${seed}: counted ${run / 100} vs net charges ${net / 100}`);
    }
  });
});
