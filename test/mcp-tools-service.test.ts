/**
 * service_spend and subscription_spend on the real surface: real Postgres 18 with the real logins, the real startWeb
 * with MCP wiring (test/mcp-app.ts), the official SDK client over Streamable HTTP. Spec section 12 row "Read tools return
 * data" for these two tools: values equal the dashboard model for the same span (a Ctx built from the dashboard's own
 * reads); a `from` result equals the sum of the matching `span` results; `provisional` is true exactly for the months
 * with a seeded provisional fact; subscription_spend's per-person Claude Code rows come only in the admin form (an admin
 * person with a highwater:admin token). Every name, email and amount here is invented.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { FactInput } from "../src/connectors/types.ts";
import { RECENT_DAYS } from "../src/dashboard/model.ts";
import { readAlerts, readCards, readCoverage, readPaymentEvents, readReported, readRuns, readServiceProfiles, readSpend } from "../src/dashboard/queries.ts";
import { billedFor, claudeCodeSection } from "../src/dashboard/v2/claude-code.ts";
import { context, contributorsV2, defaultGrain, parseMonth, serviceV2, v2WindowStart, type Ctx, type Span } from "../src/dashboard/v2/model.ts";
import { upsertFacts } from "../src/db.ts";
import { sourceFreshness } from "../src/freshness.ts";
import { ADMIN_NOTICE, claudeCode, seatLine, serviceItem, serviceTotals } from "../src/mcp/redact.ts";
import { serviceSpendTool } from "../src/mcp/tools/service-spend.ts";
import { subscriptionSpendTool } from "../src/mcp/tools/subscription-spend.ts";
import { arrearsConnectors } from "../src/spend/uncovered.ts";
import { addDays, addMonths, DAY_MS, isoDay } from "../src/time.ts";
import { DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { mcpApp, type McpApp } from "./mcp-app.ts";
import { DEFAULT_ADMIN, REGULAR, sdkClient } from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;

/** DASH_YAML plus an enabled claude-code connector whose billed line item is Claude Team's "Extra usage", Claude Team, and a long-history service. */
const T2_YAML = DASH_YAML.replace(
  "\nservices:\n",
  `
  claude-code:
    type: claude-code
    billed: { service: claude-team, item: Extra usage }
services:
  claude-team: { name: Claude Team, category: cloud, cost_type: card, primary_connector: cards }
  archive: { name: Archive, category: ci, primary_connector: builds }
`,
);

type ToolCallResult = { content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean; _meta?: Record<string, unknown> };
type Client = Awaited<ReturnType<typeof sdkClient>>;
type Row = Record<string, unknown>;

const ym = (first: string) => first.slice(0, 7);
/** Archive's seeded net in the month k months before the shown one (eight months are seeded). */
const ARCHIVE_MONTHS = 8;
const archiveNet = (k: number) => (k < ARCHIVE_MONTHS ? 100 + 10 * k : 0);

describe("service_spend and subscription_spend", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  let a: McpApp;
  let m0 = "";
  let reg: Client;
  let admRead: Client;
  let adm: Client;

  before(async () => {
    assert.notEqual(T2_YAML, DASH_YAML, "the additions went into the config text");
    a = await mcpApp({ dbUrl: DB ?? "", yaml: T2_YAML, tools: (config) => [serviceSpendTool(config), subscriptionSpendTool(config)] });
    const now = a.base.now();
    const today = isoDay(now);
    await seedDashboard(a.owner, a.config, today, now);
    m0 = (await dash(null, 1)).cal.m0;
    // Archive: one fact a month, eight months back (the shown month on its first day).
    const archive: FactInput[] = [];
    for (let k = 0; k < ARCHIVE_MONTHS; k++) {
      const month = addMonths(m0, -k);
      archive.push({ service: "archive", date: k === 0 ? month : addDays(month, 14), kind: "usage", basis: "usage", path: [{ kind: "project", id: "vault", name: "vault" }], list: archiveNet(k), discount: 0, net: archiveNet(k), currency: "USD", quantity: null, unit: null });
    }
    await upsertFacts(a.owner, "builds", "metered", archive, 2, today);
    // Claude Team on the card: two seat plans (vendor line items of kind seat) and the billed extra usage.
    const team = (id: string, kind: "seat" | "other", name: string, net: number): FactInput => ({ service: "claude-team", date: m0, kind: "usage", basis: "charge", path: [{ kind, id, name }], list: net, discount: 0, net, currency: "USD", quantity: null, unit: null });
    await upsertFacts(a.owner, "cards", "card", [team("team-seats", "seat", "Team seats", 250), team("max-seats", "seat", "Max seats", 100), team("extra-usage", "other", "Extra usage", 80)], 2, today);
    // Provisional exactly in two archive months (and nowhere else).
    await a.owner.query("update spend_fact set provisional = false");
    await a.owner.query("update spend_fact set provisional = true where service_id = 'archive' and day in ($1::date, $2::date)", [addDays(addMonths(m0, -2), 14), addDays(addMonths(m0, -5), 14)]);
    // Claude Code's pushed usage: two people and one row without a person.
    const usage: [string, string, string, string, number][] = [
      ["avery@example.com", "claude-opus-4-5", "cost", "", 30],
      ["avery@example.com", "claude-opus-4-5", "tokens", "input", 1000],
      ["alex@example.com", "claude-sonnet-4-5", "cost", "", 20],
      ["alex@example.com", "claude-sonnet-4-5", "tokens", "output", 500],
      ["", "claude-sonnet-4-5", "cost", "", 5],
    ];
    for (const [person, model, metric, type, value] of usage) {
      await a.owner.query("insert into reported_usage (connector, day, person, model, metric, type, value) values ('claude-code', $1, $2, $3, $4, $5, $6)", [m0, person, model, metric, type, value]);
    }
    reg = await sdkClient(a, { as: REGULAR });
    admRead = await sdkClient(a, { as: DEFAULT_ADMIN });
    adm = await sdkClient(a, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin"] });
  });

  after(async () => {
    for (const c of [reg, admRead, adm]) await c?.close();
    await a?.close();
  });

  /** The dashboard's Ctx for `month` and `span`: its own reads (the owner login), as v2Pages' load builds it. */
  async function dash(month: string | null, span: Span): Promise<Ctx> {
    const now = a.base.now();
    const today = isoDay(now);
    const asked = parseMonth(month);
    const db = a.owner;
    const start = v2WindowStart(today, asked && asked < today ? asked : undefined, span);
    const [read, alerts, events, cards, runs, coverage, profiles] = await Promise.all([
      readSpend(db, start, arrearsConnectors(a.config)),
      readAlerts(db, addDays(today, -RECENT_DAYS)),
      readPaymentEvents(db, new Date(now.getTime() - RECENT_DAYS * DAY_MS)),
      readCards(db),
      readRuns(db),
      readCoverage(db),
      readServiceProfiles(db),
    ]);
    return context(a.config, { read, alerts, events, cards, fresh: sourceFreshness(a.config, runs, now), coverage, profiles }, now, asked, { span, grain: defaultGrain(span), basis: "accrued" });
  }

  async function call(c: Client, name: string, args: Row): Promise<ToolCallResult> {
    return (await c.client.callTool({ name, arguments: args })) as ToolCallResult;
  }

  async function ok(c: Client, name: string, args: Row): Promise<Row> {
    const r = await call(c, name, args);
    assert.notEqual(r.isError, true, `${name} ${JSON.stringify(args)}: ${r.content?.[0]?.text ?? ""}`);
    const s = r.structuredContent ?? {};
    // The envelope S09 adds: as of the newest good run, fresh as /healthz decides, the basis and the cut.
    assert.equal(typeof s.as_of, "string", "as_of is set (a good run was seeded)");
    assert.equal(typeof s.fresh, "boolean");
    assert.equal(s.basis, "accrued");
    assert.equal(s.truncated, false);
    return s;
  }

  const monthsOf = (s: Row) => s.months as { month: string; total: string; provisional: boolean }[];
  const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

  test("tools/list advertises both tools, read-only", async () => {
    const t = await reg.client.listTools();
    const by = new Map(t.tools.map((x) => [x.name, x]));
    for (const n of ["service_spend", "subscription_spend"]) assert.equal(by.get(n)?.annotations?.readOnlyHint, true, n);
    assert.deepEqual(Object.keys((by.get("service_spend")?.inputSchema as { properties?: object }).properties ?? {}).sort(), ["from", "month", "service", "span"]);
  });

  test("service_spend with span equals the dashboard model for the same span; provisional exactly on the seeded months", async () => {
    const provisional = new Set([ym(addMonths(m0, -2)), ym(addMonths(m0, -5))]);
    for (const span of [1, 3, 6, 12] as const) {
      for (const [service, id] of [["archive", "archive"], ["CI runner", "ci-runner"]]) {
        const s = await ok(reg, "service_spend", { service, span });
        const c = await dash(null, span);
        const m = serviceV2(c, id);
        const k = contributorsV2(c, id);
        assert.ok(m && k);
        assert.deepEqual(s.service, { id, name: m.service.name });
        assert.equal(s.month, ym(m0));
        assert.equal(s.span, span);
        const months = monthsOf(s);
        assert.deepEqual(
          months.map((x) => x.month),
          [...c.period.months].reverse().map(ym),
          `${id} span ${span}: the span's months, oldest first`,
        );
        // Each month's total is the model's: the shown month is the period's own total, the one before it last month,
        // and together they are the span's range total.
        assert.equal(months.at(-1)?.total, money(m.period.now), `${id} span ${span}: the shown month`);
        if (span > 1) {
          assert.equal(months.at(-2)?.total, money(m.lastMonth), `${id} span ${span}: last month`);
          assert.equal(money(months.reduce((t, x) => t + Number(x.total), 0)), money(m.range?.total ?? NaN), `${id} span ${span}: the range total`);
        }
        if (id === "archive") {
          assert.deepEqual(
            months.map((x) => x.total),
            months.map((_, i) => money(archiveNet(months.length - 1 - i))),
            `archive span ${span}: the seeded amounts`,
          );
          assert.deepEqual(
            months.filter((x) => x.provisional).map((x) => x.month),
            months.map((x) => x.month).filter((x) => provisional.has(x)),
            `archive span ${span}: provisional exactly on the seeded months`,
          );
        } else assert.deepEqual(months.filter((x) => x.provisional), [], "no provisional fact on the CI runner");
        const totals = serviceTotals({ mtd: m.period.now, lastMonth: m.lastMonth, monthBefore: m.monthBefore });
        for (const key of ["mtd", "lastMonth", "monthBefore"]) assert.equal(s[key], totals[key], `${id} span ${span}: ${key}`);
        assert.deepEqual(s.items, k.items.map(serviceItem), `${id} span ${span}: line items as the contributors model gives them`);
      }
    }
  });

  test("service_spend with from equals the sum of the matching span results; at most 24 months", async () => {
    const from = ym(addMonths(m0, -5));
    const s = await ok(reg, "service_spend", { service: "archive", from });
    assert.equal(s.span, null);
    const six = await ok(reg, "service_spend", { service: "archive", span: 6 });
    assert.deepEqual(monthsOf(s), monthsOf(six), "from 6 months back = span 6, month by month and provisional");
    const near = (await dash(null, 3)).period;
    const nearM = serviceV2(await dash(null, 3), "archive");
    const farM = serviceV2(await dash(ym(addMonths(m0, -3)), 3), "archive");
    assert.ok(nearM?.range && farM?.range && near.months.length === 3);
    assert.equal(money(monthsOf(s).reduce((t, x) => t + Number(x.total), 0)), money(nearM.range.total + farM.range.total), "the two span-3 ranges together");
    assert.equal(s.mtd, six.mtd);
    // The CI runner too (its card charge, from another source, is counted in neither).
    const ciFrom = await ok(reg, "service_spend", { service: "ci-runner", from: ym(addMonths(m0, -2)) });
    const ciSpan = await ok(reg, "service_spend", { service: "ci-runner", span: 3 });
    assert.deepEqual(monthsOf(ciFrom), monthsOf(ciSpan), "CI runner: from = span 3");
    // 24 months is the limit; 25, a `from` after the month, both span and from, or an unknown service are refused.
    const long = await ok(reg, "service_spend", { service: "archive", from: ym(addMonths(m0, -23)) });
    assert.equal(monthsOf(long).length, 24);
    // Each refusal is a fixed code (spec section 8 rule 8), audited once with outcome bad_input, and no error text
    // reaches the result, the logs or the audit row. 30 months back is the case from the slot report.
    const cases: [Row, string][] = [
      [{ service: "archive", from: ym(addMonths(m0, -24)) }, "bad_input"],
      [{ service: "archive", from: ym(addMonths(m0, -29)) }, "bad_input"],
      [{ service: "archive", from: ym(addMonths(m0, 1)), month: ym(m0) }, "bad_input"],
      [{ service: "archive", from, span: 3 }, "bad_input"],
      [{ service: "no-such-service" }, "not_found"],
    ];
    for (const [args, code] of cases) {
      const auditCount = async () => (await a.owner.query<{ n: number }>("select count(*)::int as n from mcp_audit where tool = 'service_spend'")).rows[0].n;
      const n0 = await auditCount();
      const logs0 = a.base.logs.length;
      const r = await call(reg, "service_spend", args);
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.equal(r.content?.[0]?.text, code, JSON.stringify(args));
      assert.deepEqual(r.structuredContent, { error: code }, "no data on a refused call");
      assert.equal(await auditCount(), n0 + 1, "exactly one audit row");
      const row = (await a.owner.query<{ outcome: string; args: unknown }>("select outcome, args from mcp_audit where tool = 'service_spend' order by id desc limit 1")).rows[0];
      assert.equal(row.outcome, "bad_input", JSON.stringify(args));
      const fresh = a.base.logs.slice(logs0);
      const calls = fresh.filter((l) => l.event === "mcp_call" && l.tool === "service_spend");
      assert.equal(calls.length, 1, "one mcp_call line");
      assert.equal(calls[0].outcome, "bad_input");
      assert.equal(calls[0].code, code);
      const seen = JSON.stringify([r, row, fresh]);
      assert.equal(seen.includes("service_spend:"), false, "no exception text anywhere");
      assert.equal(fresh.some((l) => l.event === "mcp_tool_failed"), false, "a refusal is not a tool failure");
    }
  });

  /** subscription_spend's non-admin fields from the dashboard model for the shown month. */
  async function expectedSubscriptions() {
    const c = await dash(null, 1);
    const seats = c.read.services.flatMap((svc) => {
      const k = contributorsV2(c, svc.id);
      return k?.seats ? [seatLine({ id: svc.id, name: svc.name, seats: k.seats })] : [];
    });
    const rows = await readReported(a.owner, "claude-code", c.period.from, c.period.to, false);
    const billed = billedFor(c.read.facts, c.read.contributors, "claude-team", "Extra usage", c.period.from, c.period.to);
    return { seats, claude: claudeCode(claudeCodeSection(rows, billed, false), "read") };
  }

  test("subscription_spend (non-admin): seat line items and Claude Code totals as the dashboard builds them; no person", async () => {
    const r = await call(reg, "subscription_spend", {});
    const s = await ok(reg, "subscription_spend", {});
    const e = await expectedSubscriptions();
    assert.equal(s.month, ym(m0));
    assert.deepEqual(s.seat_line_items, e.seats);
    assert.deepEqual(s.seat_line_items, [{ id: "claude-team", name: "Claude Team", total: "350.00", line_items: 2 }]);
    assert.deepEqual(s.claude_code, e.claude);
    assert.deepEqual(s.claude_code, {
      reported: "55.00",
      billed: "80.00",
      unattributed: "25.00",
      over: null,
      models: [
        { model: "claude-opus-4-5", cost: "30.00", tokenTotal: 1000 },
        { model: "claude-sonnet-4-5", cost: "25.00", tokenTotal: 500 },
      ],
    });
    assert.equal(r._meta, undefined, "not marked admin");
    assert.doesNotMatch(JSON.stringify(r), /example\.com/, "no email anywhere in a non-admin result");
  });

  test("subscription_spend: an admin person with only highwater:read gets the non-admin form", async () => {
    const r = await call(admRead, "subscription_spend", {});
    const s = await ok(admRead, "subscription_spend", {});
    assert.equal((s.claude_code as Row).people, undefined);
    assert.equal(r._meta, undefined);
    assert.doesNotMatch(JSON.stringify(r), /example\.com/);
  });

  test("subscription_spend (admin form): per-person Claude Code rows, only for an admin with a highwater:admin token", async () => {
    const r = await call(adm, "subscription_spend", {});
    const s = await ok(adm, "subscription_spend", {});
    const e = await expectedSubscriptions();
    assert.deepEqual(s.seat_line_items, e.seats, "the non-admin fields, unchanged");
    const { people, ...rest } = s.claude_code as Row;
    assert.deepEqual(rest, e.claude);
    assert.deepEqual(people, [
      { email: "avery@example.com", cost: "30.00", tokenTotal: 1000, models: [{ model: "claude-opus-4-5", cost: "30.00", tokenTotal: 1000 }] },
      { email: "alex@example.com", cost: "20.00", tokenTotal: 500, models: [{ model: "claude-sonnet-4-5", cost: "20.00", tokenTotal: 500 }] },
      { email: "", cost: "5.00", tokenTotal: 0, models: [{ model: "claude-sonnet-4-5", cost: "5.00", tokenTotal: 0 }] },
    ]);
    assert.deepEqual(r._meta, { highwater: { sensitivity: "admin" } });
    assert.ok(r.content?.[0]?.text?.startsWith(ADMIN_NOTICE), "the admin notice comes first");
    const audit = await a.owner.query<{ admin: boolean }>("select admin from mcp_audit where tool = 'subscription_spend' order by id desc limit 1");
    assert.equal(audit.rows[0]?.admin, true, "audited as an admin result");
  });

  // The two tests below change the seed (an uncovered card charge) or the live config, so they come last.

  test("service_spend max_rows bounds line items with their children; truncated when any is cut", async () => {
    const before = a.config.web.mcp.max_rows;
    a.config.web.mcp.max_rows = 1;
    try {
      const r = await call(reg, "service_spend", { service: "ci-runner" });
      assert.notEqual(r.isError, true, r.content?.[0]?.text ?? "");
      const s = r.structuredContent ?? {};
      const items = s.items as { children: unknown[] }[];
      const emitted = items.reduce((n, i) => n + 1 + i.children.length, 0);
      assert.ok(emitted <= 1, `at most 1 line item row, children counted (got ${emitted})`);
      assert.equal(s.truncated, true, "cut, so truncated");
      // The CI runner's repos have SKU children: the cap was really hit by them, not only by the roots.
      const c = await dash(null, 1);
      const k = contributorsV2(c, "ci-runner");
      assert.ok(k && k.items.some((i) => i.children.length > 0), "the fixture has children");
    } finally {
      a.config.web.mcp.max_rows = before;
    }
  });

  test("service_spend with from counts arrears uncovered charges as span does (the dashboard model's totals)", async () => {
    // A card charge to the CI runner (GitHub, charged in arrears) on the shown month's first day, more than last month's
    // usage: the part beyond it is counted spend (spend/uncovered.ts), on the dashboard and in span mode.
    await upsertFacts(a.owner, "cards", "card", [{ service: "ci-runner", date: m0, kind: "usage", basis: "charge", path: [{ kind: "card", id: "card-dev", name: "Dev card" }], list: 5000, discount: 0, net: 5000, currency: "USD", quantity: null, unit: null }], 2, isoDay(a.base.now()));
    const c = await dash(null, 3);
    const m = serviceV2(c, "ci-runner");
    assert.ok(m);
    const span = await ok(reg, "service_spend", { service: "ci-runner", span: 3 });
    assert.equal(monthsOf(span).at(-1)?.total, money(m.period.now), "span: the shown month is the model's");
    const ciOnly = (await a.owner.query<{ t: number }>("select coalesce(sum(net_amount), 0)::float8 as t from spend_fact where service_id = 'ci-runner' and connector = 'ci' and day >= $1", [m0])).rows[0].t;
    assert.ok(m.period.now > Number(ciOnly) + 1, "the uncovered charge is counted in the model");
    const from = await ok(reg, "service_spend", { service: "ci-runner", from: ym(addMonths(m0, -2)) });
    assert.deepEqual(monthsOf(from), monthsOf(span), "from 2 months back = span 3, month by month");
  });
});
