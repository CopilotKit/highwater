/**
 * /mcp on the real surface: real Postgres 18 with the real logins, the real startWeb with MCP wiring (test/mcp-app.ts),
 * the real login gate and fake OIDC issuer, and the official SDK client over Streamable HTTP. Spec section 12 rows:
 * "/mcp exists and needs a token", "Policy re-check", "Grant lifetime and reason order", "Use keeps a grant alive",
 * "Token kind" (/mcp half), "Code exchange binding" (wrong_resource half), "Revocation" and "Admin revoke all" (/mcp
 * halves), "Rate limit" (with its audit rows); plus bad input (spec section 9 audit outcomes, rule 8) and the result
 * envelope and row cap (spec section 8 general rules). One test-only tool, echo_rows, registered only here.
 */
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { z } from "zod";
import type { WebAuthConfig } from "../src/config/index.ts";
import { finishRun, startRun } from "../src/db.ts";
import { cap } from "../src/mcp/redact.ts";
import { type McpTool, ToolError } from "../src/mcp/types.ts";
import { mcpApp, type McpApp, type McpAppOptions } from "./mcp-app.ts";
import { DEFAULT_ADMIN, oauthOnly, rawToken, REGULAR, sdkClient, signInAs } from "./mcp-helpers.ts";
import { findSentinels } from "./mcp-sentinels.ts";

const DB = process.env.TEST_DATABASE_URL;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const Q_SENTINEL = "SENTINEL-arg-q-7f3a";

const open: McpApp[] = [];
after(async () => {
  for (const a of open.splice(0)) await a.close();
});

/** The test-only tool: `n` rows through S12's cap, a month (kept) and a free-text q (length and HMAC only). */
const echoRows = (): McpTool => ({
  name: "echo_rows",
  description: "Test tool: returns n rows.",
  scope: "highwater:read",
  adminOnly: false,
  input: {
    month: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .optional(),
    q: z.string().max(200).optional(),
    n: z.number().int().min(0).max(100).optional(),
  },
  audit: { month: "keep", q: "text", n: "keep" },
  annotations: { readOnlyHint: true },
  async run(ctx, input) {
    const n = typeof input.n === "number" ? input.n : 1;
    const c = cap(
      Array.from({ length: n }, (_, i) => ({ i })),
      ctx.config.web.mcp.max_rows,
    );
    return { rows: c.rows.length, truncated: c.truncated, data: { rows: c.rows }, admin: false };
  },
});

async function app(o: Partial<McpAppOptions> = {}): Promise<McpApp> {
  const a = await mcpApp({ dbUrl: DB ?? "", tools: () => [echoRows()], ...o });
  open.push(a);
  return a;
}

const authOf = (a: McpApp): WebAuthConfig => {
  const x = a.config.web.auth;
  assert.ok(x, "web.auth is configured");
  return x;
};

interface Answer {
  status: number;
  headers: Headers;
  body: Record<string, unknown>;
}

let rpcId = 0;
/** One JSON-RPC POST to /mcp with a bearer token (or none). */
async function mcpPost(a: McpApp, token: string | null, body: Record<string, unknown>): Promise<Answer> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(`${a.url}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, ...body }) });
  const text = await r.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { text };
  }
  return { status: r.status, headers: r.headers, body: parsed };
}

const call = (a: McpApp, token: string, args: Record<string, unknown> = {}, name = "echo_rows") => mcpPost(a, token, { method: "tools/call", params: { name, arguments: args } });

/** The /mcp auth failure reasons logged so far. */
const mcpFailures = (a: McpApp) => a.base.logs.filter((l) => l.event === "mcp_auth_failed" && l.path === "/mcp").map((l) => l.reason);
const lastMcpFailure = (a: McpApp) => mcpFailures(a).at(-1);

const refresh = (a: McpApp, refreshToken: string, clientId: string) => rawToken(a, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId });

const audits = async (a: McpApp) =>
  (await a.owner.query<{ grant_id: string | null; client_id: string | null; person: string | null; tool: string; args: Record<string, unknown>; outcome: string; rows: number; admin: boolean }>("select grant_id, client_id, person, tool, args, outcome, rows, admin from mcp_audit order by id")).rows;

const grantIdOf = async (a: McpApp, person: string) => Number((await a.owner.query<{ id: string }>("select id from mcp_grant where person = $1 order by id desc limit 1", [person])).rows[0].id);

const EXACT_401 = (a: McpApp) => `Bearer resource_metadata="${a.publicUrl}/.well-known/oauth-protected-resource", scope="highwater:read"`;

type ToolCallResult = { content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
const textOf = (r: ToolCallResult) => r.content?.[0]?.text ?? "";

describe("/mcp", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  test("/mcp exists and needs a token: 401 naming the metadata URL, then the SDK client completes the flow and calls a tool", async () => {
    const a = await app();
    const bare = await mcpPost(a, null, { method: "tools/list" });
    assert.equal(bare.status, 401);
    assert.equal(bare.headers.get("www-authenticate"), EXACT_401(a));
    assert.deepEqual(mcpFailures(a), ["no_token"]);
    const unknown = await call(a, "hwat_not-a-real-token");
    assert.equal(unknown.status, 401);
    assert.equal(unknown.headers.get("www-authenticate"), EXACT_401(a), "every 401 carries the same header");
    assert.equal(lastMcpFailure(a), "unknown_token");
    // The SDK client: discovery, registration, sign-in, consent, token, then /mcp.
    const c = await sdkClient(a, { as: REGULAR });
    const tools = await c.client.listTools();
    assert.deepEqual(
      tools.tools.map((t) => t.name),
      ["echo_rows"],
    );
    assert.deepEqual(Object.keys((tools.tools[0].inputSchema as { properties?: object }).properties ?? {}).sort(), ["month", "n", "q"], "tools/list advertises the real schema");
    const r = (await c.client.callTool({ name: "echo_rows", arguments: { n: 1 } })) as ToolCallResult;
    assert.notEqual(r.isError, true, textOf(r));
    await c.close();
  });

  test("Policy re-check: removing the person from authorized_users denies the next call and refresh; putting them back restores it", async () => {
    const a = await app();
    const g = await oauthOnly(a, { as: REGULAR });
    assert.equal((await call(a, g.tokens.access_token)).status, 200);
    const auth = authOf(a);
    const before = auth.authorized_users;
    auth.authorized_users = before.filter((e) => e !== REGULAR);
    const denied = await call(a, g.tokens.access_token);
    assert.equal(denied.status, 401);
    assert.equal(lastMcpFailure(a), "person_not_authorized");
    const r = await refresh(a, String(g.tokens.refresh_token), g.clientId);
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "invalid_grant");
    auth.authorized_users = before;
    assert.equal((await call(a, g.tokens.access_token)).status, 200, "the grant was not revoked");
  });

  test("Grant lifetime and reason order: grant-level reasons come before the token's own expiry", async () => {
    const a = await app();
    const clock = a.base.clock;
    // A clock move of 61 minutes inside a live grant: 401 expired, and the refresh then succeeds.
    const g = await oauthOnly(a, { as: REGULAR });
    clock.advance(61 * MINUTE);
    assert.equal((await call(a, g.tokens.access_token)).status, 401);
    assert.equal(lastMcpFailure(a), "expired");
    const r1 = await refresh(a, String(g.tokens.refresh_token), g.clientId);
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal((await call(a, String(r1.body.access_token))).status, 200);
    // Past idle_grant_days (3) with no call: grant_idle on /mcp and on the refresh.
    clock.advance(3 * DAY + MINUTE);
    assert.equal((await call(a, String(r1.body.access_token))).status, 401);
    assert.equal(lastMcpFailure(a), "grant_idle");
    const r2 = await refresh(a, String(r1.body.refresh_token), g.clientId);
    assert.equal(r2.body.error, "invalid_grant");
    assert.equal(a.base.logs.filter((l) => l.event === "mcp_auth_failed" && l.path !== "/mcp").at(-1)?.reason, "grant_idle");
    // A new grant kept in use (a refresh every 2 days), then past grant_max_days (7): grant_expired on both.
    const h = await oauthOnly(a, { as: DEFAULT_ADMIN });
    let rt = String(h.tokens.refresh_token);
    let at = h.tokens.access_token;
    for (let d = 0; d < 3; d++) {
      clock.advance(2 * DAY);
      const r = await refresh(a, rt, h.clientId);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      rt = String(r.body.refresh_token);
      at = String(r.body.access_token);
    }
    clock.advance(DAY + MINUTE);
    assert.equal((await call(a, at)).status, 401);
    assert.equal(lastMcpFailure(a), "grant_expired");
    const r3 = await refresh(a, rt, h.clientId);
    assert.equal(r3.body.error, "invalid_grant");
    assert.equal(a.base.logs.filter((l) => l.event === "mcp_auth_failed" && l.path !== "/mcp").at(-1)?.reason, "grant_expired");
  });

  test("Use keeps a grant alive: /mcp calls move last_used_at, at most once a minute; with daily use the grant lives until grant_max_days", async () => {
    const a = await app();
    const clock = a.base.clock;
    const g = await oauthOnly(a, { as: REGULAR });
    const grantId = await grantIdOf(a, REGULAR);
    const lastUsed = async () => (await a.owner.query<{ t: Date }>("select last_used_at as t from mcp_grant where id = $1", [grantId])).rows[0].t.getTime();
    const created = await lastUsed();
    clock.advance(2 * MINUTE);
    const t1 = clock.now.getTime();
    assert.equal((await call(a, g.tokens.access_token)).status, 200);
    assert.equal(await lastUsed(), t1, "a call marks the grant used");
    assert.notEqual(t1, created);
    // A burst inside the same minute writes nothing more.
    for (let i = 0; i < 4; i++) {
      clock.advance(10_000);
      assert.equal((await call(a, g.tokens.access_token)).status, 200);
    }
    assert.equal(await lastUsed(), t1, "at most once a minute");
    clock.advance(30_000);
    assert.equal((await call(a, g.tokens.access_token)).status, 200);
    assert.equal(await lastUsed(), clock.now.getTime(), "moves again after a minute");
    // Calls every day (with a daily refresh, as a client does): alive through day 6, past idle_grant_days; ends at day 7.
    let rt = String(g.tokens.refresh_token);
    for (let d = 1; d <= 6; d++) {
      clock.advance(DAY);
      const r = await refresh(a, rt, g.clientId);
      assert.equal(r.status, 200, `day ${d}: ${JSON.stringify(r.body)}`);
      rt = String(r.body.refresh_token);
      assert.equal((await call(a, String(r.body.access_token))).status, 200, `day ${d}`);
    }
    clock.advance(DAY);
    const last = await refresh(a, rt, g.clientId);
    assert.equal(last.body.error, "invalid_grant", "the grant ends at grant_max_days");
  });

  test("Token kind: a refresh token sent as the bearer is 401 unknown_token", async () => {
    const a = await app();
    const g = await oauthOnly(a, { as: REGULAR });
    const r = await call(a, String(g.tokens.refresh_token));
    assert.equal(r.status, 401);
    assert.equal(lastMcpFailure(a), "unknown_token");
  });

  test("Code exchange binding: a token whose grant resource differs is 401 wrong_resource", async () => {
    const a = await app();
    const g = await oauthOnly(a, { as: REGULAR });
    await a.owner.query("update mcp_grant set resource = $1", ["https://elsewhere.example.com/mcp"]);
    const r = await call(a, g.tokens.access_token);
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("www-authenticate"), EXACT_401(a));
    assert.equal(lastMcpFailure(a), "wrong_resource");
  });

  test("Revocation and Admin revoke all: the next /mcp call is 401 revoked", async () => {
    const a = await app();
    // /oauth/revoke with the refresh token (reason client).
    const g1 = await oauthOnly(a, { as: REGULAR });
    assert.equal((await call(a, g1.tokens.access_token)).status, 200);
    const rv = await rawToken(a, { token: String(g1.tokens.refresh_token), client_id: g1.clientId }, { path: "/oauth/revoke" });
    assert.equal(rv.status, 200);
    assert.equal((await call(a, g1.tokens.access_token)).status, 401);
    assert.equal(lastMcpFailure(a), "revoked");
    // Revoke on /grants (reason user), through the real page and its nonce.
    const g2 = await oauthOnly(a, { as: REGULAR });
    assert.equal((await call(a, g2.tokens.access_token)).status, 200);
    const cookie = await signInAs(a, REGULAR);
    const own = forms(await page(a, cookie)).find((f) => f.action === "/grants/revoke");
    assert.ok(own, "the page offers a revoke form");
    await postForm(a, cookie, own);
    assert.equal((await call(a, g2.tokens.access_token)).status, 401);
    assert.equal(lastMcpFailure(a), "revoked");
    // An admin's Revoke all (reason admin): every other bot's next call is 401 revoked.
    const g3 = await oauthOnly(a, { as: REGULAR });
    const g4 = await oauthOnly(a, { as: DEFAULT_ADMIN });
    assert.equal((await call(a, g3.tokens.access_token)).status, 200);
    assert.equal((await call(a, g4.tokens.access_token)).status, 200);
    const adminCookie = await signInAs(a, DEFAULT_ADMIN);
    const all = forms(await page(a, adminCookie)).find((f) => f.action === "/grants/admin/revoke-all");
    assert.ok(all, "the admin page offers revoke all");
    await postForm(a, adminCookie, all);
    for (const tok of [g3.tokens.access_token, g4.tokens.access_token]) {
      assert.equal((await call(a, tok)).status, 401);
      assert.equal(lastMcpFailure(a), "revoked");
    }
    const reasons = (await a.owner.query<{ revoked_reason: string }>("select revoked_reason from mcp_grant order by id")).rows.map((r) => r.revoked_reason);
    assert.deepEqual(reasons, ["client", "user", "admin", "admin"]);
  });

  test("Rate limit: the per-grant 429 is audited (rate_limited), another grant still works, the global 429 is not audited", async () => {
    const a = await app({ mcp: { global_requests_per_minute: 5, requests_per_minute: 3 } });
    const ga = await oauthOnly(a, { as: DEFAULT_ADMIN });
    const gb = await oauthOnly(a, { as: REGULAR });
    for (let i = 0; i < 3; i++) assert.equal((await call(a, ga.tokens.access_token)).status, 200, `call ${i + 1}`);
    const fourth = await call(a, ga.tokens.access_token);
    assert.equal(fourth.status, 429);
    assert.ok(Number(fourth.headers.get("retry-after")) >= 1, "Retry-After");
    assert.equal((await call(a, gb.tokens.access_token)).status, 200, "another grant's call in the same minute succeeds");
    const sixth = await call(a, gb.tokens.access_token);
    assert.equal(sixth.status, 429, "the 6th call in the minute hits the global limit");
    assert.ok(Number(sixth.headers.get("retry-after")) >= 1);
    const rows = await audits(a);
    const limited = rows.filter((r) => r.outcome === "rate_limited");
    assert.equal(limited.length, 1, "one rate_limited row: the per-grant 429 only");
    assert.equal(Number(limited[0].grant_id), await grantIdOf(a, DEFAULT_ADMIN));
    assert.equal(limited[0].tool, "echo_rows");
    assert.equal(limited[0].person, DEFAULT_ADMIN);
    assert.deepEqual(limited[0].args, {});
    assert.equal(rows.length, 5, "4 ok calls and the per-grant 429; the global 429 adds no row");
    assert.ok(a.base.logs.some((l) => l.event === "mcp_call" && l.outcome === "rate_limited" && l.limit === "global" && !("email_hash" in l)), "the global 429 is logged, with no person");
    assert.equal(a.base.logs.filter((l) => l.event === "mcp_call" && l.outcome === "rate_limited" && l.grant_id != null).length, 1);
    // A minute later the grant can call again.
    a.base.clock.advance(MINUTE);
    assert.equal((await call(a, ga.tokens.access_token)).status, 200);
  });

  test("Bad input: fixed code bad_input, one audit row with no free-text value; an unknown tool is not_found with tool '-'", async () => {
    const a = await app();
    const c = await sdkClient(a, { as: REGULAR });
    const before = (await audits(a)).length;
    const r = (await c.client.callTool({ name: "echo_rows", arguments: { month: "2026-13x", q: Q_SENTINEL } })) as ToolCallResult;
    assert.equal(r.isError, true);
    assert.equal(textOf(r), "bad_input");
    const rows = (await audits(a)).slice(before);
    assert.equal(rows.length, 1, "exactly one audit row");
    assert.equal(rows[0].outcome, "bad_input");
    assert.equal(rows[0].tool, "echo_rows");
    assert.deepEqual(findSentinels(rows), [], "no free-text value in the audit row");
    const q = rows[0].args.q as { len?: number; hmac?: string } | undefined;
    assert.ok(q === undefined || (q.len === Q_SENTINEL.length && typeof q.hmac === "string"), "q only as length and HMAC");
    assert.notEqual(rows[0].args.month, "2026-13x", "the bad month is never kept");
    assert.equal(JSON.stringify(rows[0].args).includes("2026-13x"), false);
    const calls = a.base.logs.filter((l) => l.event === "mcp_call" && l.tool === "echo_rows" && l.outcome === "bad_input");
    assert.equal(calls.length, 1, "one mcp_call line");
    assert.deepEqual(findSentinels(a.base.logs), [], "no log line holds the free-text value");
    // An unknown tool.
    const u = (await c.client.callTool({ name: "no_such_tool", arguments: {} })) as ToolCallResult;
    assert.equal(u.isError, true);
    assert.equal(textOf(u), "not_found");
    const after = (await audits(a)).slice(before + 1);
    assert.equal(after.length, 1);
    assert.equal(after[0].tool, "-");
    assert.equal(after[0].outcome, "bad_input");
    // A good call keeps month as given and q as { len, hmac }.
    const ok = (await c.client.callTool({ name: "echo_rows", arguments: { month: "2026-11", q: Q_SENTINEL, n: 1 } })) as ToolCallResult;
    assert.notEqual(ok.isError, true, textOf(ok));
    const good = (await audits(a)).at(-1);
    assert.ok(good);
    assert.equal(good.outcome, "ok");
    assert.equal(good.args.month, "2026-11");
    assert.equal((good.args.q as { len: number }).len, Q_SENTINEL.length);
    assert.deepEqual(findSentinels(await audits(a)), []);
    await c.close();
  });

  test("A tool's own refusal (ToolError): the fixed code, one audit row with outcome bad_input, one mcp_call line, no failure log", async () => {
    const refuse: McpTool = { ...echoRows(), name: "echo_refuse", input: { code: z.enum(["bad_input", "not_found"]) }, audit: { code: "keep" }, run: async (_ctx, input) => Promise.reject(new ToolError(input.code === "not_found" ? "not_found" : "bad_input")) };
    const a = await app({ tools: () => [echoRows(), refuse] });
    const c = await sdkClient(a, { as: REGULAR });
    for (const code of ["bad_input", "not_found"] as const) {
      const before = (await audits(a)).length;
      const logs0 = a.base.logs.length;
      const r = (await c.client.callTool({ name: "echo_refuse", arguments: { code } })) as ToolCallResult;
      assert.equal(r.isError, true);
      assert.equal(textOf(r), code);
      assert.deepEqual(r.structuredContent, { error: code });
      const rows = (await audits(a)).slice(before);
      assert.equal(rows.length, 1, "exactly one audit row");
      assert.equal(rows[0].tool, "echo_refuse");
      assert.equal(rows[0].outcome, "bad_input");
      assert.deepEqual(rows[0].args, { code });
      const fresh = a.base.logs.slice(logs0);
      assert.deepEqual(
        fresh.filter((l) => l.event === "mcp_call").map((l) => [l.tool, l.outcome, l.code]),
        [["echo_refuse", "bad_input", code]],
      );
      assert.equal(fresh.some((l) => l.event === "mcp_tool_failed"), false);
    }
    await c.close();
  });

  test("Result envelope and row cap: as_of, fresh, basis and truncated on every result; max_rows cuts and sets truncated", async () => {
    const a = await app({ mcp: { max_rows: 3 } });
    const connector = a.config.connectors.find((x) => x.enabled)?.id ?? "example";
    const run = await startRun(a.owner, connector, a.base.clock.now);
    await finishRun(a.owner, run, true, 1, 0, null, null);
    const c = await sdkClient(a, { as: REGULAR });
    const two = (await c.client.callTool({ name: "echo_rows", arguments: { n: 2 } })) as ToolCallResult;
    assert.notEqual(two.isError, true, textOf(two));
    const s2 = two.structuredContent ?? {};
    for (const k of ["as_of", "fresh", "basis", "truncated"]) assert.ok(Object.hasOwn(s2, k), `${k} is present`);
    assert.equal(s2.basis, "accrued");
    assert.equal(s2.truncated, false);
    assert.equal(typeof s2.fresh, "boolean");
    assert.match(String(s2.as_of), / P[SD]T$/);
    assert.equal((s2.rows as unknown[]).length, 2);
    assert.deepEqual(JSON.parse(textOf(two)), s2, "the text content is the JSON of structuredContent");
    const five = (await c.client.callTool({ name: "echo_rows", arguments: { n: 5 } })) as ToolCallResult;
    const s5 = five.structuredContent ?? {};
    assert.equal((s5.rows as unknown[]).length, 3);
    assert.equal(s5.truncated, true);
    await c.close();
  });

  test("Over max_rows (a tool bug): internal, audited with the rows the tool produced; mcp_tool_failed has stage row_cap and rows", async () => {
    const uncapped: McpTool = {
      ...echoRows(),
      name: "echo_uncapped",
      async run(_ctx, input) {
        const n = typeof input.n === "number" ? input.n : 1;
        return { rows: n, truncated: false, data: { rows: Array.from({ length: n }, (_, i) => ({ i })) }, admin: false };
      },
    };
    const a = await app({ mcp: { max_rows: 3 }, tools: () => [echoRows(), uncapped] });
    const c = await sdkClient(a, { as: REGULAR });
    const from = a.base.logs.length;
    const r = (await c.client.callTool({ name: "echo_uncapped", arguments: { n: 5 } })) as ToolCallResult;
    assert.equal(r.isError, true);
    assert.equal(textOf(r), "internal");
    const row = (await audits(a)).at(-1);
    assert.deepEqual([row?.tool, row?.outcome, row?.rows], ["echo_uncapped", "error", 5], "rows: what the tool produced, on this path too");
    const fresh = a.base.logs.slice(from);
    assert.deepEqual(
      fresh.filter((l) => l.event === "mcp_tool_failed").map((l) => [l.tool, l.stage, l.rows]),
      [["echo_uncapped", "row_cap", 5]],
    );
    const line = fresh.filter((l) => l.event === "mcp_call").at(-1);
    assert.deepEqual([line?.outcome, line?.code, line?.rows, line?.ran], ["error", "internal", 5, true], JSON.stringify(line));
    await c.close();
  });

  test("The global 429's mcp_call line has ran false and delivered true, as docs/reference.md says of every 429", async () => {
    const a = await app({ mcp: { global_requests_per_minute: 1 } });
    const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
    assert.equal((await call(a, t)).status, 200);
    const from = a.base.logs.length;
    assert.equal((await call(a, t)).status, 429);
    const lines = a.base.logs.slice(from).filter((l) => l.event === "mcp_call");
    assert.deepEqual(
      lines.map((l) => [l.outcome, l.limit, l.ran, l.delivered]),
      [["rate_limited", "global", false, true]],
      JSON.stringify(lines),
    );
  });
});

// ---------- /grants page forms ----------

const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e] ?? _);

function forms(html: string): { action: string; fields: Record<string, string> }[] {
  const out: { action: string; fields: Record<string, string> }[] = [];
  for (const m of html.matchAll(/<form method="post" action="([^"]*)">(.*?)<\/form>/gs)) {
    const fields: Record<string, string> = {};
    for (const h of m[2].matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)) fields[unescape(h[1])] = unescape(h[2]);
    out.push({ action: unescape(m[1]), fields });
  }
  return out;
}

async function page(a: McpApp, cookie: string): Promise<string> {
  const r = await fetch(`${a.url}/grants`, { redirect: "manual", headers: { cookie } });
  assert.equal(r.status, 200);
  return r.text();
}

async function postForm(a: McpApp, cookie: string, f: { action: string; fields: Record<string, string> }): Promise<void> {
  const r = await fetch(`${a.url}${f.action}`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded", origin: a.publicUrl }, body: new URLSearchParams(f.fields) });
  await r.text();
  assert.ok(r.status < 400, `${f.action} answered ${r.status}`);
}
