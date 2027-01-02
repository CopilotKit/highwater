import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ClaudeCodeSection } from "../src/dashboard/v2/claude-code.ts";
import type { LineItem, PersonalGroup, Projection, ServiceLineV2, UnseenLine } from "../src/dashboard/v2/model.ts";
import type { ExcludedSpend } from "../src/db.ts";
import type { SourceFreshness } from "../src/freshness.ts";
import {
  ADMIN_META,
  ADMIN_NOTICE,
  ALLOW,
  alertSpend,
  alertUnseen,
  budgetLine,
  cap,
  capNested,
  cardTxn,
  changeOf,
  claudeCode,
  envelope,
  excludedSpend,
  forecastService,
  forecastTotal,
  freshness,
  money,
  personalGroup,
  pick,
  seatLine,
  serviceItem,
  serviceMonth,
  serviceTotals,
  summaryLine,
  summaryTotal,
  toolResult,
} from "../src/mcp/redact.ts";
import type { AlertRow } from "../src/spend/alerts.ts";

/** A field no allowlist names: it must never come out. */
const SECRET = { secretX: "SENTINEL-redact-secretX" };
const TZ = "America/Los_Angeles";
const config = {
  services: [{ id: "aws", category: "cloud" }],
  categories: [{ id: "cloud", name: "Cloud" }],
};

/** No sentinel or admin-only value anywhere in the output. */
function clean(out: unknown, ...banned: string[]) {
  const s = JSON.stringify(out);
  for (const b of ["SENTINEL-redact-secretX", ...banned]) assert.ok(!s.includes(b), `output holds ${b}: ${s}`);
}

const line: ServiceLineV2 = Object.assign(
  {
    id: "aws",
    name: "AWS",
    costType: "metered",
    counts: "usage",
    total: 1234.567,
    before: 1000,
    gap: null,
    budget: { monthly: 2000, used: 0.61728 },
    status: { level: 1 as const, text: "spike open since Dec 3" },
    months: [{ month: "2026-11", total: 1000, gap: null }],
  },
  SECRET,
);

const alert: AlertRow = Object.assign(
  {
    id: 42,
    alertKey: "SENTINEL-alert-key",
    check: "spike",
    scopeKey: "SENTINEL-scope-key",
    scopeLabel: "AWS",
    level: 2 as const,
    peakLevel: 3 as const,
    sentLevel: 2 as const,
    state: "open" as const,
    openedOn: "2026-12-01",
    lastFlaggedOn: "2026-12-22",
    closedOn: null,
    closeReason: "SENTINEL-close-reason",
    actionOn: null,
    actionBy: "SENTINEL-action-by",
    evidence: { text: "AWS spent 3x its usual", card: "SENTINEL-evidence-card", cardholder: "Avery Example" },
    owner: "SENTINEL-owner",
    notionPageId: "SENTINEL-notion",
    lastSentDay: null,
  },
  SECRET,
);

const unseen = (card: string | null): UnseenLine =>
  Object.assign(
    {
      level: 2 as const,
      vendor: "Vendor",
      card,
      title: "Paying an account we can't see",
      text: "Charges to Vendor",
      openedOn: "2026-12-02",
      row: { state: "open" as const, openedOn: "2026-12-02", actionBy: "SENTINEL-unseen-by", actionOn: null, closedOn: null, closeReason: "SENTINEL-unseen-reason" },
    },
    SECRET,
  );

const source: SourceFreshness = Object.assign(
  {
    id: "aws",
    type: "aws",
    ok: true,
    okAt: new Date("2026-12-23T19:05:00Z"),
    hoursAgo: 1.5,
    maxLagHours: 26,
    newestDay: "2026-12-22",
    lastAttemptAt: null,
    lastError: "SENTINEL-last-error",
    gaps: "SENTINEL-gaps",
    problem: "SENTINEL-problem",
  },
  SECRET,
);

const section: ClaudeCodeSection = {
  reported: 10.005,
  billed: 12,
  unattributed: 1.995,
  over: null,
  models: [Object.assign({ model: "opus", cost: 10.005, tokens: { input: 5 }, tokenTotal: 5 }, SECRET)],
  people: [{ email: "avery@example.com", cost: 10.005, tokenTotal: 5, models: [{ model: "opus", cost: 10.005, tokens: { input: 5 }, tokenTotal: 5 }] }],
};

const item: LineItem = {
  row: Object.assign(
    { name: "acct-1", detail: "SENTINEL-detail", child: false, owner: "SENTINEL-item-owner", mtd: 50, budget: null, status: { mark: null, text: "" }, trend: [1, 2], prevSame: 40, months: [30], lastSeen: "2026-12-22" },
    SECRET,
  ),
  children: [{ name: "s3", detail: "", child: true, owner: null, mtd: 20, budget: null, status: { mark: null, text: "" }, trend: null, prevSame: 10, months: [5.5], lastSeen: null }],
};

describe("redact: building blocks", () => {
  it("money rounds to cents as a decimal string", () => {
    assert.equal(money(1234.567), "1234.57");
    assert.equal(money(0), "0.00");
    assert.equal(money(-0.001), "0.00");
    assert.equal(money(null), null);
  });

  it("money rounds a refund like a charge, as the dashboard export does; NaN and Infinity throw", () => {
    assert.equal(money(1.125), "1.13");
    assert.equal(money(-1.125), "-1.13");
    assert.equal(money(-198.875), "-198.88");
    // The dashboard's rule rounds the stored double: 1.005 is just under a half-cent, so "1.00" there too.
    assert.equal(money(1.005), (1.005).toFixed(2));
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) assert.throws(() => money(bad), /not an amount/);
    assert.throws(() => pick({ x: Number.NaN }, ["x"], { money: ["x"] }), /not an amount/);
  });

  it("changeOf follows the dashboard: no change when nothing positive came before", () => {
    assert.equal(changeOf(50, -100, null), null, "a net-credit earlier month has no change, not -150%");
    assert.equal(changeOf(-10, -100, null), null);
    assert.equal(changeOf(50, 0, null), null);
    assert.equal(changeOf(0, 0, null), null);
    assert.equal(changeOf(-1.125, 2, null), -1.5625);
    assert.equal(changeOf(125, 100, null), 0.25);
    assert.equal(changeOf(125, 100, "2026-11-15"), null);
  });

  it("pick copies only the named paths, nested by dots, null parents kept null", () => {
    const out = pick({ a: 1, b: { c: 2, d: 3 }, e: null, f: "x", ...SECRET }, ["a", "b.c", "e.g"]);
    assert.deepEqual(out, { a: 1, b: { c: 2 }, e: null });
  });

  it("pick refuses an object leaf (every nested field must be named)", () => {
    assert.throws(() => pick({ b: { c: 1 } }, ["b"]), /allowlist its fields/);
  });

  it("envelope always says accrued; cap cuts at max_rows and says so", () => {
    assert.deepEqual(envelope({ as_of: "Dec 23, 11:05 AM PST", fresh: true, truncated: false }), { as_of: "Dec 23, 11:05 AM PST", fresh: true, truncated: false, basis: "accrued" });
    assert.deepEqual(cap([1, 2, 3, 4, 5], 3), { rows: [1, 2, 3], truncated: true });
    assert.deepEqual(cap([1, 2], 3), { rows: [1, 2], truncated: false });
  });

  it("capNested counts each child as a row: parents in order, a parent's children up to what is left", () => {
    const tree = [
      { id: "a", kids: [1, 2] },
      { id: "b", kids: [3] },
    ];
    const run = (n: number) => capNested(tree, n, (r) => r.kids, (r, kids) => ({ ...r, kids }));
    assert.deepEqual(run(5), { rows: tree, count: 5, truncated: false });
    assert.deepEqual(run(4), { rows: [tree[0], { id: "b", kids: [] }], count: 4, truncated: true });
    assert.deepEqual(run(2), { rows: [{ id: "a", kids: [1] }], count: 2, truncated: true });
    assert.deepEqual(run(0), { rows: [], count: 0, truncated: true });
    assert.deepEqual(capNested([], 0, () => [], (r) => r), { rows: [], count: 0, truncated: false });
  });
});

describe("redact: non-admin allowlists drop every other field", () => {
  it("spend_summary line and total", () => {
    const out = summaryLine(line, config);
    assert.deepEqual(out, {
      id: "aws",
      name: "AWS",
      total: "1234.57",
      before: "1000.00",
      gap: null,
      budget: { monthly: "2000.00", used: 0.6173 },
      status: { level: 1, text: "spike open since Dec 3" },
      change: 0.2346,
      category: "Cloud",
    });
    clean(out, "metered", "usage");
    assert.deepEqual(summaryLine({ ...line, gap: "2026-11-15" }, config).change, null, "gap makes the change n/a");
    assert.deepEqual(summaryTotal({ now: 200, before: 100, gap: null }), { total: "200.00", before: "100.00", gap: null, change: 1 });
  });

  it("list_alerts spend and unseen", () => {
    const out = alertSpend(alert);
    assert.deepEqual(out, {
      id: 42,
      check: "spike",
      level: 2,
      peakLevel: 3,
      state: "open",
      openedOn: "2026-12-01",
      lastFlaggedOn: "2026-12-22",
      scopeLabel: "AWS",
      evidence: { text: "AWS spent 3x its usual" },
    });
    clean(out, "SENTINEL-alert-key", "SENTINEL-scope-key", "SENTINEL-action-by", "SENTINEL-close-reason", "SENTINEL-evidence-card", "Avery Example", "SENTINEL-owner", "SENTINEL-notion");
    const u = alertUnseen(unseen(null), "read");
    assert.deepEqual(u, {
      vendor: "Vendor",
      title: "Paying an account we can't see",
      text: "Charges to Vendor",
      level: 2,
      openedOn: "2026-12-02",
      row: { state: "open", openedOn: "2026-12-02", actionOn: null, closedOn: null },
    });
    clean(u, "SENTINEL-unseen-by", "SENTINEL-unseen-reason");
    assert.ok(!("card" in u), "no card key at all in the non-admin form");
  });

  it("list_alerts unseen: a card in the input never reaches the non-admin form", () => {
    clean(alertUnseen(unseen("SENTINEL-card-0000"), "read"), "SENTINEL-card-0000");
  });

  it("data_freshness never carries lastError or gaps; times in US Pacific", () => {
    const out = freshness(source, TZ);
    assert.deepEqual(out, { id: "aws", type: "aws", ok: true, okAt: "Dec 23, 11:05 AM PST", hoursAgo: 1.5, newestDay: "2026-12-22", lastAttemptAt: null });
    clean(out, "SENTINEL-last-error", "SENTINEL-gaps");
  });

  it("service_spend totals, months and items", () => {
    assert.deepEqual(serviceTotals(Object.assign({ mtd: 50, lastMonth: 40, monthBefore: 30.333 }, SECRET)), { mtd: "50.00", lastMonth: "40.00", monthBefore: "30.33" });
    assert.deepEqual(serviceMonth(Object.assign({ month: "2026-12", total: 9.999, provisional: true }, SECRET)), { month: "2026-12", total: "10.00", provisional: true });
    const out = serviceItem(item);
    assert.deepEqual(out, { name: "acct-1", child: false, mtd: "50.00", months: ["30.00"], children: [{ name: "s3", child: true, mtd: "20.00", months: ["5.50"] }] });
    clean(out, "SENTINEL-detail", "SENTINEL-item-owner");
  });

  it("subscription_spend: seat lines, Claude Code without people", () => {
    assert.deepEqual(seatLine(Object.assign({ id: "github", name: "GitHub", seats: { mtd: 84, count: 4 } }, SECRET)), { id: "github", name: "GitHub", total: "84.00", line_items: 4 });
    const out = claudeCode(section, "read");
    assert.deepEqual(out, { reported: "10.01", billed: "12.00", unattributed: "2.00", over: null, models: [{ model: "opus", cost: "10.01", tokenTotal: 5 }] });
    clean(out, "avery@example.com");
  });

  it("card_transactions: day, service, amount, counted only", () => {
    const row = Object.assign({ day: "2026-12-01", service: "aws", amount: 12.3, disposition: "counted", merchant: "SENTINEL-merchant", reason: "SENTINEL-reason", card: "SENTINEL-card", card_last4: "0000", cardholder: "Avery Example" }, SECRET);
    const out = cardTxn(row, "read");
    assert.deepEqual(out, { day: "2026-12-01", service: "aws", amount: "12.30", disposition: "counted" });
    clean(out, "SENTINEL-merchant", "SENTINEL-reason", "SENTINEL-card", "0000", "Avery Example");
  });

  it("forecast total and per service", () => {
    assert.deepEqual(forecastTotal({ now: 3000, before: 2500, gap: null }), { total: "3000.00", last_month: "2500.00", gap: null });
    assert.equal(forecastTotal(null), null);
    const p: Projection = Object.assign({ id: "aws", name: "AWS", how: "run rate" as const, mtd: 1000, value: 2999.999 }, SECRET);
    assert.deepEqual(forecastService(p), { id: "aws", name: "AWS", how: "run rate", mtd: "1000.00", value: "3000.00" });
  });

  it("budget_status with derived will_go_over", () => {
    const out = budgetLine(line, 2500);
    assert.deepEqual(out, { id: "aws", name: "AWS", total: "1234.57", budget: { monthly: "2000.00", used: 0.6173 }, status: { level: 1, text: "spike open since Dec 3" }, projected: "2500.00", will_go_over: true });
    clean(out);
    assert.equal(budgetLine(line, null).will_go_over, null);
    assert.equal(budgetLine(line, 1500).will_go_over, false);
  });
});

describe("redact: admin allowlists differ from non-admin", () => {
  it("every tool with an admin form has a separate admin list", () => {
    for (const t of ["list_alerts", "subscription_spend", "card_transactions"] as const) assert.notDeepEqual(ALLOW[t].admin, ALLOW[t].read, t);
    for (const t of ["personal_charges", "excluded_spend"] as const) assert.equal(ALLOW[t].read, null, `${t} is admin only`);
  });

  it("list_alerts admin adds the card; card_transactions admin adds card, holder, merchant", () => {
    const u = alertUnseen(unseen("••0000 (Ops tools)"), "admin");
    assert.equal(u.card, "••0000 (Ops tools)");
    clean(u, "SENTINEL-unseen-by", "SENTINEL-unseen-reason");
    const row = { day: "2026-12-01", service: null, amount: 5, disposition: "excluded", merchant: "Shop", reason: "personal", card: "Ops", card_last4: "0000", cardholder: "Avery Example", ...SECRET };
    assert.deepEqual(cardTxn(row, "admin"), { day: "2026-12-01", service: null, amount: "5.00", disposition: "excluded", merchant: "Shop", reason: "personal", card: "Ops", card_last4: "0000", cardholder: "Avery Example" });
  });

  it("subscription_spend admin adds people", () => {
    const out = claudeCode(section, "admin");
    assert.deepEqual(out.people, [{ email: "avery@example.com", cost: "10.01", tokenTotal: 5, models: [{ model: "opus", cost: "10.01", tokenTotal: 5 }] }]);
    clean(out);
  });

  it("personal_charges and excluded_spend", () => {
    const g: PersonalGroup = Object.assign(
      {
        holder: "Avery Example",
        known: true,
        total: 19.99,
        count: 1,
        refunds: 0,
        charges: [Object.assign({ id: "tx1", day: "2026-12-01", merchant: "Drugstore", amount: 19.99, card: "Ops", cardLast4: "0000", cardholder: "Avery Example", detail: "drugstore (MCC 5912)", reviewed: false }, SECRET)],
      },
      SECRET,
    );
    assert.deepEqual(personalGroup(g), {
      holder: "Avery Example",
      known: true,
      total: "19.99",
      count: 1,
      refunds: "0.00",
      charges: [{ id: "tx1", day: "2026-12-01", merchant: "Drugstore", amount: "19.99", card: "Ops", cardLast4: "0000", cardholder: "Avery Example", detail: "drugstore (MCC 5912)" }],
    });
    const e: ExcludedSpend = Object.assign({ total: 10, reasons: [Object.assign({ reason: "sandbox", total: 10, items: [Object.assign({ name: "acct", total: 10 }, SECRET)] }, SECRET)] }, SECRET);
    const out = excludedSpend(e);
    assert.deepEqual(out, { total: "10.00", reasons: [{ reason: "sandbox", total: "10.00", items: [{ name: "acct", total: "10.00" }] }] });
    clean(out);
  });

  it("an admin result starts with the fixed notice and carries the sensitivity mark", () => {
    const r = toolResult({ basis: "accrued", rows: [] }, true);
    assert.ok(r.content[0].text.startsWith(ADMIN_NOTICE));
    assert.equal(ADMIN_NOTICE, "Admin-only data. Do not post to Slack channels, Notion, the digest, the public site, logs or any non-admin export.");
    assert.deepEqual(r._meta, ADMIN_META);
    assert.deepEqual(ADMIN_META, { highwater: { sensitivity: "admin" } });
    const plain = toolResult({ basis: "accrued", rows: [] }, false);
    assert.equal(plain.content[0].text, JSON.stringify({ basis: "accrued", rows: [] }));
    assert.ok(!("_meta" in plain));
  });
});
