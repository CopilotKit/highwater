/**
 * The device authorization grant on the real surface: real Postgres 18 (highwater_mcp), the real login gate over real
 * HTTP (mountGated), the owner's approval on /oauth/device with a signed-in cookie while the bot polls. Spec section 12
 * rows: device grant; device poll client binding.
 */
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { oauthRoutes } from "../src/mcp/oauth.ts";
import { consentForm, DEFAULT_ADMIN, deviceFlow, mcpBase, mountGated, postConsent, rawToken, REGULAR, signInAs, type McpBaseOptions, type McpTarget } from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;
const open: McpTarget[] = [];
after(async () => {
  for (const t of open.splice(0)) await t.close();
});

async function target(o: Partial<McpBaseOptions> = {}): Promise<McpTarget> {
  for (const t of open.splice(0)) await t.close();
  const base = await mcpBase({ dbUrl: DB ?? "", ...o });
  const t = await mountGated(base, [oauthRoutes({ config: base.config, mcpDb: base.mcp, log: base.log, now: base.now, sealer: base.sealer, cloudflareOn: false })]);
  open.push(t);
  return t;
}

const reasons = (t: McpTarget) => t.base.logs.filter((l) => l.event === "mcp_auth_failed").map((l) => l.reason);
const deviceState = async (t: McpTarget, userCode: string) => {
  const r = await t.base.owner.query<{ approved_at: Date | null; denied_at: Date | null }>("select approved_at, denied_at from mcp_device_code where user_code = $1", [userCode]);
  const row = r.rows[0];
  return row.approved_at ? "approved" : row.denied_at ? "denied" : "pending";
};
const grantCount = async (t: McpTarget) => (await t.base.owner.query<{ n: number }>("select count(*)::int as n from mcp_grant")).rows[0].n;

describe("MCP device grant (real Postgres, real gate)", { skip: !DB ? "TEST_DATABASE_URL not set" : false }, () => {
  test("device grant: pending, slow_down, approval on /oauth/device, then tokens and a grant", async () => {
    const t = await target();
    const d = await deviceFlow(t);
    assert.match(d.userCode, /^[A-Z]{4}-[A-Z]{4}$/);
    const pending = await d.poll();
    assert.equal(pending.status, 400);
    assert.equal(pending.body.error, "authorization_pending");
    assert.equal((await d.poll()).body.error, "slow_down");
    t.base.clock.advance(6_000);
    assert.equal((await d.poll()).body.error, "authorization_pending");
    const page = await d.open(DEFAULT_ADMIN);
    assert.equal(page.status, 200);
    assert.deepEqual(consentForm(page.html).boxes, ["highwater:read"]);
    assert.ok(page.html.includes("Headless bot") && page.html.includes("not verified"));
    const decided = await d.decide({ as: DEFAULT_ADMIN });
    assert.equal(decided.status, 200);
    t.base.clock.advance(6_000);
    const done = await d.poll();
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.match(String(done.body.access_token), /^hwat_/);
    assert.match(String(done.body.refresh_token), /^hwrt_/);
    const g = await t.base.owner.query("select person, domain, scopes, client_id from mcp_grant");
    assert.deepEqual(g.rows, [{ person: DEFAULT_ADMIN, domain: "example.com", scopes: ["highwater:read"], client_id: d.clientId }]);
    assert.equal(t.base.logs.filter((l) => l.event === "mcp_device_authorize").length, 1);
    // Used: another poll is invalid_grant bad_code; the bot refreshes on its own.
    t.base.clock.advance(6_000);
    assert.equal((await d.poll()).body.error, "invalid_grant");
    assert.equal(reasons(t).at(-1), "bad_code");
    const refreshed = await rawToken(t, { grant_type: "refresh_token", refresh_token: String(done.body.refresh_token), client_id: d.clientId });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  });

  test("denied gives access_denied and expired gives expired_token, never a token", async () => {
    const t = await target();
    const denied = await deviceFlow(t);
    assert.equal((await denied.decide({ decision: "deny" })).status, 200);
    assert.equal((await denied.poll()).body.error, "access_denied");
    const late = await deviceFlow(t);
    t.base.clock.advance(11 * 60_000);
    assert.equal((await late.poll()).body.error, "expired_token");
    assert.equal((await late.open()).status, 400, "an expired code is not shown for approval");
    assert.equal(await grantCount(t), 0);
  });

  test("device poll client binding: another client's poll is invalid_grant wrong_client and changes nothing; the owner's poll gets the token", async () => {
    const t = await target();
    const a = await deviceFlow(t);
    const b = await deviceFlow(t);
    // Unapproved, B polling A's code: wrong_client, never pending.
    assert.equal((await a.poll(b.clientId)).body.error, "invalid_grant");
    assert.equal(reasons(t).at(-1), "wrong_client");
    await a.decide();
    const stolen = await a.poll(b.clientId);
    assert.equal(stolen.status, 400);
    assert.equal(stolen.body.error, "invalid_grant");
    assert.equal(reasons(t).at(-1), "wrong_client");
    assert.equal(await grantCount(t), 0, "no grant for the wrong client");
    const ok = await a.poll();
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(await grantCount(t), 1);
  });

  test("two concurrent polls after approval give exactly one grant", async () => {
    const t = await target();
    const d = await deviceFlow(t);
    await d.decide();
    const both = await Promise.all([d.poll(), d.poll()]);
    assert.deepEqual(both.map((x) => x.status).sort(), [200, 400]);
    assert.equal(both.find((x) => x.status === 400)?.body.error, "invalid_grant");
    assert.equal(await grantCount(t), 1);
  });

  test("scope rules: a regular person cannot approve admin scopes; device_authorization checks client, resource and scope first", async () => {
    const t = await target();
    const d = await deviceFlow(t, { scopes: ["highwater:read", "highwater:admin"] });
    const page = await d.open(REGULAR);
    assert.equal(page.status, 400);
    assert.match(page.html, /invalid_scope/);
    // A GET changes nothing (a safe method, and a link from another site can make one): the code stays pending.
    assert.equal(await deviceState(t, d.userCode), "pending");
    assert.equal((await d.poll()).body.error, "authorization_pending");
    const adminPage = await d.open(DEFAULT_ADMIN);
    assert.equal(adminPage.status, 200, "an admin can still approve the code a regular person opened");
    assert.deepEqual(consentForm(adminPage.html).boxes, ["highwater:read", "highwater:admin"]);
    assert.deepEqual(consentForm(adminPage.html).ticked, ["highwater:read"]);
    const resource = `${t.publicUrl}/mcp`;
    const path = { path: "/oauth/device_authorization" };
    assert.equal((await rawToken(t, { client_id: "hwc_unknown", resource }, path)).body.error, "invalid_client");
    assert.equal((await rawToken(t, { client_id: d.clientId, resource: "https://other.example.com/mcp" }, path)).body.error, "invalid_target");
    assert.equal((await rawToken(t, { client_id: d.clientId, resource, scope: "highwater:bogus" }, path)).body.error, "invalid_scope");
    t.base.config.web.mcp.admin_scope_grantable = false;
    assert.equal((await rawToken(t, { client_id: d.clientId, resource, scope: "highwater:operate" }, path)).body.error, "invalid_scope");
  });

  test("device consent nonce: another person, a changed user code or a past-TTL nonce is refused and approves nothing", async () => {
    const t = await target();
    const a = await deviceFlow(t);
    const b = await deviceFlow(t, { clientId: a.clientId });
    const tab = await a.open(DEFAULT_ADMIN);
    assert.equal(tab.status, 200);
    const badNonce = () => t.base.logs.filter((l) => l.event === "mcp_consent" && l.outcome === "bad_nonce");
    const post = (cookie: string, fields: Record<string, string>) => {
      const body = new URLSearchParams(fields);
      body.append("scope_ok", "highwater:read");
      body.set("decision", "approve");
      return fetch(`${t.url}/oauth/device`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body });
    };
    // Another person posts the admin's page (the nonce is bound to the person who opened it).
    const regular = await signInAs(t, REGULAR);
    const other = await postConsent(t, regular, tab.html);
    assert.equal(other.status, 400);
    assert.match(await other.text(), /not made for you/);
    // The admin's own nonce for code A, sent with code B.
    const hidden = consentForm(tab.html).hidden;
    const swapped = await post(tab.cookie, { ...hidden, user_code: b.userCode });
    assert.equal(swapped.status, 400);
    assert.match(await swapped.text(), /not made for you/);
    // A nonce for exactly these fields, past its TTL.
    const stale = await t.base.sealer.seal({ f: { person: DEFAULT_ADMIN, user_code: a.userCode, client_id: a.clientId, scope: "highwater:read" } }, "consent", 0);
    const expired = await post(tab.cookie, { user_code: a.userCode, nonce: stale });
    assert.equal(expired.status, 400);
    assert.deepEqual(badNonce().map((l) => l.detail), ["mismatch", "mismatch", "ERR_JWT_EXPIRED"]);
    assert.equal(await deviceState(t, a.userCode), "pending");
    assert.equal(await deviceState(t, b.userCode), "pending");
    assert.equal(await grantCount(t), 0);
    // The real page still works afterwards.
    assert.equal((await postConsent(t, tab.cookie, tab.html)).status, 200);
    assert.equal(await deviceState(t, a.userCode), "approved");
  });

  test("the device consent page shows the user code, so the person can match it to the device (RFC 8628 section 5.4)", async () => {
    const t = await target();
    const d = await deviceFlow(t);
    const page = await d.open(DEFAULT_ADMIN);
    assert.equal(page.status, 200);
    const visible = page.html.replace(/<input type="hidden"[^>]*>/g, "");
    assert.ok(visible.includes(d.userCode), `the visible page shows ${d.userCode}`);
  });

  test("deny in tab B after tab A approved: tab B says no longer pending and logs stale, and the bot still gets its token", async () => {
    const t = await target();
    const d = await deviceFlow(t);
    const tabA = await d.open(DEFAULT_ADMIN);
    const tabB = await d.open(DEFAULT_ADMIN);
    assert.equal(tabA.status, 200);
    assert.equal(tabB.status, 200);
    // Hold the row so both POSTs read it as pending, then queue A's update ahead of B's (row locks are granted in order).
    const holder = await t.base.owner.connect();
    const blocked = async (n: number) => {
      for (let i = 0; i < 200; i++) {
        const r = await t.base.owner.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
        if (r.rows[0].n >= n) return;
        await new Promise((ok) => setTimeout(ok, 10));
      }
      assert.fail(`expected ${n} blocked statements`);
    };
    let approve: Promise<Response>;
    let deny: Promise<Response>;
    try {
      await holder.query("begin");
      await holder.query("select 1 from mcp_device_code where user_code = $1 for update", [d.userCode]);
      approve = postConsent(t, tabA.cookie, tabA.html, { decision: "approve" });
      await blocked(1);
      deny = postConsent(t, tabB.cookie, tabB.html, { decision: "deny" });
      await blocked(2);
      await holder.query("commit");
    } finally {
      holder.release();
    }
    const a = await approve;
    const b = await deny;
    assert.equal(a.status, 200);
    const bHtml = await b.text();
    assert.equal(b.status, 400, bHtml);
    assert.match(bHtml, /no longer pending/);
    // A's update commits first, but the two requests run on separate connections, so their log lines can land in either
    // order. Which one won is checked on the row itself.
    const outcomes = t.base.logs.filter((l) => l.event === "mcp_consent").map((l) => l.outcome);
    assert.deepEqual([...outcomes].sort(), ["approved", "stale"]);
    assert.equal(await deviceState(t, d.userCode), "approved");
    const ok = await d.poll();
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });
});
