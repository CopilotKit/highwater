/**
 * MCP housekeeping in the collector on the real surface: real Postgres 18, the schema owner for housekeeping, the
 * highwater_mcp login for queueing action requests, and the real OAuth refresh endpoint over real HTTP (mountGated).
 * Spec section 12 rows: "Collector cleanup and daily summary", "Refresh reuse after cleanup" (the /mcp 401 half is
 * S15's), and the runner concurrency rule of section 8.4 (two runs started together apply each request once).
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import { mcpHousekeeping, type HousekeepingOptions } from "../src/mcp/collector.ts";
import { oauthRoutes } from "../src/mcp/oauth.ts";
import { hashToken, insertActionRequest } from "../src/mcp/store.ts";
import type { SpendConfig } from "../src/config/index.ts";
import { LogOutputs } from "../src/outputs/sinks.ts";
import { collectOnce, type CollectSummary } from "../src/spend/run.ts";
import { localParts } from "../src/time.ts";
import type { FetchLike } from "../src/types.ts";
import { DASH_YAML } from "./dashboard-seed.ts";
import { mcpBase, mountGated, oauthOnly, rawToken, REGULAR, type McpBase, type McpBaseOptions, type McpTarget } from "./mcp-helpers.ts";
import { DEFAULT_ADMIN } from "./web-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const open: { close(): Promise<void> }[] = [];
after(async () => {
  for (const t of open.splice(0)) await t.close();
});

async function base(o: Partial<McpBaseOptions> = {}): Promise<McpBase> {
  for (const t of open.splice(0)) await t.close();
  const b = await mcpBase({ dbUrl: DB ?? "", ...o });
  open.push(b);
  return b;
}

/** The dashboard config plus an enabled push-only connector (claude-code: received, never read by collect). */
const CC_YAML = DASH_YAML.replace(
  "\nservices:\n",
  "\n  claude-code:\n    type: claude-code\n    billed: { service: claude-team, item: Extra usage }\nservices:\n  claude-team: { name: Claude Team, category: cloud, cost_type: card, primary_connector: cards }\n",
);

const GOOD: CollectSummary = { good: true, exitCode: 0, sources: [], alerts: { open: 0, notices: 0, failedPosts: 0, unrouted: 0 }, digest: false, notion: "skipped" };

function opts(b: McpBase, over: Partial<HousekeepingOptions> = {}): HousekeepingOptions {
  return { config: b.config, db: b.owner, env: {}, now: b.clock.now, log: b.log, collect: async () => GOOD, ...over };
}

const ago = (now: Date, ms: number) => new Date(now.getTime() - ms);
const ahead = (now: Date, ms: number) => new Date(now.getTime() + ms);
const events = (b: McpBase, event: string) => b.logs.filter((l) => l.event === event);

// ---------- seeding (as the schema owner) ----------

async function client(b: McpBase, id: string, createdAt: Date): Promise<string> {
  await b.owner.query("insert into mcp_client (client_id, name, redirect_uris, created_at) values ($1, 'Test bot', '{}', $2)", [id, createdAt]);
  return id;
}

async function grant(b: McpBase, clientId: string, g: { createdAt: Date; expiresAt: Date; lastUsedAt: Date; revokedAt?: Date }): Promise<number> {
  const r = await b.owner.query<{ id: string }>(
    `insert into mcp_grant (client_id, person, domain, scopes, resource, created_at, expires_at, last_used_at, revoked_at, revoked_reason)
     values ($1, $8, 'example.com', '{highwater:read,highwater:operate}', $2, $3, $4, $5, $6, $7) returning id`,
    [clientId, `${b.publicUrl}/mcp`, g.createdAt, g.expiresAt, g.lastUsedAt, g.revokedAt ?? null, g.revokedAt ? "user" : null, DEFAULT_ADMIN],
  );
  return Number(r.rows[0].id);
}

/** A grant with the operate scope (the scope both operate tools need) for `person`. */
async function opGrant(b: McpBase, clientId: string, person: string, g: { createdAt: Date; expiresAt: Date; lastUsedAt: Date }): Promise<number> {
  const r = await b.owner.query<{ id: string }>(
    `insert into mcp_grant (client_id, person, domain, scopes, resource, created_at, expires_at, last_used_at)
     values ($1, $2, 'example.com', '{highwater:read,highwater:operate}', $3, $4, $5, $6) returning id`,
    [clientId, person, `${b.publicUrl}/mcp`, g.createdAt, g.expiresAt, g.lastUsedAt],
  );
  return Number(r.rows[0].id);
}

/** The real collectOnce as cli.ts wires it (force: true), with a vendor fetch that records each call and fails. */
function realCollect(b: McpBase, config: SpendConfig) {
  const calls: (string[] | undefined)[] = [];
  const fetches: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    fetches.push(url);
    return { ok: false, status: 599, json: async () => ({}) };
  };
  const collect = (only: string[] | undefined) => {
    calls.push(only);
    return collectOnce({ config, db: b.owner, env: {}, now: b.clock.now, fetchImpl, log: () => {}, outputs: new LogOutputs(() => {}), notion: null, only, force: true });
  };
  return { calls, fetches, collect };
}

/** A token row; returns its hash (hex) so the test can look for it afterwards. */
async function token(b: McpBase, grantId: number, kind: "access" | "refresh", expiresAt: Date, usedAt: Date | null = null): Promise<string> {
  const h = randomBytes(32);
  await b.owner.query("insert into mcp_token (hash, grant_id, kind, expires_at, used_at) values ($1, $2, $3, $4, $5)", [h, grantId, kind, expiresAt, usedAt]);
  return h.toString("hex");
}

async function authCode(b: McpBase, clientId: string, expiresAt: Date, usedAt: Date | null = null): Promise<string> {
  const h = randomBytes(32);
  await b.owner.query(
    `insert into mcp_auth_code (hash, client_id, person, domain, scopes, code_challenge, redirect_uri, resource, expires_at, used_at)
     values ($1, $2, 'avery@example.com', 'example.com', '{highwater:read}', 'x', 'http://127.0.0.1:1/cb', 'r', $3, $4)`,
    [h, clientId, expiresAt, usedAt],
  );
  return h.toString("hex");
}

async function deviceCode(b: McpBase, clientId: string, expiresAt: Date, usedAt: Date | null = null): Promise<string> {
  const h = randomBytes(32);
  await b.owner.query("insert into mcp_device_code (hash, user_code, client_id, scopes, resource, expires_at, used_at) values ($1, $2, $3, '{highwater:read}', 'r', $4, $5)", [
    h,
    randomBytes(6).toString("hex"),
    clientId,
    expiresAt,
    usedAt,
  ]);
  return h.toString("hex");
}

async function request(b: McpBase, grantId: number, at: Date, state: "done" | "failed", finishedAt: Date): Promise<number> {
  const r = await b.owner.query<{ id: string }>(
    "insert into mcp_action_request (at, grant_id, action, connector, state, result, started_at, finished_at) values ($1, $2, 'collect', null, $3, 'collected', $1, $4) returning id",
    [at, grantId, state, finishedAt],
  );
  return Number(r.rows[0].id);
}

async function audit(b: McpBase, at: Date, tool: string, outcome: string, admin = false): Promise<number> {
  const r = await b.owner.query<{ id: string }>(
    "insert into mcp_audit (at, grant_id, client_id, person, tool, outcome, admin, ran, delivered, ms) values ($1, 1, 'c', 'avery@example.com', $2, $3, $4, true, true, 5) returning id",
    [at, tool, outcome, admin],
  );
  return Number(r.rows[0].id);
}

async function alert(b: McpBase, key: string, state: "open" | "closed"): Promise<number> {
  const r = await b.owner.query<{ id: string }>(
    `insert into alert (alert_key, check_name, scope_key, scope_label, level, peak_level, state, opened_on, last_flagged_on, closed_on, close_reason)
     values ($1, 'spike', 'svc', 'Service', 2, 2, $2, '2026-12-01', '2026-12-01', $3, $4) returning id`,
    [key, state, state === "closed" ? "2026-12-02" : null, state === "closed" ? "resolved" : null],
  );
  return Number(r.rows[0].id);
}

const ids = async (b: McpBase, sql: string): Promise<Set<string>> => new Set((await b.owner.query<{ k: string }>(sql)).rows.map((r) => String(r.k)));

describe("MCP collector housekeeping (real Postgres 18)", { skip: !DB ? "TEST_DATABASE_URL not set" : false }, () => {
  test("cleanup removes exactly the section 11 rows, keeps live ones (used refresh of a live grant past its own expiry), and mcp_daily is counts only, once a day", async () => {
    const b = await base();
    const now = b.clock.now;

    const cLive = await client(b, "c-live", ago(now, 40 * DAY));
    const cOrphanOld = await client(b, "c-orphan-old", ago(now, 31 * DAY));
    const cOrphanNew = await client(b, "c-orphan-new", ago(now, 5 * DAY));
    const cOldGrant = await client(b, "c-old-grant", ago(now, 200 * DAY));

    const gLive = await grant(b, cLive, { createdAt: ago(now, 2 * DAY), expiresAt: ahead(now, 5 * DAY), lastUsedAt: ago(now, HOUR) });
    const gIdle = await grant(b, cLive, { createdAt: ago(now, 6 * DAY), expiresAt: ahead(now, 1 * DAY), lastUsedAt: ago(now, 5 * DAY) });
    const gRevoked = await grant(b, cLive, { createdAt: ago(now, 2 * DAY), expiresAt: ahead(now, 5 * DAY), lastUsedAt: ago(now, HOUR), revokedAt: ago(now, DAY) });
    const gEnded = await grant(b, cLive, { createdAt: ago(now, 12 * DAY), expiresAt: ago(now, 5 * DAY), lastUsedAt: ago(now, 6 * DAY) });
    const gOld = await grant(b, cOldGrant, { createdAt: ago(now, 38 * DAY), expiresAt: ago(now, 31 * DAY), lastUsedAt: ago(now, 32 * DAY) });

    const keepTokens = [
      await token(b, gLive, "access", ahead(now, 30 * MIN)),
      await token(b, gLive, "refresh", ahead(now, 2 * DAY)),
      // The key rule: used refresh tokens of a live grant stay, even past their own expires_at.
      await token(b, gLive, "refresh", ago(now, DAY), ago(now, 2 * DAY)),
      await token(b, gLive, "refresh", ahead(now, DAY), ago(now, HOUR)),
      await token(b, gIdle, "refresh", ago(now, DAY), ago(now, 5 * DAY)),
      await token(b, gRevoked, "access", ahead(now, 30 * MIN)),
      await token(b, gRevoked, "refresh", ahead(now, 2 * DAY)),
    ];
    const goneTokens = [
      await token(b, gLive, "access", ago(now, MIN)),
      await token(b, gLive, "refresh", ago(now, MIN)),
      await token(b, gRevoked, "refresh", ahead(now, 2 * DAY), ago(now, 2 * DAY)),
      await token(b, gEnded, "refresh", ago(now, 5 * DAY), ago(now, 6 * DAY)),
      await token(b, gEnded, "refresh", ago(now, 5 * DAY)),
      await token(b, gOld, "access", ago(now, 31 * DAY)),
      await token(b, gOld, "refresh", ago(now, 31 * DAY), ago(now, 32 * DAY)),
    ];

    const keepCodes = [await authCode(b, cLive, ahead(now, 30_000)), await deviceCode(b, cLive, ahead(now, 5 * MIN))];
    const goneCodes = [
      await authCode(b, cLive, ago(now, 1000)),
      await authCode(b, cLive, ahead(now, 30_000), ago(now, 1000)),
      await deviceCode(b, cLive, ago(now, 1000)),
      await deviceCode(b, cLive, ahead(now, 5 * MIN), ago(now, 1000)),
    ];

    const keepRequests = [await request(b, gLive, ago(now, 5 * DAY), "done", ago(now, 5 * DAY)), await request(b, gLive, ago(now, 2 * HOUR), "failed", ago(now, 2 * HOUR))];
    const goneRequests = [
      await request(b, gLive, ago(now, 32 * DAY), "done", ago(now, 31 * DAY)),
      await request(b, gLive, ago(now, 32 * DAY), "failed", ago(now, 31 * DAY)),
      await request(b, gOld, ago(now, 2 * DAY), "done", ago(now, 2 * DAY)), // gone with its grant
    ];

    const goneAudit = [await audit(b, ago(now, 426 * DAY), "spend_summary", "ok")]; // about 14 months
    const keepAudit = [
      await audit(b, ago(now, 365 * DAY), "spend_summary", "ok"), // 12 months: stays, outside the daily window
      await audit(b, ago(now, 25 * HOUR), "forecast", "rate_limited"), // outside the 24-hour window
      // The last 24 hours, one row of each outcome and two rate_limited (S09 audits every per-grant 429).
      await audit(b, ago(now, 1 * HOUR), "spend_summary", "ok"),
      await audit(b, ago(now, 2 * HOUR), "spend_summary", "ok", true),
      await audit(b, ago(now, 3 * HOUR), "forecast", "ok"),
      await audit(b, ago(now, 4 * HOUR), "spend_summary", "denied_scope"),
      await audit(b, ago(now, 5 * HOUR), "card_transactions", "denied_scope"),
      await audit(b, ago(now, 6 * HOUR), "spend_summary", "rate_limited"),
      await audit(b, ago(now, 7 * HOUR), "forecast", "rate_limited"),
      await audit(b, ago(now, 8 * HOUR), "forecast", "bad_input"),
      await audit(b, ago(now, 9 * HOUR), "list_alerts", "error"),
    ];

    await mcpHousekeeping(opts(b));

    const tokens = await ids(b, "select encode(hash, 'hex') as k from mcp_token");
    for (const h of keepTokens) assert.ok(tokens.has(h), `token ${h.slice(0, 8)} stays`);
    for (const h of goneTokens) assert.ok(!tokens.has(h), `token ${h.slice(0, 8)} is gone`);
    assert.equal(tokens.size, keepTokens.length);

    const codes = await ids(b, "select encode(hash, 'hex') as k from mcp_auth_code union all select encode(hash, 'hex') from mcp_device_code");
    assert.deepEqual([...codes].sort(), [...keepCodes].sort());

    assert.deepEqual([...(await ids(b, "select id as k from mcp_grant"))].sort(), [gLive, gIdle, gRevoked, gEnded].map(String).sort());
    assert.deepEqual([...(await ids(b, "select client_id as k from mcp_client"))].sort(), [cLive, cOrphanNew].sort());
    assert.ok(cOrphanOld && cOldGrant);
    const reqs = await ids(b, "select id as k from mcp_action_request");
    assert.deepEqual([...reqs].sort(), keepRequests.map(String).sort());
    assert.ok(goneRequests.every((id) => !reqs.has(String(id))));
    const audits = await ids(b, "select id as k from mcp_audit");
    assert.deepEqual([...audits].sort(), keepAudit.map(String).sort());
    assert.ok(goneAudit.every((id) => !audits.has(String(id))));

    const cleanup = events(b, "mcp_cleanup");
    assert.equal(cleanup.length, 1);
    assert.deepEqual(cleanup[0], { event: "mcp_cleanup", auth_codes: 2, device_codes: 2, tokens: 7, grants: 1, action_requests: 3, clients: 2, audit: 1 });

    const daily = events(b, "mcp_daily");
    assert.equal(daily.length, 1);
    assert.deepEqual(daily[0], {
      event: "mcp_daily",
      day: localParts(now, b.config.org.time_zone).date,
      calls: { card_transactions: 1, forecast: 3, list_alerts: 1, spend_summary: 4 },
      denied: 2,
      rate_limited: 2,
      active_grants: 1,
      admin_calls: 1,
      action_requests: 1,
    });
    assert.ok(!JSON.stringify(b.logs.filter((l) => String(l.event).startsWith("mcp_"))).includes("@"), "no person in the collector's MCP lines");

    // The same local day: no second mcp_daily; cleanup runs again and finds nothing.
    await mcpHousekeeping(opts(b, { now: ahead(now, 1000) }));
    assert.equal(events(b, "mcp_daily").length, 1);
    assert.deepEqual(events(b, "mcp_cleanup")[1], { event: "mcp_cleanup", auth_codes: 0, device_codes: 0, tokens: 0, grants: 0, action_requests: 0, clients: 0, audit: 0 });
  });

  test("action runner: two runs started together apply each request once; acknowledge writes the fixed label; one collect call for the union", async () => {
    const b = await base();
    const now = b.clock.now;
    const c = await client(b, "c-op", ago(now, DAY));
    const g = await grant(b, c, { createdAt: ago(now, DAY), expiresAt: ahead(now, 5 * DAY), lastUsedAt: ago(now, HOUR) });
    const openAlert = await alert(b, "a-open", "open");
    const closedAlert = await alert(b, "a-closed", "closed");
    // Queued through the real highwater_mcp login, as the operate tools do.
    const q = async (row: { action: "collect" | "acknowledge"; connector?: string | null; alertId?: number | null }) => {
      const r = await insertActionRequest(b.mcp, b.log, { at: ago(now, MIN), grantId: g, action: row.action, connector: row.connector ?? null, alertId: row.alertId ?? null });
      assert.ok(typeof r === "object");
      return r.id;
    };
    const ackOpen = await q({ action: "acknowledge", alertId: openAlert });
    const ackClosed = await q({ action: "acknowledge", alertId: closedAlert });
    const colA = await q({ action: "collect", connector: "openai" });
    const colB = await q({ action: "collect", connector: "openrouter" });

    const calls: (string[] | undefined)[] = [];
    const collect = async (only: string[] | undefined) => {
      calls.push(only);
      await new Promise((r) => setTimeout(r, 50));
      return GOOD;
    };
    await Promise.all([mcpHousekeeping(opts(b, { collect })), mcpHousekeeping(opts(b, { collect }))]);

    assert.equal(calls.length, 1, "one collect call across both runs");
    assert.deepEqual([...(calls[0] ?? [])].sort(), ["openai", "openrouter"]);
    const applied = events(b, "mcp_action_applied");
    assert.equal(applied.length, 4, JSON.stringify(applied));
    assert.deepEqual(
      applied.map((l) => Object.keys(l).sort().join(",")),
      Array(4).fill("action,event,id,result"),
    );

    const rows = (await b.owner.query<{ id: string; state: string; result: string; started_at: Date; finished_at: Date }>("select id, state, result, started_at, finished_at from mcp_action_request order by id")).rows;
    const by = Object.fromEntries(rows.map((r) => [Number(r.id), r]));
    assert.deepEqual([by[ackOpen].state, by[ackOpen].result], ["done", "acknowledged"]);
    assert.deepEqual([by[ackClosed].state, by[ackClosed].result], ["failed", "not_applicable"]);
    assert.deepEqual([by[colA].state, by[colA].result], ["done", "collected"]);
    assert.deepEqual([by[colB].state, by[colB].result], ["done", "collected"]);
    for (const r of rows) {
      assert.equal(r.started_at.getTime(), now.getTime());
      assert.equal(r.finished_at.getTime(), now.getTime());
    }
    const a = (await b.owner.query<{ id: string; state: string; action_by: string | null }>("select id, state, action_by from alert order by id")).rows;
    assert.deepEqual(
      a.map((x) => [Number(x.id), x.state, x.action_by]),
      [
        [openAlert, "acknowledged", `MCP grant ${g}`],
        [closedAlert, "closed", null],
      ],
    );
  });

  test("action runner: a request for every connector collects all; a failing or throwing collect fails the requests, not the run", async () => {
    const b = await base();
    const now = b.clock.now;
    const c = await client(b, "c-op2", ago(now, DAY));
    const g = await grant(b, c, { createdAt: ago(now, DAY), expiresAt: ahead(now, 5 * DAY), lastUsedAt: ago(now, HOUR) });
    const queue = async (connector: string | null) => {
      const r = await insertActionRequest(b.mcp, b.log, { at: ago(now, MIN), grantId: g, action: "collect", connector, alertId: null });
      assert.ok(typeof r === "object");
      return r.id;
    };
    const all = await queue(null);
    const one = await queue("openai");
    const calls: (string[] | undefined)[] = [];
    await mcpHousekeeping(
      opts(b, {
        collect: async (only) => {
          calls.push(only);
          return { ...GOOD, good: false };
        },
      }),
    );
    assert.deepEqual(calls, [undefined]);
    const state = async (id: number) => (await b.owner.query<{ state: string; result: string }>("select state, result from mcp_action_request where id = $1", [id])).rows[0];
    assert.deepEqual(await state(all), { state: "failed", result: "collect_failed" });
    assert.deepEqual(await state(one), { state: "failed", result: "collect_failed" });

    const again = await queue(null);
    await mcpHousekeeping(
      opts(b, {
        collect: async () => {
          throw new Error("vendor said something long and specific");
        },
      }),
    );
    assert.deepEqual(await state(again), { state: "failed", result: "collect_error" });
    assert.ok(!JSON.stringify(b.logs).includes("vendor said"), "no vendor text in the MCP lines");
  });

  test("action runner: a request stranded in `running` past the stale bound fails as `stale`; a recent running row is left to its run", async () => {
    const b = await base();
    const now = b.clock.now;
    const c = await client(b, "c-stale", ago(now, DAY));
    const g = await grant(b, c, { createdAt: ago(now, DAY), expiresAt: ahead(now, 5 * DAY), lastUsedAt: ago(now, HOUR) });
    const running = async (startedAt: Date) =>
      Number(
        (
          await b.owner.query<{ id: string }>(
            "insert into mcp_action_request (at, grant_id, action, connector, state, started_at) values ($1, $2, 'collect', null, 'running', $1) returning id",
            [startedAt, g],
          )
        ).rows[0].id,
      );
    const stale = await running(ago(now, 7 * HOUR));
    const recent = await running(ago(now, 10 * MIN));
    let collected = 0;
    await mcpHousekeeping(opts(b, { collect: async () => (collected++, GOOD) }));
    assert.equal(collected, 0, "a stale row is never re-applied");
    const row = async (id: number) =>
      (await b.owner.query<{ state: string; result: string | null; finished_at: Date | null }>("select state, result, finished_at from mcp_action_request where id = $1", [id])).rows[0];
    const s = await row(stale);
    assert.deepEqual([s.state, s.result, s.finished_at?.getTime()], ["failed", "stale", now.getTime()]);
    assert.deepEqual(await row(recent), { state: "running", result: null, finished_at: null });
    assert.deepEqual(
      events(b, "mcp_action_applied").map((l) => [l.id, l.result]),
      [[stale, "stale"]],
    );
  });

  test("action runner: requests of a grant revoked or expired after queueing are not applied", async () => {
    const b = await base();
    const now = b.clock.now;
    const c = await client(b, "c-ended", ago(now, DAY));
    const gRevoked = await grant(b, c, { createdAt: ago(now, DAY), expiresAt: ahead(now, 5 * DAY), lastUsedAt: ago(now, HOUR) });
    const gExpired = await grant(b, c, { createdAt: ago(now, DAY), expiresAt: ahead(now, 5 * DAY), lastUsedAt: ago(now, HOUR) });
    const a = await alert(b, "a-rev", "open");
    const q = async (grantId: number, action: "collect" | "acknowledge", alertId: number | null) => {
      const r = await insertActionRequest(b.mcp, b.log, { at: ago(now, MIN), grantId, action, connector: null, alertId });
      assert.ok(typeof r === "object");
      return r.id;
    };
    const ack = await q(gRevoked, "acknowledge", a);
    const col = await q(gExpired, "collect", null);
    // After queueing: one grant is revoked (refresh reuse), the other runs out.
    await b.owner.query("update mcp_grant set revoked_at = $2, revoked_reason = 'refresh_reuse' where id = $1", [gRevoked, ago(now, 30_000)]);
    await b.owner.query("update mcp_grant set expires_at = $2 where id = $1", [gExpired, ago(now, 30_000)]);
    let collected = 0;
    await mcpHousekeeping(opts(b, { collect: async () => (collected++, GOOD) }));
    assert.equal(collected, 0, "no collect for an ended grant");
    const al = (await b.owner.query<{ state: string; action_by: string | null }>("select state, action_by from alert where id = $1", [a])).rows[0];
    assert.deepEqual(al, { state: "open", action_by: null });
    const st = async (id: number) => (await b.owner.query<{ state: string; result: string }>("select state, result from mcp_action_request where id = $1", [id])).rows[0];
    assert.deepEqual(await st(ack), { state: "failed", result: "grant_ended" });
    assert.deepEqual(await st(col), { state: "failed", result: "grant_ended" });
  });

  test("action runner (real collectOnce): a grant /mcp would refuse today (idle, person not authorized, person no longer an admin) has its requests failed grant_ended, never applied", async () => {
    const b = await base();
    const now = b.clock.now;
    const c = await client(b, "c-policy", ago(now, DAY));
    const live = { createdAt: ago(now, DAY), expiresAt: ahead(now, 5 * DAY), lastUsedAt: ago(now, HOUR) };
    const gIdle = await opGrant(b, c, DEFAULT_ADMIN, { ...live, lastUsedAt: ago(now, (b.config.web.mcp.idle_grant_days + 1) * DAY) });
    const gNotAdmin = await opGrant(b, c, REGULAR, live); // authorized, but not in authorized_admins: no operate flag
    const gGone = await opGrant(b, c, "robin@example.com", live); // not in authorized_users at all
    const a = await alert(b, "a-policy", "open");
    const q = async (grantId: number, action: "collect" | "acknowledge", alertId: number | null) => {
      const r = await insertActionRequest(b.mcp, b.log, { at: ago(now, MIN), grantId, action, connector: null, alertId });
      assert.ok(typeof r === "object");
      return r.id;
    };
    const reqs = [await q(gIdle, "collect", null), await q(gNotAdmin, "collect", null), await q(gGone, "collect", null), await q(gNotAdmin, "acknowledge", a)];
    const real = realCollect(b, b.config);
    await mcpHousekeeping(opts(b, { collect: real.collect }));
    assert.equal(real.calls.length, 0, "no collect for a grant /mcp would refuse");
    const al = (await b.owner.query<{ state: string; action_by: string | null }>("select state, action_by from alert where id = $1", [a])).rows[0];
    assert.deepEqual(al, { state: "open", action_by: null });
    const rows = (await b.owner.query<{ id: string; state: string; result: string }>("select id, state, result from mcp_action_request order by id")).rows;
    assert.deepEqual(
      rows.map((r) => [Number(r.id), r.state, r.result]),
      reqs.map((id) => [id, "failed", "grant_ended"]),
    );
  });

  test("action runner (real collectOnce): after web.public_url changes, requests of a grant /mcp now refuses (wrong_resource) fail grant_ended, never applied", async () => {
    const b = await base();
    const now = b.clock.now;
    const c = await client(b, "c-moved", ago(now, DAY));
    const g = await opGrant(b, c, DEFAULT_ADMIN, { createdAt: ago(now, DAY), expiresAt: ahead(now, 5 * DAY), lastUsedAt: ago(now, HOUR) });
    const a = await alert(b, "a-moved", "open");
    const q = async (action: "collect" | "acknowledge", alertId: number | null) => {
      const r = await insertActionRequest(b.mcp, b.log, { at: ago(now, MIN), grantId: g, action, connector: null, alertId });
      assert.ok(typeof r === "object");
      return r.id;
    };
    const reqs = [await q("collect", null), await q("acknowledge", a)];
    // After queueing, the operator moves the site: the grant's resource no longer names this server's /mcp.
    const config = { ...b.config, web: { ...b.config.web, public_url: "https://moved.example.com" } };
    const real = realCollect(b, config);
    await mcpHousekeeping(opts(b, { config, collect: real.collect }));
    assert.equal(real.calls.length, 0, "no collect for a grant /mcp would refuse");
    const al = (await b.owner.query<{ state: string; action_by: string | null }>("select state, action_by from alert where id = $1", [a])).rows[0];
    assert.deepEqual(al, { state: "open", action_by: null });
    const rows = (await b.owner.query<{ id: string; state: string; result: string }>("select id, state, result from mcp_action_request order by id")).rows;
    assert.deepEqual(
      rows.map((r) => [Number(r.id), r.state, r.result]),
      reqs.map((id) => [id, "failed", "grant_ended"]),
    );
  });

  test("fractional idle_grant_days (1.5): mcp_daily logs, and active_grants uses the runner's idle bound", async () => {
    const b = await base();
    const now = b.clock.now;
    const config = { ...b.config, web: { ...b.config.web, mcp: { ...b.config.web.mcp, idle_grant_days: 1.5 } } };
    const c = await client(b, "c-frac", ago(now, 3 * DAY));
    const span = { createdAt: ago(now, 3 * DAY), expiresAt: ahead(now, 5 * DAY) };
    const gFresh = await opGrant(b, c, DEFAULT_ADMIN, { ...span, lastUsedAt: ago(now, HOUR) });
    const gNear = await opGrant(b, c, DEFAULT_ADMIN, { ...span, lastUsedAt: ago(now, 1.25 * DAY) }); // inside 1.5 days
    const gIdle = await opGrant(b, c, DEFAULT_ADMIN, { ...span, lastUsedAt: ago(now, 1.75 * DAY) }); // past 1.5 days, inside 2
    const q = async (grantId: number) => {
      const r = await insertActionRequest(b.mcp, b.log, { at: ago(now, MIN), grantId, action: "collect", connector: null, alertId: null });
      assert.ok(typeof r === "object");
      return r.id;
    };
    const reqs = [await q(gFresh), await q(gNear), await q(gIdle)];
    const real = realCollect(b, config);
    await mcpHousekeeping(opts(b, { config, collect: real.collect }));
    assert.deepEqual(events(b, "mcp_housekeeping_stage_failed"), [], "no stage fails");
    // The runner's bound: the 1.75-day grant is idle, the other two are applied.
    const st = async (id: number) => (await b.owner.query<{ result: string }>("select result from mcp_action_request where id = $1", [id])).rows[0].result;
    assert.equal(await st(reqs[2]), "grant_ended");
    assert.notEqual(await st(reqs[0]), "grant_ended");
    assert.notEqual(await st(reqs[1]), "grant_ended");
    const daily = events(b, "mcp_daily");
    assert.equal(daily.length, 1, "mcp_daily logged");
    assert.equal(daily[0].active_grants, 2, "active_grants counts exactly the grants the runner treats as live");
  });

  test("action runner (real collectOnce): a request for a push-only connector, or one disabled after queueing, is never stored done/collected", async () => {
    const b = await base({ yaml: CC_YAML });
    const now = b.clock.now;
    assert.ok(b.config.connectors.some((k) => k.id === "claude-code" && k.enabled), "the config has an enabled push-only connector");
    const c = await client(b, "c-cc", ago(now, DAY));
    const g = await opGrant(b, c, DEFAULT_ADMIN, { createdAt: ago(now, DAY), expiresAt: ahead(now, 5 * DAY), lastUsedAt: ago(now, HOUR) });
    // An earlier good run of another connector (the normal state of a live install): collect's `good` is then true.
    await b.owner.query("insert into collector_run (connector, started_at, finished_at, ok) values ('cards', $1, $1, true)", [ago(now, HOUR)]);
    const q = async (connector: string) => {
      const r = await insertActionRequest(b.mcp, b.log, { at: ago(now, MIN), grantId: g, action: "collect", connector, alertId: null });
      assert.ok(typeof r === "object");
      return r.id;
    };
    const pushOnly = await q("claude-code");
    const disabledSince = await q("ci");
    // After queueing, ci is disabled in the config the collector runs with.
    const config = { ...b.config, connectors: b.config.connectors.map((k) => (k.id === "ci" ? { ...k, enabled: false } : k)) };
    const real = realCollect(b, config);
    await mcpHousekeeping(opts(b, { config, collect: real.collect }));
    assert.equal(real.fetches.length, 0, "nothing was read");
    const st = async (id: number) => (await b.owner.query<{ state: string; result: string }>("select state, result from mcp_action_request where id = $1", [id])).rows[0];
    assert.deepEqual(await st(pushOnly), { state: "failed", result: "not_applicable" });
    assert.deepEqual(await st(disabledSince), { state: "failed", result: "not_applicable" });
  });

  test("action runner: acknowledging an alert a person already acknowledged keeps their action_by and action_on", async () => {
    const b = await base();
    const now = b.clock.now;
    const c = await client(b, "c-ack", ago(now, DAY));
    const g = await grant(b, c, { createdAt: ago(now, DAY), expiresAt: ahead(now, 5 * DAY), lastUsedAt: ago(now, HOUR) });
    const a = await alert(b, "a-acked", "open");
    await b.owner.query("update alert set state = 'acknowledged', action_by = 'avery@example.com', action_on = '2026-12-02' where id = $1", [a]);
    const r = await insertActionRequest(b.mcp, b.log, { at: ago(now, MIN), grantId: g, action: "acknowledge", connector: null, alertId: a });
    assert.ok(typeof r === "object");
    await mcpHousekeeping(opts(b));
    const al = (await b.owner.query<{ state: string; action_by: string | null; on: string }>("select state, action_by, action_on::text as on from alert where id = $1", [a])).rows[0];
    assert.deepEqual(al, { state: "acknowledged", action_by: "avery@example.com", on: "2026-12-02" });
    const st = (await b.owner.query<{ state: string; result: string }>("select state, result from mcp_action_request where id = $1", [r.id])).rows[0];
    assert.deepEqual(st, { state: "failed", result: "not_applicable" });
  });

  test("mcp_daily: a call whose release failed (first row plus a follow-up row, same call_id) counts once", async () => {
    const b = await base();
    const now = b.clock.now;
    const row = async (callId: string, tool: string, outcome: string, admin: boolean, delivered: boolean) =>
      b.owner.query(
        "insert into mcp_audit (call_id, at, grant_id, client_id, person, tool, outcome, admin, ran, delivered, ms) values ($1, $2, 1, 'c', 'avery@example.com', $3, $4, $5, true, $6, 5)",
        [callId, ago(now, HOUR), tool, outcome, admin, delivered],
      );
    // Three distinct calls; a follow-up row reuses its call's id.
    const [normal, released, denied] = [randomUUID(), randomUUID(), randomUUID()];
    // A normal admin call.
    await row(normal, "spend_summary", "ok", true, true);
    // An admin call that ran ok, then its release failed: the follow-up row keeps tool and admin, outcome error.
    await row(released, "spend_summary", "ok", true, true);
    await row(released, "spend_summary", "error", true, false);
    // A denied call whose release failed.
    await row(denied, "forecast", "denied_scope", false, true);
    await row(denied, "forecast", "error", false, false);
    await mcpHousekeeping(opts(b));
    const daily = events(b, "mcp_daily");
    assert.equal(daily.length, 1);
    assert.deepEqual(daily[0].calls, { forecast: 1, spend_summary: 2 }, "one call per call_id, not one per row");
    assert.equal(daily[0].admin_calls, 2, "admin calls counted per call_id");
    assert.equal(daily[0].denied, 1);
    assert.equal(daily[0].rate_limited, 0);
  });

  test("mcp_daily: a failing count query leaves no marker, so the next run that day still logs the line", async () => {
    const b = await base();
    const now = b.clock.now;
    const day = localParts(now, b.config.org.time_zone).date;
    // An idle bound so large the active-grants count overflows the timestamp range (a real Postgres error).
    const broken = { ...b.config, web: { ...b.config.web, mcp: { ...b.config.web.mcp, idle_grant_days: 2_147_483_647 } } };
    await mcpHousekeeping(opts(b, { config: broken })).catch(() => undefined);
    assert.equal(events(b, "mcp_daily").length, 0);
    const marker = async () => (await b.owner.query("select 1 from marker where name = $1", [`mcp_daily:${day}`])).rows.length;
    assert.equal(await marker(), 0, "no marker for a day whose line was not logged");
    await mcpHousekeeping(opts(b, { now: ahead(now, 1000) }));
    assert.equal(events(b, "mcp_daily").length, 1);
    assert.equal(await marker(), 1);
  });

  test("stages are isolated: a failing runner and a failing cleanup still let mcp_daily run; failures log stage and code only", async () => {
    const b = await base();
    const now = b.clock.now;
    const c = await client(b, "c-iso", ago(now, DAY));
    const g = await grant(b, c, { createdAt: ago(now, DAY), expiresAt: ahead(now, 5 * DAY), lastUsedAt: ago(now, HOUR) });
    const r = await insertActionRequest(b.mcp, b.log, { at: ago(now, MIN), grantId: g, action: "collect", connector: null, alertId: null });
    assert.ok(typeof r === "object");
    await authCode(b, c, ago(now, 1000));
    await b.owner.query("create function hw_test_boom() returns trigger language plpgsql as $$ begin raise exception 'boom for avery@example.com'; end $$");
    await b.owner.query("create trigger hw_test_boom_req before update on mcp_action_request for each row execute function hw_test_boom()");
    await b.owner.query("create trigger hw_test_boom_code before delete on mcp_auth_code for each row execute function hw_test_boom()");
    await mcpHousekeeping(opts(b)).catch(() => undefined);
    assert.equal(events(b, "mcp_cleanup").length, 0, "cleanup failed and rolled back");
    assert.equal(events(b, "mcp_daily").length, 1, "mcp_daily still ran");
    const failed = events(b, "mcp_housekeeping_stage_failed");
    assert.deepEqual(
      failed.map((l) => [l.stage, l.code]),
      [
        ["actions", "P0001"],
        ["cleanup", "P0001"],
      ],
    );
    assert.ok(!JSON.stringify(b.logs).includes("boom"), "no raw error text in the logs");
  });

  test("refresh reuse after cleanup: a used refresh token past its own expiry survives cleanup while the grant lives, so its replay revokes the grant", async () => {
    const b = await base({ mcp: { refresh_days: 1 } });
    const t: McpTarget = await mountGated(b, [oauthRoutes({ config: b.config, mcpDb: b.mcp, log: b.log, now: b.now, sealer: b.sealer, cloudflareOn: false })]);
    open.splice(0, open.length, t);
    const got = await oauthOnly(t);
    const r1 = String(got.tokens.refresh_token);
    const refresh = (rt: string) => rawToken(t, { grant_type: "refresh_token", refresh_token: rt, client_id: got.clientId, resource: `${t.publicUrl}/mcp` });

    b.clock.advance(12 * HOUR);
    const second = await refresh(r1);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const r2 = String(second.body.refresh_token);

    // Past R1's own expires_at (1 day after issue); the grant (7 days, idle 3) still lives; R2 is live and unused.
    b.clock.advance(18 * HOUR);
    await mcpHousekeeping(opts(b, { now: b.clock.now }));

    const replay = await refresh(r1);
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error, "invalid_grant");
    const g = (await b.owner.query<{ revoked_at: Date | null; revoked_reason: string | null }>("select revoked_at, revoked_reason from mcp_grant")).rows;
    const lastFail = events(b, "mcp_auth_failed").at(-1)?.reason;
    assert.equal(events(b, "mcp_refresh_reuse").length, 1, `replay was not reuse: mcp_auth_failed reason ${String(lastFail)}, grant revoked_at ${String(g[0]?.revoked_at)}`);
    const kept = await b.owner.query<{ used_at: Date | null; expires_at: Date }>("select used_at, expires_at from mcp_token where hash = $1", [hashToken(r1)]);
    assert.equal(kept.rows.length, 1, "the used refresh token R1 is kept");
    assert.ok(kept.rows[0].used_at && kept.rows[0].expires_at.getTime() < b.clock.now.getTime());
    assert.equal(g.length, 1);
    assert.equal(g[0].revoked_reason, "refresh_reuse");
    assert.equal(g[0].revoked_at?.getTime(), b.clock.now.getTime());

    // The new chain is dead too: R2's next use fails with "revoked".
    const next = await refresh(r2);
    assert.equal(next.status, 400);
    assert.equal(events(b, "mcp_auth_failed").at(-1)?.reason, "revoked");
  });
});
