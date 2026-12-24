/**
 * The order of the /mcp rate limits on the real surface (live HTTP through startWeb's /mcp against the test Postgres,
 * real logins). A failed authentication (no token, a malformed one, or one that does not check out) counts in a
 * per-address bucket (ip_auth_failures_per_minute); once it is empty the address gets 429 before any token lookup. A
 * valid token never touches that bucket, so bots that share an address are not throttled by it. Only a request with a
 * valid token counts against the global bucket (global_requests_per_minute), so requests with no token cannot lock out
 * every grant. The
 * client address is Railway's X-Real-IP (test/mcp-app.ts runs without the Cloudflare lock), so each test sends its
 * own addresses.
 */
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { z } from "zod";
import { type McpTool } from "../src/mcp/types.ts";
import { mcpApp, type McpApp, type McpAppOptions } from "./mcp-app.ts";
import { DEFAULT_ADMIN, oauthOnly, REGULAR } from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;
const MINUTE = 60_000;
const ATTACKER = "203.0.113.9";
const BOT = "198.51.100.7";

const open: McpApp[] = [];
after(async () => {
  for (const a of open.splice(0)) await a.close();
});

const ping = (): McpTool => ({
  name: "ping",
  description: "Test tool.",
  scope: "highwater:read",
  adminOnly: false,
  input: {},
  audit: {},
  annotations: { readOnlyHint: true },
  async run() {
    return { rows: 0, truncated: false, data: { pong: true }, admin: false };
  },
});

async function app(o: Partial<McpAppOptions> = {}): Promise<McpApp> {
  const a = await mcpApp({ dbUrl: DB ?? "", tools: () => [ping()], ...o });
  open.push(a);
  return a;
}

let rpcId = 0;
/** One tools/call POST to /mcp from `ip`, with a bearer token (or none). */
async function post(a: McpApp, ip: string, token: string | null, timeoutMs = 5000): Promise<{ status: number; retryAfter: string | null; text: string }> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", "x-real-ip": ip };
  if (token) headers.authorization = `Bearer ${token}`;
  const body = JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "ping", arguments: {} } });
  const r = await fetch(`${a.url}/mcp`, { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs) });
  return { status: r.status, retryAfter: r.headers.get("retry-after"), text: await r.text() };
}

const authFailures = (a: McpApp) => a.base.logs.filter((l) => l.event === "mcp_auth_failed" && l.path === "/mcp").length;

describe("/mcp rate limit order", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  test("requests with no token past the global limit do not lock out a grant: the bot's call still succeeds", async () => {
    const a = await app({ mcp: { global_requests_per_minute: 5 } });
    const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
    // global + 1 requests with no token: before the fix they used up the global bucket (5 x 401, then 429).
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await post(a, ATTACKER, null)).status);
    const bot = await post(a, BOT, t);
    assert.equal(bot.status, 200, `the bot's call succeeds: ${bot.status} ${bot.text}`);
    assert.deepEqual(statuses, [401, 401, 401, 401, 401, 401], "requests with no token are refused by the token check, never by the global bucket");
    assert.ok(!a.base.logs.some((l) => l.event === "mcp_call" && l.limit === "global"), "no global 429");
  });

  test("from one address, more valid-token calls than ip_auth_failures_per_minute all succeed, even at once", async () => {
    // Defaults for the per-address limit (60) and the global limit (600); the grant allows 100 a minute.
    const a = await app({ mcp: { requests_per_minute: 100 } });
    const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
    // Hold the token lookups (an exclusive lock on mcp_token) so all 70 calls are in flight at once, as in a burst
    // while the database is slow; then let them through.
    const lock = await a.owner.connect();
    let pending: Promise<number[]>;
    try {
      await lock.query("begin");
      await lock.query("lock table mcp_token in access exclusive mode");
      pending = Promise.all(Array.from({ length: 70 }, () => post(a, BOT, t, 10_000).then((r) => r.status)));
      await new Promise((r) => setTimeout(r, 1000));
    } finally {
      await lock.query("rollback");
      lock.release();
    }
    const statuses = await pending;
    const counts: Record<number, number> = {};
    for (const s of statuses) counts[s] = (counts[s] ?? 0) + 1;
    assert.deepEqual(counts, { 200: 70 }, "every valid-token call from the one address succeeds");
    assert.ok(!a.base.logs.some((l) => l.event === "mcp_call" && l.limit === "ip"), "no per-address 429");
  });

  test("past ip_auth_failures_per_minute, requests with no token or a bad token get 429 before any token lookup; other addresses and valid tokens are not affected", async () => {
    const a = await app({ mcp: { global_requests_per_minute: 20, ip_auth_failures_per_minute: 3 } });
    const ga = await oauthOnly(a, { as: DEFAULT_ADMIN });
    const gb = await oauthOnly(a, { as: REGULAR });
    assert.equal((await post(a, ATTACKER, null)).status, 401);
    assert.equal((await post(a, ATTACKER, "hwat_not-a-real-token")).status, 401);
    assert.equal((await post(a, ATTACKER, null)).status, 401);
    const before = authFailures(a);
    // Hold an exclusive lock on mcp_token: a request that looks its token up would wait on it (and time out here).
    const lock = await a.owner.connect();
    let fourth: Awaited<ReturnType<typeof post>>;
    try {
      await lock.query("begin");
      await lock.query("lock table mcp_token in access exclusive mode");
      fourth = await post(a, ATTACKER, "hwat_not-a-real-token", 2000);
    } finally {
      await lock.query("rollback");
      lock.release();
    }
    assert.equal(fourth.status, 429, fourth.text);
    assert.ok(Number(fourth.retryAfter) >= 1, "Retry-After");
    assert.deepEqual(JSON.parse(fourth.text), { error: "rate_limited" });
    assert.equal(authFailures(a), before, "the 4th request was cut before its token was checked (and answered while mcp_token was locked)");
    assert.ok(a.base.logs.some((l) => l.event === "mcp_call" && l.outcome === "rate_limited" && l.limit === "ip" && Number(l.retry_after_s) >= 1 && !("grant_id" in l)), "the per-address 429 is logged, with no grant");
    // Another address with a valid token is not affected.
    assert.equal((await post(a, BOT, gb.tokens.access_token)).status, 200);
    // Calls with a valid token do not touch the per-address bucket: 5 calls from one address, limit 3.
    for (let i = 0; i < 5; i++) assert.equal((await post(a, "192.0.2.44", ga.tokens.access_token)).status, 200, `valid call ${i + 1}`);
    // A malformed Authorization header is a failure too (no token lookup): 3 then 429 on a fresh address.
    const malformed = async () => {
      const r = await fetch(`${a.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-real-ip": "192.0.2.99", authorization: "Basic abc" }, body: "{}", signal: AbortSignal.timeout(5000) });
      await r.text();
      return r.status;
    };
    assert.deepEqual([await malformed(), await malformed(), await malformed(), await malformed()], [401, 401, 401, 429]);
    // No audit row for the per-address 429 (no principal); 6 ok rows.
    const outcomes = (await a.owner.query<{ outcome: string }>("select outcome from mcp_audit order by id")).rows.map((r) => r.outcome);
    assert.deepEqual(outcomes, ["ok", "ok", "ok", "ok", "ok", "ok"]);
    // A minute later the address can try again.
    a.base.clock.advance(MINUTE);
    assert.equal((await post(a, ATTACKER, null)).status, 401);
  });
});
