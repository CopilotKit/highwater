/**
 * card_transactions over the real surface (spec 8.2, 8.3; plan slot T4): the SDK client over real HTTP to startWeb,
 * Postgres 18 with the real logins. Non-admin: counted card charges only (day, service, amount), never a card column
 * or a held charge, even when the call sends the admin-only `include` or `merchant`. Admin (effective admin flag):
 * the card columns and held rows `include` asks for, the merchant filter on held charges, the notice and `_meta`.
 */
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import type { FactInput } from "../src/connectors/types.ts";
import { finishRun, loadCardPeople, loadServices, startRun, syncRegistry, upsertFacts } from "../src/db.ts";
import { RECENT_DAYS } from "../src/dashboard/model.ts";
import { readAlerts, readCards, readCoverage, readPaymentEvents, readRuns, readServiceProfiles, readSpend } from "../src/dashboard/queries.ts";
import { context, DEFAULT_VIEW, overviewV2, v2WindowStart } from "../src/dashboard/v2/model.ts";
import { sourceFreshness } from "../src/freshness.ts";
import { cardTransactionsTool } from "../src/mcp/tools/card-transactions.ts";
import { spendSummaryTool } from "../src/mcp/tools/spend-summary.ts";
import { loadCtx } from "../src/mcp/read.ts";
import { excludedSource, patternLine } from "../src/spend/exclusions.ts";
import { countsFor } from "../src/spend/series.ts";
import { arrearsConnectors } from "../src/spend/uncovered.ts";
import { addDays, DAY_MS, isoDay } from "../src/time.ts";
import { DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { mcpApp, type McpApp } from "./mcp-app.ts";
import { DEFAULT_ADMIN, REGULAR, sdkClient } from "./mcp-helpers.ts";
import { findSentinels, seedSentinels, sentinel } from "./mcp-sentinels.ts";

const DB = process.env.TEST_DATABASE_URL;

type ToolCallResult = { content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean; _meta?: Record<string, unknown> };
const textOf = (r: ToolCallResult) => r.content?.[0]?.text ?? "";

let app: McpApp | null = null;
after(async () => {
  await app?.close();
});

/** Two more counted card charges (the sentinel seed has one): SYNTHETIC holder and card. */
async function moreCharges(a: McpApp, today: string): Promise<void> {
  await a.owner.query(
    `insert into card_charge (connector, external_id, service_id, day, amount, card, card_last4, cardholder)
     values ('cards', 'charge-t4-1', 'hosting', $1, 120.25, 'Example card', '0000', 'Avery Example'),
            ('cards', 'charge-t4-2', 'ci-runner', $2, 987, 'Example card', '0000', 'Avery Example')`,
    [addDays(today, -1), addDays(today, -2)],
  );
}

async function seeded():Promise<{ a: McpApp; today: string }> {
  const a = await mcpApp({ dbUrl: DB ?? "", yaml: DASH_YAML, tools: (config) => [cardTransactionsTool(config)] });
  app = a;
  const now = a.base.clock.now;
  const today = isoDay(now);
  await seedDashboard(a.owner, a.config, today, now);
  await seedSentinels(a.owner, a.config, today, now);
  await moreCharges(a, today);
  // A good collector run now, so the envelope's as_of is set.
  const run = await startRun(a.owner, "cards", now);
  await finishRun(a.owner, run, true, 1, 0, null, null);
  return { a, today };
}

function assertEnvelope(s: Record<string, unknown>) {
  for (const k of ["as_of", "fresh", "basis", "truncated"]) assert.ok(Object.hasOwn(s, k), `${k} is present`);
  assert.equal(s.basis, "accrued");
  assert.equal(typeof s.fresh, "boolean");
  assert.equal(typeof s.truncated, "boolean");
  assert.match(String(s.as_of), / P[SD]T$/);
}

const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

describe("card_transactions", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  test("non-admin and admin forms over the SDK client", async () => {
    const { a, today } = await seeded();
    const from = addDays(today, -3);
    const expected = (
      await a.owner.query<{ day: string; service_id: string; amount: number }>(
        // Counted: from the service's spend source (its primary connector), as the dashboard's By person card counts them.
        "select c.day::text as day, c.service_id, c.amount::float8 as amount from card_charge c join service s on s.id = c.service_id and s.primary_connector = c.connector where c.day between $1::date and $2::date order by c.day desc, c.service_id, c.amount desc",
        [from, today],
      )
    ).rows.map((r) => ({ day: r.day, service: r.service_id, amount: money(Number(r.amount)), disposition: "counted" }));
    assert.ok(expected.length > 1, "the seed has card charges in range");

    // --- Non-admin: a regular person, read scope, sending the admin-only include and merchant anyway.
    const reg = await sdkClient(a, { as: REGULAR });
    const merchant = sentinel("held_charge", "merchant");
    const r = (await reg.client.callTool({ name: "card_transactions", arguments: { from, to: today, include: ["card", "holder", "excluded", "unclassified"], merchant } })) as ToolCallResult;
    assert.notEqual(r.isError, true, textOf(r));
    const s = r.structuredContent ?? {};
    assert.deepEqual(findSentinels(r), [], "no card or merchant sentinel in a non-admin result");
    assert.deepEqual(s.charges, expected, "amounts and days equal the seeded card_charge rows, counted only");
    assertEnvelope(s);
    assert.equal(s.truncated, false);
    assert.equal(r._meta, undefined, "no admin mark");
    // A service filter (by name) and an amount range on the non-admin form.
    const hosting = (await reg.client.callTool({ name: "card_transactions", arguments: { from, to: today, service: "Hosting", amount_min: 450, amount_max: 450 } })) as ToolCallResult;
    assert.deepEqual(hosting.structuredContent?.charges, [{ day: today, service: "hosting", amount: "450.00", disposition: "counted" }]);
    await reg.close();

    // An admin person whose token lacks highwater:admin gets the non-admin form too.
    const adminRead = await sdkClient(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read"] });
    const ar = (await adminRead.client.callTool({ name: "card_transactions", arguments: { from, to: today, include: ["card", "holder", "excluded"], merchant } })) as ToolCallResult;
    assert.deepEqual(findSentinels(ar), []);
    assert.deepEqual(ar.structuredContent?.charges, expected);
    await adminRead.close();

    // --- Admin: effective admin flag; include asks for the card columns and held rows; merchant filters held rows.
    const adm = await sdkClient(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin"] });
    const x = (await adm.client.callTool({ name: "card_transactions", arguments: { from, to: today, include: ["card", "holder", "excluded", "unclassified"], merchant: "held_charge-merchant" } })) as ToolCallResult;
    assert.notEqual(x.isError, true, textOf(x));
    const xs = x.structuredContent ?? {};
    assertEnvelope(xs);
    assert.deepEqual(x._meta, { highwater: { sensitivity: "admin" } });
    assert.match(textOf(x), /^Admin-only data\./);
    const charges = xs.charges as Record<string, unknown>[];
    const held = charges.filter((c) => c.disposition !== "counted");
    assert.deepEqual(held, [
      {
        day: today, service: null, amount: "61.50", disposition: "excluded", merchant, reason: sentinel("held_charge", "reason"),
        card: sentinel("held_charge", "card"), card_last4: sentinel("held_charge", "card_last4"), cardholder: sentinel("held_charge", "cardholder"),
      },
    ]);
    const all = (await adm.client.callTool({ name: "card_transactions", arguments: { from, to: today, include: ["card", "holder"] } })) as ToolCallResult;
    const sent = (all.structuredContent?.charges as Record<string, unknown>[]).find((c) => c.card === sentinel("card_charge", "card"));
    assert.ok(sent, "the card charge's card columns are included");
    assert.equal(sent.card_last4, sentinel("card_charge", "card_last4"));
    assert.equal(sent.cardholder, sentinel("card_charge", "cardholder"));
    // A merchant filter keeps held charges only: card_charge has no merchant column, so no card charge can match it.
    assert.equal(charges.filter((c) => c.disposition === "counted").length, 0, "no unfiltered card charges under a merchant filter");
    // Never an item or card id, even for an admin.
    assert.equal(findSentinels(x).some((f) => /item|card_id|detail|mcc/.test(f)), false);
    // A merchant that matches nothing drops the held row; without include, no card columns are read.
    const none = (await adm.client.callTool({ name: "card_transactions", arguments: { from, to: today, include: ["excluded"], merchant: "no such merchant's" } })) as ToolCallResult;
    assert.notEqual(none.isError, true, textOf(none));
    const noneRows = none.structuredContent?.charges as Record<string, unknown>[];
    assert.equal(noneRows.filter((c) => c.disposition !== "counted").length, 0);
    assert.deepEqual(findSentinels(noneRows), [], "no card columns without include card or holder");
    await adm.close();

    // The merchant filter value is never stored or logged verbatim.
    const audits = (await a.owner.query("select tool, args, outcome, admin from mcp_audit where tool = 'card_transactions' order by id")).rows;
    assert.ok(audits.length >= 5);
    assert.deepEqual(findSentinels(audits), []);
    assert.deepEqual(findSentinels(a.base.logs), []);
  });

  test("admin service and merchant filters apply to the whole union", async () => {
    await app?.close();
    app = null;
    const { a, today } = await seeded();
    const from = addDays(today, -3);
    const adm = await sdkClient(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin"] });
    const reg = await sdkClient(a, { as: REGULAR });

    // A service filter keeps that service's card charges only: held charges have no service, so none can match it.
    const svc = (await adm.client.callTool({ name: "card_transactions", arguments: { from, to: today, service: "hosting", include: ["excluded", "unclassified"] } })) as ToolCallResult;
    assert.notEqual(svc.isError, true, textOf(svc));
    const svcRows = svc.structuredContent?.charges as Record<string, unknown>[];
    assert.ok(svcRows.length > 0, "hosting has card charges in range");
    assert.deepEqual(svcRows.filter((c) => c.disposition !== "counted" || c.service !== "hosting"), [], "no held rows and no other service under a service filter");

    // A merchant filter keeps held charges only: card_charge has no merchant, so no card charge can match it.
    const mer = (await adm.client.callTool({ name: "card_transactions", arguments: { from, to: today, merchant: sentinel("held_charge", "merchant"), include: ["excluded", "unclassified"] } })) as ToolCallResult;
    assert.notEqual(mer.isError, true, textOf(mer));
    const merRows = mer.structuredContent?.charges as Record<string, unknown>[];
    assert.ok(merRows.length > 0, "the sentinel held charge matches");
    assert.deepEqual(merRows.filter((c) => c.disposition === "counted"), [], "no unfiltered card charges under a merchant filter");
    await adm.close();
    await reg.close();
  });

  test("bad days, reversed ranges and unknown services are refused", async () => {
    await app?.close();
    app = null;
    const { a, today } = await seeded();
    const from = addDays(today, -3);
    const adm = await sdkClient(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin"] });
    const reg = await sdkClient(a, { as: REGULAR });

    // Refusals: a fixed code, one audit row (outcome bad_input), never `internal`.
    const auditCount = async () => (await a.owner.query<{ n: number }>("select count(*)::int as n from mcp_audit where tool = 'card_transactions'")).rows[0].n;
    const cases: [Awaited<ReturnType<typeof sdkClient>>, string, Record<string, unknown>, string][] = [
      [reg, "impossible from", { from: "2026-02-31", to: today }, "bad_input"],
      [adm, "impossible to (admin)", { from, to: "2025-04-31" }, "bad_input"],
      [reg, "from after to", { from: today, to: from }, "bad_input"],
      [adm, "from after to (admin)", { from: today, to: from }, "bad_input"],
      [reg, "amount_min over amount_max", { from, to: today, amount_min: 500, amount_max: 100 }, "bad_input"],
      [adm, "amount_min over amount_max (admin)", { from, to: today, amount_min: 500, amount_max: 100 }, "bad_input"],
      [reg, "unknown service", { from, to: today, service: "no-such-service" }, "not_found"],
      [adm, "unknown service (admin)", { from, to: today, service: "no-such-service" }, "not_found"],
    ];
    // Every case runs; the observed result of each is compared at the end, so one failure does not hide the others.
    const want: Record<string, unknown>[] = [];
    const got: Record<string, unknown>[] = [];
    for (const [who, label, args, code] of cases) {
      const n0 = await auditCount();
      const r = (await who.client.callTool({ name: "card_transactions", arguments: args })) as ToolCallResult;
      const audits = (await auditCount()) - n0;
      const row = (await a.owner.query<{ outcome: string }>("select outcome from mcp_audit where tool = 'card_transactions' order by id desc limit 1")).rows[0];
      want.push({ label, isError: true, text: code, structured: { error: code }, audits: 1, outcome: "bad_input" });
      got.push({ label, isError: r.isError === true, text: textOf(r), structured: r.structuredContent, audits, outcome: row.outcome });
    }
    assert.deepEqual(got, want);
    await adm.close();
    await reg.close();
  });

  test("only the service's spend-source connector's charges are listed, as the dashboard's By person card counts them", async () => {
    await app?.close();
    app = null;
    const { a, today } = await seeded();
    const from = addDays(today, -3);
    // SYNTHETIC: the same charge on hosting (spend source `cards`) from a second card connector that is now disabled
    // (not in the config; its rows stay), and one more charge only that connector holds.
    await a.owner.query(
      `insert into card_charge (connector, external_id, service_id, day, amount, card, card_last4, cardholder)
       values ('old-cards', 'old-charge-1', 'hosting', $1, 120.25, 'Example card', '0000', 'Avery Example'),
              ('old-cards', 'old-charge-2', 'hosting', $2, 33.5, 'Example card', '0000', 'Avery Example')`,
      [addDays(today, -1), addDays(today, -2)],
    );
    // The dashboard: the service's primary connector, then loadCardPeople for the same span.
    const svc = (await loadServices(a.owner)).find((s) => s.id === "hosting");
    const source = svc?.primaryConnector ?? "";
    assert.equal(source, "cards");
    const people = await loadCardPeople(a.owner, "hosting", source, from, today);
    const dash = { charges: people.reduce((n, p) => n + p.charges, 0), total: money(people.reduce((n, p) => n + p.total, 0)) };
    assert.equal(dash.charges, 2, "the dashboard counts the two `cards` charges only");
    const sum = (rows: Record<string, unknown>[]) => ({ charges: rows.length, total: money(rows.reduce((n, c) => n + Number(c.amount), 0)) });

    const reg = await sdkClient(a, { as: REGULAR });
    const r = (await reg.client.callTool({ name: "card_transactions", arguments: { from, to: today, service: "hosting" } })) as ToolCallResult;
    assert.notEqual(r.isError, true, textOf(r));
    const adm = await sdkClient(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin"] });
    const x = (await adm.client.callTool({ name: "card_transactions", arguments: { from, to: today, service: "hosting" } })) as ToolCallResult;
    assert.notEqual(x.isError, true, textOf(x));
    // Unfiltered: no service's rows from a connector other than its spend source (ci-runner's `cards` row included).
    const all = (await reg.client.callTool({ name: "card_transactions", arguments: { from, to: today } })) as ToolCallResult;
    await reg.close();
    await adm.close();

    assert.deepEqual(
      { public: sum(r.structuredContent?.charges as Record<string, unknown>[]), admin: sum(x.structuredContent?.charges as Record<string, unknown>[]) },
      { public: dash, admin: dash },
      "MCP card_transactions equals the dashboard's By person card for hosting",
    );
    const allRows = all.structuredContent?.charges as Record<string, unknown>[];
    assert.deepEqual(allRows.map((c) => c.service), ["hosting", "hosting"], "unfiltered: only charges from each service's spend source");
  });

  test("max_rows cuts the list and sets truncated", async () => {
    await app?.close();
    app = null;
    const a = await mcpApp({ dbUrl: DB ?? "", yaml: DASH_YAML, mcp: { max_rows: 2 }, tools: (config) => [cardTransactionsTool(config)] });
    app = a;
    const now = a.base.clock.now;
    const today = isoDay(now);
    await seedDashboard(a.owner, a.config, today, now);
    await seedSentinels(a.owner, a.config, today, now);
    await moreCharges(a, today);
    // A third counted charge (hosting from its spend source `cards`): ci-runner's `cards` row is not counted.
    await a.owner.query("insert into card_charge (connector, external_id, service_id, day, amount) values ('cards', 'charge-t4-3', 'hosting', $1, 75)", [addDays(today, -4)]);
    const c = await sdkClient(a, { as: REGULAR });
    const r = (await c.client.callTool({ name: "card_transactions", arguments: { from: addDays(today, -30), to: today } })) as ToolCallResult;
    assert.equal((r.structuredContent?.charges as unknown[]).length, 2);
    assert.equal(r.structuredContent?.truncated, true);
    await c.close();
  });
});

/**
 * SYNTHETIC card services, one per spend-source case. `old-cards` is a disabled card connector whose rows stay.
 * - solo: fed by `cards` alone and no primary_connector line, so it stays null (config infers one only for two feeders).
 * - paired: primary `cards`, plus a different charge that only the disabled `old-cards` holds.
 * - dual: two enabled card connectors with primary `cards`; both hold the same charge.
 * - dupe: no primary line; `cards` and the disabled `old-cards` both feed it (config infers `cards`) and both hold the same charge.
 */
const PARITY_YAML = `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
people:
  alex: { name: Alex, team: platform }
connectors:
  cards: { type: brex, merchants: [{ match: "example solo", service: solo }, { match: "example paired", service: paired }, { match: "example dual", service: dual }, { match: "example dupe", service: dupe }] }
  cards2: { type: brex, merchants: [{ match: "example dual", service: dual }] }
  old-cards: { type: brex, enabled: false, merchants: [{ match: "example paired", service: paired }, { match: "example dupe", service: dupe }] }
services:
  solo: { name: Solo tool, category: cloud, cost_type: card }
  paired: { name: Paired tool, category: cloud, cost_type: card, primary_connector: cards }
  dual: { name: Dual tool, category: cloud, cost_type: card, primary_connector: cards }
  dupe: { name: Dupe tool, category: cloud, cost_type: card }
`;

/** [connector, service, amount]: each stored both as a card_charge row and as the connector's charge fact. */
const PARITY_CHARGES: [string, string, number][] = [
  ["cards", "solo", 42],
  ["cards", "paired", 100],
  ["old-cards", "paired", 33.5],
  ["cards", "dual", 70],
  ["cards2", "dual", 70],
  ["cards", "dupe", 55.25],
  ["old-cards", "dupe", 55.25],
];

/** A card fact of `amount` for `service` on `day` (SYNTHETIC card line), under `root` when given. */
const cardFact = (service: string, day: string, amount: number, root?: FactInput["path"][number]): FactInput => ({
  service, date: day, kind: "usage", basis: "charge", path: [...(root ? [root] : []), { kind: "card", id: "card-example", name: "Example card" }], list: amount, discount: 0, net: amount, currency: "USD", quantity: null, unit: null,
});

/** The parity app over PARITY_YAML with PARITY_CHARGES stored (facts and card_charge rows) for today. */
async function seedParity(): Promise<{ a: McpApp; now: Date; today: string }> {
  await app?.close();
  app = null;
  const a = await mcpApp({ dbUrl: DB ?? "", yaml: PARITY_YAML, tools: (config) => [cardTransactionsTool(config), spendSummaryTool(config)] });
  app = a;
  const now = a.base.clock.now;
  const today = isoDay(now);
  await syncRegistry(a.owner, a.config);
  assert.deepEqual(
    Object.fromEntries((await loadServices(a.owner)).map((s) => [s.id, s.primaryConnector])),
    { dual: "cards", dupe: "cards", paired: "cards", solo: null },
    "the stored spend sources the cases need",
  );
  const byConnector = new Map<string, FactInput[]>();
  PARITY_CHARGES.forEach(([connector, service, amount]) => byConnector.set(connector, [...(byConnector.get(connector) ?? []), cardFact(service, today, amount)]));
  for (const [connector, facts] of byConnector) await upsertFacts(a.owner, connector, "card", facts, 2, today);
  for (const [i, [connector, service, amount]] of PARITY_CHARGES.entries()) {
    await a.owner.query("insert into card_charge (connector, external_id, service_id, day, amount) values ($1, $2, $3, $4, $5)", [connector, `parity-${i}`, service, today, amount]);
  }
  return { a, now, today };
}

describe("card_transactions totals equal spend_summary and the dashboard", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  test("per service, over live HTTP: one connector with no primary line, primary plus a disabled connector, two enabled connectors, a duplicate charge", async () => {
    const { a, now, today } = await seedParity();

    // The dashboard: overviewV2 from its own reads (v2/index.ts load) for this clock and month.
    const [read, alerts, events, cards, runs, coverage, profiles] = await Promise.all([
      readSpend(a.owner, v2WindowStart(today, undefined, 1), arrearsConnectors(a.config)),
      readAlerts(a.owner, addDays(today, -RECENT_DAYS)),
      readPaymentEvents(a.owner, new Date(now.getTime() - RECENT_DAYS * DAY_MS)),
      readCards(a.owner),
      readRuns(a.owner),
      readCoverage(a.owner),
      readServiceProfiles(a.owner),
    ]);
    const o = overviewV2(context(a.config, { read, alerts, events, cards, fresh: sourceFreshness(a.config, runs, now), coverage, profiles }, now, null, DEFAULT_VIEW), null);

    const from = `${today.slice(0, 7)}-01`;
    const reg = await sdkClient(a, { as: REGULAR });
    const adm = await sdkClient(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin"] });
    const summary = (await reg.client.callTool({ name: "spend_summary", arguments: {} })) as ToolCallResult;
    assert.notEqual(summary.isError, true, textOf(summary));
    const summaryTotals = new Map((summary.structuredContent?.services as { id: string; total: string }[]).map((l) => [l.id, l.total]));
    const listed = async (who: typeof reg, service: string) => {
      const r = (await who.client.callTool({ name: "card_transactions", arguments: { from, to: today, service } })) as ToolCallResult;
      assert.notEqual(r.isError, true, textOf(r));
      return money((r.structuredContent?.charges as { amount: string; disposition: string }[]).filter((c) => c.disposition === "counted").reduce((n, c) => n + Number(c.amount), 0));
    };
    const want: Record<string, unknown> = {};
    const got: Record<string, unknown> = {};
    const expected: Record<string, string> = { solo: "42.00", paired: "100.00", dual: "70.00", dupe: "55.25" };
    for (const [service, total] of Object.entries(expected)) {
      const line = o.services.find((l) => l.id === service);
      want[service] = { card_transactions: total, card_transactions_admin: total, spend_summary: total, dashboard: total };
      got[service] = {
        card_transactions: await listed(reg, service),
        card_transactions_admin: await listed(adm, service),
        spend_summary: summaryTotals.get(service) ?? null,
        dashboard: line ? money(line.total) : null,
      };
    }
    await reg.close();
    await adm.close();
    assert.deepEqual(got, want, "each service's listed card charges add up to the spend spend_summary and the dashboard count");
  });

  test("excluded spend of a service with no primary connector stays out of loadCtx's profile total, spend_summary and card_transactions (countsFor)", async () => {
    const { a, now, today } = await seedParity();
    // SYNTHETIC: an excluded line item of solo (no primary connector), stored from `cards/excluded` under its pattern line.
    await upsertFacts(a.owner, excludedSource("cards"), "card", [cardFact("solo", today, 900, patternLine("example-excluded"))], 2, today);

    // The oracle: countsFor over every stored fact, all time.
    const services = await loadServices(a.owner);
    const primary = new Map(services.map((s) => [s.id, s.primaryConnector]));
    const facts = (await a.owner.query<{ service_id: string; connector: string; net: number }>("select service_id, connector, net_amount::float8 as net from spend_fact")).rows;
    const counted = (service: string) => money(facts.filter((f) => f.service_id === service && countsFor(f.connector, primary.get(service))).reduce((n, f) => n + Number(f.net), 0));
    assert.equal(counted("solo"), "42.00", "countsFor leaves the excluded 900 out");

    const from = `${today.slice(0, 7)}-01`;
    const reg = await sdkClient(a, { as: REGULAR });
    const summary = (await reg.client.callTool({ name: "spend_summary", arguments: {} })) as ToolCallResult;
    assert.notEqual(summary.isError, true, textOf(summary));
    const listed = (await reg.client.callTool({ name: "card_transactions", arguments: { from, to: today, service: "solo" } })) as ToolCallResult;
    assert.notEqual(listed.isError, true, textOf(listed));
    await reg.close();
    // The MCP's loader over the read-only login: the all-time profile its tools read.
    const { c } = await loadCtx(a.config, a.base.ro, now, null, DEFAULT_VIEW);
    const dashProfiles = await readServiceProfiles(a.owner);

    const ids = ["solo", "paired", "dual", "dupe"];
    const want = Object.fromEntries(ids.map((id) => [id, { counted: counted(id), mcp_profile: counted(id), dashboard_profile: counted(id) }]));
    const got = Object.fromEntries(ids.map((id) => [id, { counted: counted(id), mcp_profile: money(c.profiles.get(id)?.total ?? NaN), dashboard_profile: money(dashProfiles.get(id)?.total ?? NaN) }]));
    Object.assign(want.solo, { spend_summary: "42.00", card_transactions: "42.00" });
    Object.assign(got.solo, {
      spend_summary: (summary.structuredContent?.services as { id: string; total: string }[]).find((l) => l.id === "solo")?.total ?? null,
      card_transactions: money((listed.structuredContent?.charges as { amount: string }[]).reduce((n, x) => n + Number(x.amount), 0)),
    });
    assert.deepEqual(got, want, "every total equals countsFor; the non-excluded services' profile totals are unchanged");
  });
});
