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

/** A payment as it happened: what left the bank or card for a service, on which day. The ground truth Cash must show. */
interface Paid {
  service: string;
  day: string;
  cents: number;
}

interface World {
  services: ServiceRow[];
  /** What the sources store: usage, invoices, card charges (some excluded), and the seat facts spend/uncovered.ts adds. */
  facts: FactRow[];
  /** What was actually paid, written down as each payment is generated (never read back from `facts`). */
  paid: Paid[];
}

const MONTHS = ["2026-06-01", "2026-07-01", "2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01"];
const dayIn = (month: string, d: number) => addDays(month, d - 1);
const money2 = (r: () => number, max: number) => Math.round(r() * max * 100) / 100;

/**
 * One generated world. Each service is one way a vendor is paid; each payment is recorded in `paid` as it is made, and
 * the facts are what the sources would store for it:
 *   0  metered usage, charged in arrears on the card (GitHub-like): last month's usage early in the month, seats near
 *      the 27th, a refund now and then; the seat facts are what spend/uncovered.ts adds for it.
 *   1  card only (a subscription): charges and refunds.
 *   2  invoice billed, paid by bank transfer: invoice facts only.
 *   3  invoice billed, charged in arrears on the card (Railway-like): each month's invoice spread over its days, its
 *      total charged early the next month; some months paid by bank transfer instead.
 *   4  invoice billed with a card add-on: a small card charge, and a large invoice months later paid by bank transfer.
 * Every service also has excluded card charges now and then (never cash).
 */
function world(r: () => number): World {
  const n = 2 + Math.floor(r() * 5);
  const services: ServiceRow[] = [];
  const facts: FactRow[] = [];
  const paid: Paid[] = [];
  const fact = (service: string, connector: string, day: string, basis: "usage" | "invoice" | "charge", net: number, contributor: number) =>
    facts.push({ service, connector, day, kind: net < 0 ? "refund" : "usage", basis, list: 0, net, contributor });
  const charge = (service: string, day: string, net: number, contributor: number) => {
    fact(service, "cards", day, "charge", net, contributor);
    paid.push({ service, day, cents: cents(net) });
  };
  for (let i = 0; i < n; i++) {
    const id = `svc-${i}`;
    const shape = Math.floor(r() * 5);
    const primary = shape === 1 ? "cards" : shape === 0 ? `usage-${i}` : `bills-${i}`;
    services.push({ id, name: `Service ${i}`, category: "ci", primaryConnector: primary, owner: null, costType: shape === 1 ? "card" : shape === 0 ? "metered" : "invoice" });
    const k = 10 * (i + 1);
    if (shape === 0) {
      const usage = new Map<string, number>();
      MONTHS.forEach((m, mi) => {
        let total = 0;
        for (let d = 1; d <= 28; d++) {
          const net = money2(r, 40);
          total += cents(net);
          fact(id, primary, dayIn(m, d), "usage", net, k);
        }
        usage.set(m, total / 100);
        if (mi > 0) charge(id, dayIn(m, 3 + Math.floor(r() * 3)), usage.get(MONTHS[mi - 1]) ?? 0, k + 1);
        charge(id, dayIn(m, 27), 50 + Math.floor(r() * 200), k + 1);
        if (r() < 0.2) charge(id, dayIn(m, 28), -money2(r, 40), k + 1);
      });
      const cardDays = facts.filter((f) => f.service === id && f.basis === "charge").map((f) => ({ service: id, day: f.day, contributor: f.contributor, net: f.net }));
      for (const s of uncoveredCharges({ connector: primary, usage, charges: cardDays })) facts.push(s);
    } else if (shape === 1) {
      for (let d = 0; d < 180; d++) if (r() < 0.06) charge(id, addDays("2026-06-01", d), (r() < 0.15 ? -1 : 1) * money2(r, 400), k + 1);
    } else if (shape === 2 || shape === 3) {
      MONTHS.forEach((m, mi) => {
        const byCard = shape === 3 && r() < 0.75;
        let total = 0;
        for (let d = 1; d <= 28; d++) {
          const net = money2(r, 60);
          total += cents(net);
          fact(id, primary, dayIn(m, d), "invoice", net, k);
          if (!byCard) paid.push({ service: id, day: dayIn(m, d), cents: cents(net) });
        }
        if (byCard) charge(id, dayIn(MONTHS[mi + 1] ?? "2026-12-01", 2 + Math.floor(r() * 4)), total / 100, k + 1);
      });
    } else {
      charge(id, dayIn("2026-08-01", 12), money2(r, 90), k + 1);
      const inv = 2000 + money2(r, 9000);
      fact(id, primary, dayIn("2026-11-01", 15), "invoice", inv, k);
      paid.push({ service: id, day: dayIn("2026-11-01", 15), cents: cents(inv) });
    }
    for (let d = 0; d < 180; d++) if (r() < 0.02) fact(id, "cards/excluded", addDays("2026-06-01", d), "charge", money2(r, 90), k + 2);
  }
  return { services, facts, paid };
}

/** What Cash must show for a service over [from, to]: what was actually paid then (the generator's record). */
function expectedCash(w: World, service: string, from: string, to: string): number {
  return w.paid.filter((p) => p.service === service && p.day >= from && p.day <= to).reduce((t, p) => t + p.cents, 0);
}

const read = (w: World): V2Read => ({
  read: { services: w.services, contributors: [], facts: w.facts, payments: w.facts.filter((f) => f.basis === "charge" || f.basis === "invoice").map((f) => ({ service: f.service, connector: f.connector, day: f.day, basis: f.basis as "charge" | "invoice", net: f.net })) },
  alerts: [],
  events: [],
  cards: [],
  fresh: [],
  coverage: new Map([...new Set(w.facts.map((f) => f.connector))].map((k) => [k, "2026-06-01"])),
  profiles: new Map(),
});

describe("property: Cash (as charged) is what was actually paid, for every service", () => {
  it("P1: the services table, its range total, each service page and the chart are the payments made, over 60 generated worlds", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const w = world(rng(seed));
      const c = context(CONFIG, read(w), NOW, "2026-11-01", { span: 3, grain: "month", basis: "cash" });
      const m = overviewV2(c);
      // November alone, from a page that reads only the facts since October: the same payments, whatever the span.
      const late: World = { ...w, facts: w.facts.filter((f) => f.day >= "2026-10-01") };
      const nov = overviewV2(context(CONFIG, { ...read(late), read: { ...read(late).read, payments: read(w).read.payments } }, NOW, "2026-11-01", { span: 1, grain: "month", basis: "cash" }));
      let all = 0;
      for (const s of w.services) {
        assert.equal(cents(nov.services.find((l) => l.id === s.id)?.total ?? 0), expectedCash(w, s.id, "2026-11-01", TO), `seed ${seed}: ${s.id} November cash with span 1`);
        const want = expectedCash(w, s.id, FROM, TO);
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
