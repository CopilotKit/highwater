import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { BrexTransaction } from "../src/connectors/brex/index.ts";
import type { UsageItem } from "../src/connectors/github/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { upsertFacts } from "../src/db.ts";
import { compactUsd } from "../src/dashboard/v2/html.ts";
import { parseConfig } from "../src/config/index.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import { addDays, daysInMonth } from "../src/time.ts";
import type { FetchLike } from "../src/types.ts";
import { dashboard, type Dashboard } from "./web-helpers.ts";

/**
 * Tying highwater to the card (and so to the books), on a real Postgres through the real collector and the real
 * dashboard. Vendor payloads are shaped like GitHub's billing usage report and Brex's transactions; every name, id and
 * amount is invented.
 *
 *   1. GitHub plan seats are charged on the same card as the metered usage, and the usage report never lists them: the
 *      card charges beyond the closed usage they pay are counted, the metered usage once.
 *   2. "Cash (as charged)" totals are the card charges, by charge date: the services table and the tiles, not only the
 *      chart.
 */
const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const YAML = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
collect: { backfill_from: 2026-08-01, exclude_accounts: [sandbox] }
connectors:
  github-main: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
  builds: { type: depot, auth: { token_env: TEST_DEPOT_TOKEN }, price_per_minute: { default: 0.006 }, build_per_minute: 0.04, storage_per_gb_month: 0.2 }
  cards:
    type: brex
    auth: { token_env: TEST_BREX_TOKEN }
    merchants:
      - { match: "^github", service: github-actions }
      - { match: "^depot", service: depot }
      - { match: "^example edge", service: edge }
  edge-bills: { type: cloudflare, account_id: 0123456789abcdef0123456789abcdef, auth: { token_env: TEST_CF_TOKEN } }
services:
  edge: { name: Edge network, vendor: example-edge, category: cloud, cost_type: invoice, primary_connector: edge-bills }
  github-actions: { name: GitHub Actions, vendor: github, category: ci, cost_type: metered, primary_connector: github-main }
  github-storage: { name: GitHub storage, vendor: github, category: ci, cost_type: metered, primary_connector: github-main }
  depot: { name: Depot, vendor: depot, category: ci, primary_connector: builds }
`;
const ENV = { TEST_GH_TOKEN: "placeholder", TEST_DEPOT_TOKEN: "placeholder", TEST_BREX_TOKEN: "placeholder", DATABASE_URL: "unused" };

/** Actions dollars per day by month (net), and $1 a day of Git LFS. */
const ACTIONS_PER_DAY: Record<string, number> = { "2026-08": 10, "2026-09": 10, "2026-10": 12, "2026-11": 20 };
const usageOf = (month: number): UsageItem[] => {
  const m = `2026-${String(month).padStart(2, "0")}`;
  const perDay = ACTIONS_PER_DAY[m];
  if (perDay == null) return [];
  const out: UsageItem[] = [];
  for (let d = 1; d <= daysInMonth(`${m}-01`); d++) {
    const date = `${m}-${String(d).padStart(2, "0")}T00:00:00Z`;
    out.push({ date, product: "actions", sku: "Actions Linux", quantity: perDay * 125, unitType: "Minutes", pricePerUnit: 0.008, grossAmount: perDay + 2, discountAmount: 2, netAmount: perDay, organizationName: "example-org", repositoryName: "web" });
    out.push({ date, product: "git_lfs", sku: "Git LFS storage", quantity: 14.3, unitType: "GigabyteHours", pricePerUnit: 0.07, grossAmount: 1, discountAmount: 0, netAmount: 1, organizationName: "example-org", repositoryName: "assets" });
    // An excluded repo (collect.exclude_accounts): never in the totals, but on the same card bill.
    if (m === "2026-09") out.push({ date, product: "actions", sku: "Actions Linux", quantity: 375, unitType: "Minutes", pricePerUnit: 0.008, grossAmount: 3, discountAmount: 0, netAmount: 3, organizationName: "example-org", repositoryName: "sandbox" });
  }
  return out;
};

const tx = (id: string, day: string, dollars: number, descriptor: string): BrexTransaction => ({
  id,
  card_id: "card-ops",
  description: descriptor,
  amount: { amount: dollars * 100, currency: "USD" },
  posted_at_date: day,
  type: "PURCHASE",
  merchant: { raw_descriptor: descriptor, mcc: "7372" },
});

/**
 * The card: each month's GitHub usage (Actions and LFS) charged early the next month, and the plan seats near the 27th.
 * August is the connector's first month, so its seat charge pays nothing it read and stays payment only.
 */
const GITHUB_CHARGES: [string, number][] = [
  ["2026-08-27", 120], // seats (first month)
  ["2026-09-04", 341], // August usage: 31 x $10 + 31 x $1
  ["2026-09-27", 124], // seats
  ["2026-10-05", 420], // September usage: 30 x $10 + 30 x $1, and the excluded sandbox repo's 30 x $3
  ["2026-10-27", 132], // seats
  ["2026-11-04", 403], // October usage: 31 x $12 + 31 x $1
  ["2026-11-27", 140], // seats
];
const DEPOT_CHARGES: [string, number][] = [
  ["2026-09-02", 250],
  ["2026-10-03", 275],
  ["2026-11-02", 310],
];
/**
 * An invoice-billed vendor: a small card charge in August (an add-on), its October invoice paid by card on Oct 20, and
 * its $10,000 November invoice paid another way (a bank transfer: no card charge).
 */
const EDGE_CHARGES: [string, number][] = [
  ["2026-08-12", 50],
  ["2026-10-20", 700],
];
const EDGE_INVOICES: [string, number][] = [
  ["2026-10-01", 700],
  ["2026-11-15", 10_000],
];
const TXS: BrexTransaction[] = [
  ...GITHUB_CHARGES.map(([d, a], i) => tx(`tx-gh-${i}`, d, a, "GITHUB, INC.")),
  ...DEPOT_CHARGES.map(([d, a], i) => tx(`tx-dp-${i}`, d, a, "DEPOT.DEV")),
  ...EDGE_CHARGES.map(([d, a], i) => tx(`tx-edge-${i}`, d, a, "EXAMPLE EDGE NETWORK")),
];

function fakeVendors(): FetchLike {
  return async (url, init) => {
    const u = new URL(url);
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (u.host === "api.brex.com" && u.pathname === "/v2/cards") return ok({ items: [{ id: "card-ops", card_name: "Ops", status: "ACTIVE", spend_controls: { spend_limit: { amount: 5000000 }, spend_available: { amount: 4000000 } } }], next_cursor: null });
    if (u.host === "api.brex.com") return ok({ items: TXS, next_cursor: null });
    if (u.host === "api.depot.dev") {
      // 1,000 runner minutes a day ($6) from August on; no container builds; no usage series.
      const body = JSON.parse(String(init?.body ?? "{}")) as { timeRange?: { startAt?: string } };
      const day = String(body.timeRange?.startAt ?? "").slice(0, 10);
      if (u.pathname.endsWith("/ListGithubActionsUsageByJob")) return ok(day >= "2026-08-01" ? { jobs: [{ repository: "example/api", workflowName: "CI", workflowPath: ".github/workflows/ci.yml", jobName: "test", billableSeconds: 60000 }] } : {});
      return ok({});
    }
    return ok({ usageItems: usageOf(Number(u.searchParams.get("year")) === 2026 ? Number(u.searchParams.get("month")) : 0) });
  };
}

/** A services-table row's period total on the overview, as shown. */
function rowTotal(body: string, name: string): string {
  const m = new RegExp(`>${name}</a>[\\s\\S]*?<td class="n">([^<]*)</td>`).exec(body);
  assert.ok(m, `no services-table row for ${name}`);
  return m[1];
}

/** One month's total in the spend chart's table view (monthly grain), as shown. */
function chartMonth(body: string, label: string): string {
  const card = body.slice(body.indexOf('id="chart"'));
  const tv = card.slice(card.indexOf('<details class="tv">'), card.indexOf("</details>"));
  const row = [...tv.matchAll(/<tr><td>([^<]*)<\/td>(?:<td class="n">[^<]*<\/td>)*<td class="n"><b>([^<]*)<\/b><\/td><\/tr>/g)].find((x) => x[1].replace(/ \(so far\)$/, "") === label);
  assert.ok(row, `no chart row for ${label}`);
  return row[2];
}

/** A tile's value by the start of its label. */
function tileValue(body: string, label: string): string {
  const m = new RegExp(`<div class="l">${label}[^<]*</div><div class="v">([^<]*)</div>`).exec(body);
  assert.ok(m, `no tile "${label}"`);
  return m[1];
}

const sum = (xs: [string, number][], from: string, to: string) => xs.filter(([d]) => d >= from && d <= to).reduce((t, [, a]) => t + a, 0);
const usd = (n: number) => `$${n.toLocaleString("en-US")}`;

// September to November 2026 (?month=2026-11&span=3): whole months, so the page is the same whatever day it runs.
const PERIOD = "month=2026-11&span=3";
const FROM = "2026-09-01";
const TO = "2026-11-30";
/** GitHub's metered usage over the period (Actions; LFS is GitHub storage). */
const ACTIONS = 30 * 10 + 31 * 12 + 30 * 20;
const SEATS = 124 + 132 + 140;

describe("highwater ties to the card: GitHub seats and the Cash view (Postgres)", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let d: Dashboard;
  before(async () => {
    d = await dashboard(URL_!, MIGRATIONS, YAML, async (db) => {
      const now = new Date("2026-12-01T20:00:00Z");
      const s = await collectOnce({ config: parseConfig(YAML), db, env: ENV, now, fetchImpl: fakeVendors(), log: () => {}, outputs: new LogOutputs(() => {}), notion: null, only: ["github-main", "builds", "cards"] });
      assert.deepEqual(s.sources.map((x) => [x.connector, x.state]).sort(), [["builds", "ok"], ["cards", "ok"], ["github-main", "ok"]]);
      // The invoice vendor's invoices, as its connector stores them (basis invoice).
      const invoices: FactInput[] = EDGE_INVOICES.map(([date, net]) => ({ service: "edge", date, kind: "usage", basis: "invoice", path: [{ kind: "account", id: "acct-1", name: "Example account" }], list: net, discount: 0, net, currency: "USD", quantity: null, unit: null }));
      await upsertFacts(db, "edge-bills", "invoice", invoices, 2, "2026-12-01");
    });
  });
  after(async () => d?.close());

  it("T1: GitHub Actions counts its metered usage once plus the plan seats on the card", async () => {
    const page = await d.page(`/?${PERIOD}`);
    assert.equal(page.status, 200);
    assert.equal(rowTotal(page.body, "GitHub Actions"), usd(ACTIONS + SEATS), "usage $1,272 + seats $396 (Sep 27, Oct 27, Nov 27)");
    assert.equal(rowTotal(page.body, "GitHub storage"), usd(91), "LFS once, from the usage report");
  });

  it("T2: Cash (as charged): each service's total is its card charges in the period, to the dollar", async () => {
    const page = await d.page(`/?${PERIOD}&basis=cash`);
    assert.equal(page.status, 200);
    assert.equal(rowTotal(page.body, "GitHub Actions"), usd(sum(GITHUB_CHARGES, FROM, TO)), "GitHub card charges Sep 1 to Nov 30");
    assert.equal(rowTotal(page.body, "Depot"), usd(sum(DEPOT_CHARGES, FROM, TO)), "Depot card charges Sep 1 to Nov 30");
    const edge = 700 + 10_000; // October's invoice once (paid by the Oct 20 charge), November's invoice (no charge)
    assert.equal(rowTotal(page.body, "Edge network"), usd(edge), "card charges plus the invoices no card charge paid");
    assert.equal(tileValue(page.body, "September – November, 3 months"), compactUsd(sum(GITHUB_CHARGES, FROM, TO) + sum(DEPOT_CHARGES, FROM, TO) + edge), "the range tile is the payments total");
  });

  it("T5: an invoice and a card charge are both cash, a card-paid invoice once, and a month's cash does not depend on the span", async () => {
    const nov = "month=2026-11";
    for (const span of [1, 3, 12]) {
      const page = await d.page(`/?${nov}&span=${span}&grain=month&basis=cash`);
      assert.equal(page.status, 200);
      assert.equal(chartMonth(page.body, "November 2026"), usd(10_000 + sum(GITHUB_CHARGES, "2026-11-01", TO) + sum(DEPOT_CHARGES, "2026-11-01", TO)), `span ${span}: November's cash`);
    }
    assert.equal(rowTotal((await d.page(`/?${nov}&span=1&basis=cash`)).body, "Edge network"), usd(10_000), "November: the $10,000 invoice, not $0");
    assert.equal(rowTotal((await d.page(`/?${nov}&span=12&basis=cash`)).body, "Edge network"), usd(50 + 700 + 10_000), "12 months: the add-on charge, the card-paid invoice once, the invoice");
  });

  it("T3: the GitHub Actions page under Cash shows the card charges for the range", async () => {
    const page = await d.page(`/service?id=github-actions&${PERIOD}&basis=cash`);
    assert.equal(page.status, 200);
    assert.equal(tileValue(page.body, "September – November, 3 months"), usd(sum(GITHUB_CHARGES, FROM, TO)));
  });

  it("T4: Accrued is unchanged for Depot (its usage, never its card charges)", async () => {
    const page = await d.page(`/?${PERIOD}`);
    const days = 30 + 31 + 30;
    assert.equal(rowTotal(page.body, "Depot"), usd(days * 6), "1,000 runner minutes a day at $0.006");
    assert.ok(addDays(FROM, days - 1) === TO);
  });
});
