/**
 * Round-8 server fixes, over live HTTP against the test Postgres:
 * - (1) a log sink that throws after callTool claimed the call: the request is still answered and its row written
 *   (before the fix it hung forever);
 * - (2) a failure after the tool ran (post-run, row cap): the row keeps the rows and the admin flag the tool produced;
 * - (3) a parallel burst of bad tokens from one address: at most ip_auth_failures_per_minute token lookups, the rest
 *   429; valid tokens from one address are still never throttled by that bucket.
 */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { after, describe, test } from "node:test";
import { type McpTool } from "../src/mcp/types.ts";
import { mcpApp, type McpApp, type McpAppOptions } from "./mcp-app.ts";
import { oauthOnly, REGULAR } from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;

const open: McpApp[] = [];
after(async () => {
  for (const a of open.splice(0)) await a.close();
});

const tool = (name: string, run: McpTool["run"]): McpTool => ({
  name,
  description: "Test tool.",
  scope: "highwater:read",
  adminOnly: false,
  input: {},
  audit: {},
  annotations: { readOnlyHint: true },
  run,
});

const tools = (): McpTool[] => [
  tool("ping", async () => ({ rows: 0, truncated: false, data: { pong: true }, admin: false })),
  tool("run_throws", async () => {
    throw new Error("injected run failure");
  }),
  // Runs and produces 2 admin rows, then its data throws when the server reads it (a post-run failure).
  tool("post_run_throws", async () => {
    const data = {};
    Object.defineProperty(data, "boom", {
      enumerable: true,
      get() {
        throw new Error("injected post-run failure");
      },
    });
    return { rows: 2, truncated: false, data, admin: true };
  }),
  // Produces more admin rows than max_rows (a tool bug: the row cap).
  tool("over_cap", async () => ({ rows: 7, truncated: false, data: {}, admin: true })),
];

async function app(o: Partial<McpAppOptions> = {}): Promise<McpApp> {
  const a = await mcpApp({ dbUrl: DB ?? "", tools, ...o });
  open.push(a);
  return a;
}

let rpcId = 0;
async function post(a: McpApp, token: string | null, name: string, ip = "192.0.2.10", timeoutMs = 5000): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", "x-real-ip": ip };
  if (token) headers.authorization = `Bearer ${token}`;
  const body = JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: {} } });
  try {
    const r = await fetch(`${a.url}/mcp`, { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, text: await r.text() };
  } catch (e) {
    return { status: 0, text: `no answer: ${e instanceof Error ? e.name : String(e)}` };
  }
}

interface Row {
  tool: string;
  outcome: string;
  rows: number;
  admin: boolean;
  ran: boolean;
}
const audits = async (a: McpApp) => (await a.owner.query<Row>("select tool, outcome, rows, admin, ran from mcp_audit order by id")).rows;

/** Count the token lookups (lookupAccess's select) on the server's mcp pool. */
function countLookups(a: McpApp): { n: number } {
  const counter = { n: 0 };
  const db = a.base.mcp;
  const original = db.query.bind(db);
  const counting = ((...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("from mcp_token t join mcp_grant")) counter.n++;
    return Reflect.apply(original, db, args);
  }) as typeof db.query;
  Object.assign(db, { query: counting });
  return counter;
}

describe("/mcp round-8 server fixes", { skip: !DB && "TEST_DATABASE_URL is not set" }, () => {
  test("(1) a log sink that throws on mcp_tool_failed: the call is still answered and its row written", async () => {
    const a = await app();
    const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
    const logs = a.base.logs;
    logs.push = function (this: Record<string, unknown>[], ...items: Record<string, unknown>[]) {
      if (items.some((m) => m.event === "mcp_tool_failed")) throw new Error("injected log sink failure");
      return Array.prototype.push.apply(this, items);
    };
    const r = await post(a, t, "run_throws", undefined, 3000);
    assert.equal(r.status, 200, `answered (before the fix: hung until the client timed out): ${r.text}`);
    const res = (JSON.parse(r.text) as { result?: { structuredContent?: Record<string, unknown> } }).result;
    assert.equal(res?.structuredContent?.error, "internal", r.text);
    assert.deepEqual(
      (await audits(a)).map((x) => [x.tool, x.outcome, x.ran]),
      [["run_throws", "error", true]],
    );
  });

  test("(2) a failure after the run keeps the rows and admin flag the tool produced (post-run and row cap)", async () => {
    const a = await app({ mcp: { max_rows: 5 } });
    const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
    assert.equal((await post(a, t, "post_run_throws")).status, 200);
    assert.equal((await post(a, t, "over_cap")).status, 200);
    assert.deepEqual(
      (await audits(a)).map((x) => ({ tool: x.tool, outcome: x.outcome, rows: x.rows, admin: x.admin, ran: x.ran })),
      [
        { tool: "post_run_throws", outcome: "error", rows: 2, admin: true, ran: true },
        { tool: "over_cap", outcome: "error", rows: 7, admin: true, ran: true },
      ],
    );
  });

  test("(3) a parallel burst of bad tokens from one address: at most N token lookups, the rest 429; valid tokens are not throttled", async () => {
    const N = 3;
    const K = 10;
    const a = await app({ mcp: { ip_auth_failures_per_minute: N } });
    const t = (await oauthOnly(a, { as: REGULAR })).tokens.access_token;
    const lookups = countLookups(a);
    // Hold the token lookups (an exclusive lock on mcp_token) so the whole burst is in flight at once.
    const lock = await a.owner.connect();
    let burst: Promise<number[]>;
    let started: number;
    try {
      await lock.query("begin");
      await lock.query("lock table mcp_token in access exclusive mode");
      burst = Promise.all(Array.from({ length: K }, (_, i) => post(a, `hwat_bad-${i}`, "ping", "203.0.113.50", 10_000).then((r) => r.status)));
      await sleep(1000);
      started = lookups.n;
    } finally {
      await lock.query("rollback");
      lock.release();
    }
    const statuses = await burst;
    const counts: Record<number, number> = {};
    for (const s of statuses) counts[s] = (counts[s] ?? 0) + 1;
    assert.ok(started <= N, `at most ${N} token lookups started during the burst, got ${started}`);
    assert.ok(lookups.n <= N, `at most ${N} token lookups in all, got ${lookups.n}`);
    assert.deepEqual(counts, { 401: N, 429: K - N });
    // More valid-token calls than N from one address, all at once: every one succeeds.
    const lock2 = await a.owner.connect();
    let valid: Promise<number[]>;
    try {
      await lock2.query("begin");
      await lock2.query("lock table mcp_token in access exclusive mode");
      valid = Promise.all(Array.from({ length: 8 }, () => post(a, t, "ping", "198.51.100.60", 10_000).then((r) => r.status)));
      await sleep(500);
    } finally {
      await lock2.query("rollback");
      lock2.release();
    }
    assert.deepEqual(await valid, Array.from({ length: 8 }, () => 200), "every valid-token call from the one address succeeds");
  });

  test("(4) IPv6 addresses in one /64 share the failed-authentication bucket; IPv4 stays per address", async () => {
    const a = await app({ mcp: { ip_auth_failures_per_minute: 2 } });
    const statuses = [
      (await post(a, "hwat_bad-a", "ping", "2001:db8:1:2::a")).status,
      (await post(a, "hwat_bad-b", "ping", "2001:db8:1:2:ffff:0:0:b")).status,
      // A third address in the same /64 (written another way): the shared bucket is empty.
      (await post(a, "hwat_bad-c", "ping", "2001:0db8:0001:0002::c")).status,
      // Another /64 has its own bucket.
      (await post(a, "hwat_bad-d", "ping", "2001:db8:1:3::a")).status,
      // IPv4: two addresses in one /24 are separate.
      (await post(a, "hwat_bad-e", "ping", "192.0.2.1")).status,
      (await post(a, "hwat_bad-f", "ping", "192.0.2.1")).status,
      (await post(a, "hwat_bad-g", "ping", "192.0.2.2")).status,
    ];
    assert.deepEqual(statuses, [401, 401, 429, 401, 401, 401, 401]);
  });
});
