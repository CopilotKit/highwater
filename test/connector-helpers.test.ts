import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bearer, fieldCursor, lastIdCursor, nextOffset, nextPageCursor, oauthToken, vendorClient, VENDOR_TRIES } from "../src/connectors/client.ts";
import { ConnectorError } from "../src/errors.ts";
import { datedRows, derived, distinct, fact, FactMerger, FactRows, isDay, nonZeroNet, nonZeroNetOrList, pathKey } from "../src/connectors/facts.ts";
import { focusDay, focusFacts, type FocusRow } from "../src/connectors/focus.ts";
import { clipToSpan, readSpans, sideKind } from "../src/connectors/read-loop.ts";
import { connectorFor, monitoredConnectors } from "../src/connectors/registry.ts";
import { entityRecords } from "../src/connectors/raw.ts";
import type { CollectContext } from "../src/connectors/types.ts";
import { ownerFields, watch } from "../src/connectors/watch.ts";
import { ApiError } from "../src/http.ts";
import type { FetchLike } from "../src/types.ts";
import { addMonths, monthEnd, monthSpans, monthStart, monthStarts, tieredSpans } from "../src/time.ts";
import { noSleep } from "./helpers.ts";

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };

function recorder(respond: (c: Call, n: number) => { status: number; body: unknown }): { fetchImpl: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const c = { url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body };
    calls.push(c);
    const r = respond(c, calls.length);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, headers: new Headers(), json: async () => r.body };
  };
  return { fetchImpl, calls };
}

describe("vendorClient", () => {
  it("joins the base, sends the auth headers (call headers win) and parses JSON", async () => {
    const r = recorder(() => ({ status: 200, body: { ok: 1 } }));
    const c = vendorClient({ source: "acme", base: "https://api.acme.invalid/v1", headers: { ...bearer("tok"), Accept: "a" }, fetchImpl: r.fetchImpl });
    assert.deepEqual(await c.get("/things?x=1", { headers: { Accept: "b" } }), { ok: 1 });
    await c.post("https://auth.acme.invalid/token", "{}");
    assert.equal(r.calls[0].url, "https://api.acme.invalid/v1/things?x=1");
    assert.deepEqual(r.calls[0].headers, { Authorization: "Bearer tok", Accept: "b" });
    assert.equal(r.calls[1].url, "https://auth.acme.invalid/token");
    assert.equal(r.calls[1].method, "POST");
    assert.equal(r.calls[1].body, "{}");
  });

  it("tries every request VENDOR_TRIES (3) times on 5xx, then throws an ApiError with the path only", async () => {
    const logs: Record<string, unknown>[] = [];
    const r = recorder(() => ({ status: 503, body: {} }));
    const c = vendorClient({ source: "acme", base: "https://api.acme.invalid", headers: bearer("SECRET"), fetchImpl: r.fetchImpl, log: (m) => logs.push(m), sleep: noSleep });
    const err = await c.get("/x").catch((e: unknown) => e);
    assert.ok(err instanceof ApiError);
    assert.equal(err.message, "acme /x failed (HTTP 503)");
    assert.equal(VENDOR_TRIES, 3);
    assert.equal(r.calls.length, 3);
    assert.deepEqual(logs.map((l) => l.event), ["http_retry", "http_retry"]);
    assert.ok(!JSON.stringify(logs).includes("SECRET"));
  });

  it("pages until the cursor is null, and throws past the page cap so a partial read is never stored", async () => {
    const r = recorder(() => ({ status: 200, body: {} }));
    const c = vendorClient({ source: "acme", base: "https://api.acme.invalid", fetchImpl: r.fetchImpl, maxPages: 2 });
    assert.deepEqual(await c.pages<number, number>("/n", async (cur) => ({ items: [cur ?? 0], next: cur == null ? 1 : null })), [0, 1]);
    await assert.rejects(c.pages<number, number>("/n", async (cur) => ({ items: [1], next: (cur ?? 0) + 1 })), /more than 2 pages/);
  });
});

describe("oauthToken", () => {
  it("POSTs the form to the token endpoint, returns the access token and logs the grant (never a secret)", async () => {
    const r = recorder(() => ({ status: 200, body: { access_token: "at-1", expires_in: 3600 } }));
    const logs: Record<string, unknown>[] = [];
    const tok = await oauthToken({ source: "acme", url: "https://login.acme.invalid/tenant-1/oauth2/token", path: "/oauth2/token", form: { grant_type: "client_credentials", client_id: "id", client_secret: "s3cret" }, fetchImpl: r.fetchImpl, log: (m) => logs.push(m) });
    assert.equal(tok, "at-1");
    assert.deepEqual(r.calls.map((c) => [c.method, c.url, c.headers["Content-Type"], c.body]), [["POST", "https://login.acme.invalid/tenant-1/oauth2/token", "application/x-www-form-urlencoded", "grant_type=client_credentials&client_id=id&client_secret=s3cret"]]);
    assert.deepEqual(logs.map((l) => [l.event, l.source, l.grant]), [["oauth_token_read", "acme", "client_credentials"]]);
    assert.ok(!JSON.stringify(logs).includes("s3cret"));
  });

  it("a body with no access token is a ConnectorError naming the source; an HTTP failure names the path, not the URL", async () => {
    const none = recorder(() => ({ status: 200, body: { error: "invalid_grant" } }));
    await assert.rejects(oauthToken({ source: "acme", url: "https://login.acme.invalid/token", form: { grant_type: "refresh_token" }, fetchImpl: none.fetchImpl }), (e: unknown) => e instanceof ConnectorError && e.message === "acme: no access token returned");
    const down = recorder(() => ({ status: 401, body: {} }));
    await assert.rejects(oauthToken({ source: "acme", url: "https://login.acme.invalid/tenant-1/oauth2/token", path: "/oauth2/token", form: { grant_type: "client_credentials" }, fetchImpl: down.fetchImpl }), (e: unknown) => e instanceof ApiError && e.message.includes("/oauth2/token") && !e.message.includes("tenant-1"));
  });
});

describe("cursor adapters", () => {
  it("read each vendor dialect's next page, null on the last", () => {
    assert.equal(lastIdCursor({ has_more: true, last_id: "b" }), "b");
    assert.equal(lastIdCursor({ has_more: true, last_id: null }), null);
    assert.equal(lastIdCursor({ has_more: true, last_id: null }, "fallback"), "fallback");
    assert.equal(lastIdCursor({ has_more: false, last_id: "b" }), null);
    assert.equal(nextPageCursor({ has_more: true, next_page: "p2" }), "p2");
    assert.equal(nextPageCursor({ has_more: true, next_page: "" }), null);
    assert.equal(nextPageCursor({ has_more: false, next_page: "p2" }), null);
    assert.equal(fieldCursor({ next_cursor: "c" }, "next_cursor"), "c");
    assert.equal(fieldCursor({ next_cursor: "" }, "next_cursor"), null);
    assert.equal(fieldCursor({ next_cursor: 5 }, "next_cursor"), null);
    assert.equal(fieldCursor(null, "next_cursor"), null);
    assert.equal(nextOffset(null, 100, 100), 100);
    assert.equal(nextOffset(100, 100, 100), 200);
    assert.equal(nextOffset(200, 7, 100), null);
  });
});

describe("facts helpers", () => {
  it("isDay and datedRows accept YYYY-MM-DD only and count the rest", () => {
    assert.ok(isDay("2026-12-01"));
    for (const bad of ["2026-12-1", "2026-12-01T00:00:00Z", "", null, undefined]) assert.ok(!isDay(bad));
    const d = datedRows([{ d: "2026-12-01" }, { d: "nope" }, { d: undefined }], (r) => r.d);
    assert.deepEqual(d, { dated: [{ d: "2026-12-01" }], unreadable: 2 });
  });

  it("fact() fills usage, USD, list = net and no discount; the spec wins", () => {
    const path = [{ kind: "sku" as const, id: "s", name: "s" }];
    assert.deepEqual(fact({ service: "svc", date: "2026-12-01", path, net: 2 }), { service: "svc", date: "2026-12-01", kind: "usage", basis: "usage", path, list: 2, discount: 0, net: 2, currency: "USD", quantity: null, unit: null });
    const f = fact({ service: "svc", date: "2026-12-01", path, net: 1, list: 3, discount: 2, kind: "credit", basis: "charge", currency: "EUR", quantity: 4, unit: "Minutes" });
    assert.deepEqual([f.kind, f.basis, f.list, f.discount, f.net, f.currency, f.quantity, f.unit], ["credit", "charge", 3, 2, 1, "EUR", 4, "Minutes"]);
  });

  it("FactMerger keeps the first fact per key and sums list, discount, net and quantity", () => {
    const path = [{ kind: "repo" as const, id: "r", name: "r" }];
    const m = new FactMerger();
    m.add(pathKey("2026-12-01", path), fact({ service: "s", date: "2026-12-01", path, net: 1, list: 2, discount: 1, quantity: null, unit: "Minutes" }));
    m.add(pathKey("2026-12-01", path), fact({ service: "s", date: "2026-12-01", path, net: 3, list: 4, discount: 1, quantity: 5, unit: "other" }));
    m.add(pathKey("2026-12-01", path), fact({ service: "s", date: "2026-12-01", path, net: 1, quantity: null }));
    m.add(pathKey("2026-12-02", path), fact({ service: "s", date: "2026-12-02", path, net: 9 }));
    const [a, b] = m.facts();
    assert.equal(m.size, 2);
    assert.deepEqual([a.list, a.discount, a.net, a.quantity, a.unit], [7, 2, 5, 5, "Minutes"]);
    assert.equal(b.net, 9);
    assert.equal(pathKey("2026-12-01", path), "2026-12-01|r");
  });

  it("FactRows counts rows with no day, skips rows outside the window, counts unreadable amounts, merges by key and keeps per-row facts", () => {
    const path = [{ kind: "sku" as const, id: "s", name: "s" }];
    const rows = [{ d: "2026-12-01", v: 1 }, { d: "2026-12-01", v: "2" }, { d: "bad", v: 5 }, { d: "2026-11-30", v: 7 }, { d: "2026-12-02", v: "x" }, { d: "2026-12-02", v: 0 }];
    const b = new FactRows({ from: "2026-12-01", to: "2026-12-02" });
    const seen: string[] = [];
    b.each(rows, (r) => r.d, (r, day) => {
      seen.push(day);
      const net = b.money.read(r.v);
      if (net == null) return;
      b.add(pathKey(day, path), fact({ service: "s", date: day, path, net }));
    });
    b.push(fact({ service: "s", date: "2026-12-02", path, net: 4 }));
    b.unreadable(2);
    assert.deepEqual(seen, ["2026-12-01", "2026-12-01", "2026-12-02", "2026-12-02"]);
    const all = b.result();
    assert.deepEqual(all.facts.map((f) => [f.date, f.net]), [["2026-12-01", 3], ["2026-12-02", 0], ["2026-12-02", 4]]);
    // One row with no day, one unreadable amount, two counted by the connector.
    assert.equal(all.unreadable, 4);
    assert.deepEqual(b.result(nonZeroNet).facts.map((f) => f.net), [3, 4]);
    // No window: every dated row.
    const open = new FactRows(null);
    open.each(rows, (r) => r.d, (r, day) => open.push(fact({ service: "s", date: day, path, net: 1 })));
    assert.equal(open.result().facts.length, 5);
  });

  it("nonZeroNet and nonZeroNetOrList keep facts worth storing", () => {
    const path = [{ kind: "sku" as const, id: "s", name: "s" }];
    const credit = fact({ service: "s", date: "2026-12-01", path, net: 0, list: 2, discount: 2 });
    const zero = fact({ service: "s", date: "2026-12-01", path, net: 1e-12 });
    assert.deepEqual([nonZeroNet(credit), nonZeroNetOrList(credit), nonZeroNet(zero), nonZeroNetOrList(zero)], [false, true, false, false]);
  });

  it("derived() builds the output and logs one line: window, facts, the connector's counts, the net in cents, unreadable", () => {
    const logs: Record<string, unknown>[] = [];
    const facts = [fact({ service: "s", date: "2026-12-01", path: [{ kind: "project", id: "p1", name: "p1" }, { kind: "sku", id: "a", name: "a" }], net: 1.005 }), fact({ service: "s", date: "2026-12-02", path: [{ kind: "project", id: "p1", name: "p1" }, { kind: "sku", id: "b", name: "b" }], net: 2.333 })];
    const out = derived({ id: "x", options: {}, window: { from: "2026-12-01", to: "2026-12-31", backfill: false }, now: new Date(), log: (m) => logs.push(m) }, "acme_derived", { facts, unreadable: 3 }, { projects: distinct(facts, 0), products: distinct(facts, 1) });
    assert.equal(out.facts, facts);
    assert.equal(out.unreadable, 3);
    assert.deepEqual([out.held, out.paymentEvents, out.cards, out.unparsed], [[], [], [], 0]);
    assert.deepEqual(logs, [{ event: "acme_derived", from: "2026-12-01", to: "2026-12-31", facts: 2, projects: 1, products: 2, net: 3.34, unreadable: 3 }]);
  });
});

describe("readSpans", () => {
  it("reads every span, stores dated rows after the metadata, counts the rest and logs each span and the read", async () => {
    const logs: Record<string, unknown>[] = [];
    const ctx: CollectContext<unknown> = { id: "x", options: {}, secrets: {}, window: { from: "2026-12-01", to: "2026-12-04", backfill: false }, now: new Date(), fetchImpl: async () => { throw new Error("no fetch"); }, log: (m) => logs.push(m) };
    const out = await readSpans<{ day: string }>(ctx, {
      source: "acme",
      kind: "acme.cost",
      spans: [{ from: "2026-12-01", to: "2026-12-02" }, { from: "2026-12-03", to: "2026-12-04" }],
      read: async (span) => ({ rows: span.from === "2026-12-01" ? [{ day: "2026-12-01" }, { day: "bad" }] : [{ day: "2026-12-04" }], log: { refreshed: span.to } }),
      dayOf: (r) => r.day,
      records: (rows) => entityRecords("acme.cost", rows, (r) => r.day, (r) => r.day),
      meta: entityRecords("acme.key", [{ id: "k" }], (k) => k.id),
    });
    assert.deepEqual(out.records.map((r) => `${r.kind}:${r.key}`), ["acme.key:k", "acme.cost:2026-12-01", "acme.cost:2026-12-04"]);
    assert.deepEqual(out.complete, ["acme.cost"]);
    assert.equal(out.unreadable, 1);
    const spans = logs.filter((l) => l.event === "acme_cost_read");
    assert.deepEqual(spans.map((l) => [l.from, l.rows, l.unreadable, l.refreshed]), [["2026-12-01", 2, 1, "2026-12-02"], ["2026-12-03", 1, 0, "2026-12-04"]]);
    const read = logs.find((l) => l.event === "acme_read")!;
    assert.deepEqual([read.spans, read.rows, read.records, read.unreadable], [2, 2, 3, 1]);
    assert.equal(typeof read.ms, "number");
  });
});

describe("readSpans options", () => {
  it("clip drops rows outside their span (undated rows stay, counted); kinds, side kinds, covered and log extras reach the output", async () => {
    const logs: Record<string, unknown>[] = [];
    const ctx: CollectContext<unknown> = { id: "x", options: {}, secrets: {}, window: { from: "2026-12-02", to: "2026-12-03", backfill: false }, now: new Date(), fetchImpl: async () => { throw new Error("no fetch"); }, log: (m) => logs.push(m) };
    const out = await readSpans<{ day: string; k: "a" | "b" }, { from: string; to: string; tag: string }>(ctx, {
      source: "acme",
      spanEvent: "acme_page_read",
      kind: "acme.a",
      kinds: ["acme.b"],
      spans: [{ from: "2026-12-02", to: "2026-12-03", tag: "t1" }],
      read: async (span) => ({ rows: [{ day: "2026-12-01", k: "a" }, { day: "2026-12-02", k: "a" }, { day: "2026-12-03", k: "b" }, { day: "", k: "a" }], log: { tag: span.tag } }),
      dayOf: (r) => r.day,
      clip: true,
      records: (rows) => rows.map((r) => ({ kind: `acme.${r.k}`, key: r.day, day: r.day, payload: r })),
      side: [sideKind("acme.invoice", [{ d: "2026-12-02" }, { d: "nope" }], (i) => i.d, (dated) => entityRecords("acme.invoice", dated, (i) => i.d, (i) => i.d))],
      covered: { from: "2026-12-01", to: "2026-12-03" },
      log: (rows) => ({ a_rows: rows.filter((r) => r.k === "a").length }),
    });
    assert.deepEqual(out.records.map((r) => `${r.kind}:${r.key}`), ["acme.a:2026-12-02", "acme.b:2026-12-03", "acme.invoice:2026-12-02"]);
    assert.deepEqual(out.complete, ["acme.a", "acme.b", "acme.invoice"]);
    assert.deepEqual(out.covered, { from: "2026-12-01", to: "2026-12-03" });
    assert.equal(out.unreadable, 2); // the undated row, the undated invoice
    assert.deepEqual(logs.filter((l) => l.event === "acme_page_read").map((l) => [l.rows, l.unreadable, l.tag]), [[3, 1, "t1"]]);
    const read = logs.find((l) => l.event === "acme_read")!;
    assert.deepEqual([read.rows, read.a_rows, read.records, read.unreadable, read.side], [2, 1, 3, 2, { "acme.invoice": { rows: 2, unreadable: 1 } }]);
    assert.deepEqual(clipToSpan([{ d: "2026-12-01" }, { d: "x" }, { d: "2026-12-05" }], { from: "2026-12-01", to: "2026-12-04" }, (r) => r.d), [{ d: "2026-12-01" }, { d: "x" }]);
  });
});

describe("watch factory", () => {
  it("fills the defaults in Watch field order, and maps a resolved owner", () => {
    const w = watch({ id: "p#key#1", platform: "openrouter", kind: "key", name: "k", ref: "1", source: "api", consoleUrl: "https://example.invalid" });
    assert.deepEqual(Object.keys(w), ["id", "platform", "kind", "name", "ref", "owner", "ownerPersonId", "ownerSlackId", "project", "team", "limitUsd", "remainingUsd", "spend24hUsd", "spend7dUsd", "resetAt", "resetLabel", "enforced", "disabled", "createdAt", "source", "consoleUrl", "notes"]);
    assert.deepEqual([w.owner, w.limitUsd, w.enforced, w.disabled, w.createdAt, w.notes], [null, null, true, false, null, []]);
    const o = ownerFields({ owner: "Robin", team: "learning", person: { id: "robin", name: "Robin", slackId: "U0ROBIN", emails: [], team: "learning" }, slackId: "U0ROBIN" });
    assert.deepEqual(o, { owner: "Robin", ownerPersonId: "robin", ownerSlackId: "U0ROBIN", team: "learning" });
  });
});

describe("one connector interface", () => {
  it("the runway monitors are Connector members, in run order (none a stub)", () => {
    assert.deepEqual(monitoredConnectors().map((c) => `${c.describe.type}${c.monitor?.stub ? ":stub" : ""}`), ["openrouter", "openai", "anthropic", "xai", "elevenlabs"]);
    assert.ok(connectorFor("openai")?.fetch && connectorFor("openai")?.derive && connectorFor("openai")?.monitor);
  });
});

describe("time: month helpers", () => {
  it("monthStart, addMonths and monthEnd across years and leap Februaries", () => {
    assert.equal(monthStart("2026-12-31"), "2026-12-01");
    assert.deepEqual([addMonths("2026-12-15", 1), addMonths("2026-01-31", -1), addMonths("2026-03-01", -13), addMonths("2026-05-09", 0)], ["2027-01-01", "2025-12-01", "2025-02-01", "2026-05-01"]);
    assert.deepEqual([monthEnd("2028-02-03"), monthEnd("2026-02-28"), monthEnd("2026-12-01")], ["2028-02-29", "2026-02-28", "2026-12-31"]);
  });

  it("monthStarts and monthSpans cover [from, to] month by month", () => {
    assert.deepEqual(monthStarts("2026-11-15", "2027-01-02"), ["2026-11-01", "2026-12-01", "2027-01-01"]);
    assert.deepEqual(monthStarts("2026-12-01", "2026-12-01"), ["2026-12-01"]);
    assert.deepEqual(monthStarts("2027-01-02", "2026-12-31"), []);
    assert.deepEqual(monthSpans("2026-11-15", "2027-01-02"), [
      { from: "2026-11-15", to: "2026-11-30" },
      { from: "2026-12-01", to: "2026-12-31" },
      { from: "2027-01-01", to: "2027-01-02" },
    ]);
    assert.deepEqual(monthSpans("2026-12-03", "2026-12-02"), []);
  });

  it("tieredSpans: calendar months before the daily range (clipped), single days from it", () => {
    assert.deepEqual(tieredSpans("2026-10-20", "2026-12-12", "2026-12-05"), {
      months: [{ from: "2026-10-20", to: "2026-10-31" }, { from: "2026-11-01", to: "2026-11-30" }, { from: "2026-12-01", to: "2026-12-04" }],
      days: ["2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12"],
    });
    // The window starts inside the daily range: days only.
    assert.deepEqual(tieredSpans("2026-12-10", "2026-12-12", "2026-12-05"), { months: [], days: ["2026-12-10", "2026-12-11", "2026-12-12"] });
    // The window ends before the daily range: months only.
    assert.deepEqual(tieredSpans("2026-08-20", "2026-09-10", "2026-12-05"), { months: [{ from: "2026-08-20", to: "2026-08-31" }, { from: "2026-09-01", to: "2026-09-10" }], days: [] });
  });
});

describe("FOCUS rows", () => {
  it("focusFacts: net = BilledCost, list = EffectiveCost when asked, quantity and unit, summed by kind, day and path; bad rows counted", () => {
    type Row = FocusRow & { p: string; cat?: string };
    const rows: Row[] = [
      { ChargePeriodStart: "2026-12-01T08:00:00Z", BilledCost: 1, EffectiveCost: 1.5, ConsumedQuantity: "10", ConsumedUnit: "GB", p: "a" },
      { ChargePeriodStart: "2026-12-01T08:00:00Z", BilledCost: "2", EffectiveCost: 2, ConsumedQuantity: 5, ConsumedUnit: "GB", p: "a" },
      { ChargePeriodStart: "2026-12-01T08:00:00Z", BilledCost: -1, p: "a", cat: "Credit" },
      { ChargePeriodStart: "2026-12-02T08:00:00Z", BilledCost: "n/a", p: "a" },
      { ChargePeriodStart: "2026-12-02T08:00:00Z", BilledCost: 3, ConsumedQuantity: "lots", BillingCurrency: "EUR", p: "b" },
      { ChargePeriodStart: null, BilledCost: 9, p: "a" },
      { ChargePeriodStart: "2026-11-30T08:00:00Z", BilledCost: 9, p: "a" },
    ];
    const path = (r: Row) => [{ kind: "project" as const, id: r.p, name: r.p }];
    const b = new FactRows({ from: "2026-12-01", to: "2026-12-02" });
    focusFacts(b, rows, { service: "s", path, kind: (r) => (r.cat === "Credit" ? "credit" : "usage"), effectiveCost: true });
    const r = b.result();
    assert.deepEqual(r.facts.map((f) => [f.date, f.kind, f.path[0].id, f.net, f.list, f.discount, f.quantity, f.unit, f.currency]), [
      ["2026-12-01", "usage", "a", 3, 3.5, 0.5, 15, "GB", "USD"],
      ["2026-12-01", "credit", "a", -1, -1, 0, null, null, "USD"],
      ["2026-12-02", "usage", "b", 3, 3, 0, null, null, "EUR"],
    ]);
    assert.equal(r.unreadable, 2); // no charge period; a BilledCost that is not a number
    // Without effectiveCost: list = net, no discount.
    const plain = new FactRows(null);
    focusFacts(plain, rows.slice(0, 1), { service: "s", path });
    assert.deepEqual(plain.result().facts.map((f) => [f.net, f.list, f.discount]), [[1, 1, 0]]);
    assert.equal(focusDay(rows[0]), "2026-12-01");
    assert.equal(focusDay(rows[5]), "");
  });
});
