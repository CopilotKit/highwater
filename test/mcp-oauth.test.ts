/**
 * The MCP OAuth server on the real surface: real Postgres 18 with the highwater_mcp login, the real login gate over
 * real HTTP (mountGated), and the official SDK client's auth() for the full flow (discovery, registration, sign-in,
 * consent, code exchange). Every token-endpoint error is asserted with rawToken (the SDK re-runs the flow on
 * invalid_grant). Spec section 12 rows: registration interop, code exchange binding, refresh client binding, refresh
 * reuse, token kind (refresh half), single use under concurrency, admin path is gated (authorize part), revocation
 * (/oauth/revoke), grant reason order (refresh half), policy re-check (refresh half); spec section 9 per-IP limits.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { after, describe, test } from "node:test";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { signNonce } from "../src/mcp/nonce.ts";
import { oauthRoutes, OAUTH_IP_LIMITS, type OAuthLimitName } from "../src/mcp/oauth.ts";
import {
  consentForm,
  DEFAULT_ADMIN,
  deviceFlow,
  mcpBase,
  mountGated,
  oauthOnly,
  postConsent,
  rawToken,
  registerClient,
  REGULAR,
  signInAs,
  TEST_REDIRECT,
  TestOAuthProvider,
  type Handlers,
  type McpBaseOptions,
  type McpTarget,
} from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;
const DAY = 24 * 60 * 60_000;
const open: McpTarget[] = [];
after(async () => {
  for (const t of open.splice(0)) await t.close();
});

async function target(o: Partial<McpBaseOptions> & { limits?: Partial<Record<OAuthLimitName, number>> } = {}): Promise<McpTarget> {
  for (const t of open.splice(0)) await t.close();
  const base = await mcpBase({ dbUrl: DB ?? "", ...o });
  const t = await mountGated(base, [oauthRoutes({ config: base.config, mcpDb: base.mcp, log: base.log, now: base.now, sealer: base.sealer, cloudflareOn: false, ...(o.limits ? { limits: o.limits } : {}) })]);
  open.push(t);
  return t;
}

const reasons = (t: McpTarget) => t.base.logs.filter((l) => l.event === "mcp_auth_failed").map((l) => l.reason);
const events = (t: McpTarget, event: string) => t.base.logs.filter((l) => l.event === event);
const grants = async (t: McpTarget) =>
  (await t.base.owner.query<{ id: string; client_id: string; person: string; scopes: string[]; revoked_reason: string | null }>("select id, client_id, person, scopes, revoked_reason from mcp_grant order by id")).rows;

/** POST `parts` as separate HTTP chunks with a pause between them, so the server reads them as separate chunks. */
function postInChunks(url: string, parts: Buffer[], headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers: { ...headers, "transfer-encoding": "chunked" } }, (res) => {
      const bufs: Buffer[] = [];
      res.on("data", (d: Buffer) => bufs.push(d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(bufs).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.setNoDelay(true);
    const send = (i: number) => {
      if (i === parts.length - 1) {
        req.end(parts[i]);
        return;
      }
      req.write(parts[i]);
      setTimeout(() => send(i + 1), 100);
    };
    send(0);
  });
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizeUrl(t: McpTarget, clientId: string, over: Record<string, string | null> = {}): string {
  const u = new URL(`${t.url}/oauth/authorize`);
  const p: Record<string, string | null> = { response_type: "code", client_id: clientId, redirect_uri: TEST_REDIRECT, code_challenge: pkce().challenge, code_challenge_method: "S256", resource: `${t.publicUrl}/mcp`, state: "s1", scope: "highwater:read", ...over };
  for (const [k, v] of Object.entries(p)) if (v != null) u.searchParams.set(k, v);
  return u.toString();
}

/** A code from the real consent walk (the SDK's first auth() call), not yet exchanged. */
async function codeFor(t: McpTarget, as = DEFAULT_ADMIN) {
  const cookie = await signInAs(t, as);
  const provider = new TestOAuthProvider(t, cookie, {});
  assert.equal(await auth(provider, { serverUrl: `${t.publicUrl}/mcp`, scope: "highwater:read" }), "REDIRECT");
  const info = provider.clientInformation();
  assert.ok(provider.code && info);
  return { code: provider.code, verifier: provider.codeVerifier(), clientId: info.client_id };
}

const exchange = (t: McpTarget, c: { code: string; verifier: string; clientId: string }, over: Record<string, string> = {}) =>
  rawToken(t, { grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, client_id: c.clientId, redirect_uri: TEST_REDIRECT, resource: `${t.publicUrl}/mcp`, ...over });

const refreshWith = (t: McpTarget, refreshToken: string, clientId: string) => rawToken(t, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource: `${t.publicUrl}/mcp` });

describe("MCP OAuth server (real Postgres, real gate, SDK client)", { skip: !DB ? "TEST_DATABASE_URL not set" : false }, () => {
  test("metadata: both protected-resource paths, and the authorization server document", async () => {
    const t = await target();
    const a = await (await fetch(`${t.url}/.well-known/oauth-protected-resource`)).json();
    const b = await (await fetch(`${t.url}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.deepEqual(a, b);
    assert.equal(a.resource, `${t.publicUrl}/mcp`);
    assert.deepEqual(a.authorization_servers, [t.publicUrl]);
    const m = await (await fetch(`${t.url}/.well-known/oauth-authorization-server`)).json();
    assert.deepEqual(m.scopes_supported, ["highwater:read", "highwater:admin", "highwater:operate"]);
    assert.deepEqual(m.token_endpoint_auth_methods_supported, ["none", "client_secret_basic", "client_secret_post"]);
    assert.deepEqual(m.code_challenge_methods_supported, ["S256"]);
  });

  test("registration interop: client_secret_post is echoed with a secret, the flow completes, offline_access is ignored, bogus is invalid_scope", async () => {
    const t = await target({ mcp: { redirect_hosts: ["claude.example.com"] } });
    const reg = await registerClient(t, { token_endpoint_auth_method: "client_secret_post" });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    assert.equal(reg.body.token_endpoint_auth_method, "client_secret_post");
    assert.match(String(reg.body.client_secret), /^[A-Za-z0-9_-]{43}$/);
    const other = await registerClient(t, { token_endpoint_auth_method: "private_key_jwt" });
    assert.equal(other.body.token_endpoint_auth_method, "none");
    // The secret is never stored.
    const stored = await t.base.owner.query("select * from mcp_client where client_id = $1", [reg.body.client_id]);
    assert.ok(!JSON.stringify(stored.rows).includes(String(reg.body.client_secret)));
    // Redirect policy: loopback or an allowed https host only.
    assert.equal((await registerClient(t, { redirect_uris: ["https://claude.example.com/cb"] })).status, 201);
    assert.equal((await registerClient(t, { redirect_uris: ["https://elsewhere.example.net/cb"] })).status, 400);
    assert.equal((await registerClient(t, { redirect_uris: ["http://example.net/cb"] })).status, 400);
    assert.equal((await registerClient(t, { client_name: "x".repeat(65) })).status, 400);

    // The SDK flow with the secret sent in the body (ignored) and PKCE, asking for read plus offline_access.
    const got = await oauthOnly(t, { clientMetadata: { token_endpoint_auth_method: "client_secret_post" }, scopes: ["highwater:read", "offline_access"] });
    assert.match(String(got.tokens.access_token), /^hwat_/);
    assert.match(String(got.tokens.refresh_token), /^hwrt_/);
    const g = await grants(t);
    assert.equal(g.length, 1);
    assert.deepEqual(g[0].scopes, ["highwater:read"]);
    assert.equal(g[0].person, DEFAULT_ADMIN);

    // highwater:bogus is still invalid_scope (a redirect with the error, never a consent page).
    const cookie = await signInAs(t, DEFAULT_ADMIN);
    const bogus = await fetch(authorizeUrl(t, got.clientId, { scope: "highwater:read highwater:bogus" }), { redirect: "manual", headers: { cookie } });
    assert.equal(bogus.status, 302);
    assert.equal(new URL(bogus.headers.get("location") ?? "").searchParams.get("error"), "invalid_scope");
  });

  test("registered grant_types are stored and enforced: a grant the client did not register is unauthorized_client", async () => {
    const t = await target();
    const resource = `${t.publicUrl}/mcp`;
    const deviceGrant = "urn:ietf:params:oauth:grant-type:device_code";
    const web = await registerClient(t, { grant_types: ["authorization_code", "refresh_token"] });
    assert.equal(web.status, 201, JSON.stringify(web.body));
    const webId = String(web.body.client_id);
    const headless = await registerClient(t, { redirect_uris: [], grant_types: [deviceGrant] });
    assert.equal(headless.status, 201, JSON.stringify(headless.body));
    const headlessId = String(headless.body.client_id);
    // No grant_types given: authorization_code and refresh_token, as before.
    const plain = await registerClient(t);
    assert.deepEqual(plain.body.grant_types, ["authorization_code", "refresh_token"]);

    // Stored as registered.
    const stored = await t.base.owner.query<{ client_id: string; grant_types: string[] }>("select client_id, grant_types from mcp_client where client_id = any($1)", [[webId, headlessId]]);
    const byId = Object.fromEntries(stored.rows.map((r) => [r.client_id, r.grant_types]));
    assert.deepEqual(byId[webId], ["authorization_code", "refresh_token"]);
    assert.deepEqual(byId[headlessId], [deviceGrant]);

    // The authorization_code client cannot start or poll the device grant.
    const start = await rawToken(t, { client_id: webId, resource, scope: "highwater:read" }, { path: "/oauth/device_authorization" });
    assert.equal(start.status, 400, JSON.stringify(start.body));
    assert.equal(start.body.error, "unauthorized_client");
    const poll = await rawToken(t, { grant_type: deviceGrant, device_code: "x".repeat(43), client_id: webId });
    assert.equal(poll.status, 400, JSON.stringify(poll.body));
    assert.equal(poll.body.error, "unauthorized_client");

    // The device-only client cannot use the code grant. It may refresh (every grant gets a refresh token), so an unknown
    // refresh token is invalid_grant, not unauthorized_client.
    const refreshed = await refreshWith(t, "hwrt_unknown", headlessId);
    assert.equal(refreshed.status, 400, JSON.stringify(refreshed.body));
    assert.equal(refreshed.body.error, "invalid_grant");
    const coded = await rawToken(t, { grant_type: "authorization_code", code: "nope", code_verifier: "v".repeat(43), client_id: headlessId, redirect_uri: TEST_REDIRECT, resource });
    assert.equal(coded.status, 400, JSON.stringify(coded.body));
    assert.equal(coded.body.error, "unauthorized_client");

    // A registered grant still gets past the check: the device client starts its grant.
    const ok = await rawToken(t, { client_id: headlessId, resource, scope: "highwater:read" }, { path: "/oauth/device_authorization" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  test("a device-only client (no refresh_token registered) can use the refresh token it was given", async () => {
    const t = await target();
    const deviceGrant = "urn:ietf:params:oauth:grant-type:device_code";
    const reg = await registerClient(t, { client_name: "Device only", redirect_uris: [], grant_types: [deviceGrant] });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const clientId = String(reg.body.client_id);
    const flow = await deviceFlow(t, { clientId });
    assert.equal((await flow.decide()).status, 200);
    const issued = await flow.poll();
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    assert.match(String(issued.body.refresh_token), /^hwrt_/);
    const refreshed = await refreshWith(t, String(issued.body.refresh_token), clientId);
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.match(String(refreshed.body.access_token), /^hwat_/);
    assert.match(String(refreshed.body.refresh_token), /^hwrt_/);
  });

  test("a redirect host removed from web.mcp.redirect_hosts gets the Unknown redirect page at authorize (GET and POST)", async () => {
    const t = await target({ mcp: { redirect_hosts: ["claude.example.com"] } });
    const redirect = "https://claude.example.com/cb";
    const reg = await registerClient(t, { redirect_uris: [redirect] });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const clientId = String(reg.body.client_id);
    const cookie = await signInAs(t, DEFAULT_ADMIN);
    // While listed: the consent page.
    const page = await fetch(authorizeUrl(t, clientId, { redirect_uri: redirect }), { redirect: "manual", headers: { cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    // The operator removes the host: neither the GET nor the consent POST may send a code there.
    t.base.config.web.mcp.redirect_hosts = [];
    const get = await fetch(authorizeUrl(t, clientId, { redirect_uri: redirect }), { redirect: "manual", headers: { cookie } });
    assert.equal(get.status, 400);
    assert.equal(get.headers.get("location"), null);
    assert.match(await get.text(), /Unknown redirect/);
    const post = await postConsent(t, cookie, html);
    assert.equal(post.status, 400);
    assert.equal(post.headers.get("location"), null);
    assert.match(await post.text(), /Unknown redirect/);
    const codes = await t.base.owner.query<{ n: number }>("select count(*)::int as n from mcp_auth_code");
    assert.equal(codes.rows[0].n, 0);
  });

  test("registered_ip_hash is keyed: not the bare sha256 of the address, and the same for two clients from one address", async () => {
    const t = await target();
    const a = await registerClient(t);
    const b = await registerClient(t);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    const rows = (await t.base.owner.query<{ h: string }>("select registered_ip_hash as h from mcp_client where client_id = any($1)", [[a.body.client_id, b.body.client_id]])).rows;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].h, rows[1].h, "one address, one hash (the per-IP cap counts it)");
    for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      assert.notEqual(rows[0].h, createHash("sha256").update(`mcp-client-ip:${ip}`).digest("hex"), ip);
    }
  });

  test("consent POST tampering is refused and writes no authorization code", async () => {
    const t = await target();
    const other = "http://127.0.0.1:53683/callback";
    const reg = await registerClient(t, { redirect_uris: [TEST_REDIRECT, other] });
    const clientId = String(reg.body.client_id);
    const admin = await signInAs(t, DEFAULT_ADMIN);
    const regular = await signInAs(t, REGULAR);
    const page = await fetch(authorizeUrl(t, clientId), { headers: { cookie: admin } });
    assert.equal(page.status, 200);
    const form = consentForm(await page.text());
    const post = (cookie: string, over: Record<string, string>) => {
      const body = new URLSearchParams({ ...form.hidden, ...over });
      body.append("scope_ok", "highwater:read");
      body.set("decision", "approve");
      return fetch(`${t.url}/oauth/authorize`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body });
    };
    const expired = await signNonce(
      t.base.sealer,
      { person: DEFAULT_ADMIN, client_id: clientId, redirect_uri: TEST_REDIRECT, code_challenge: form.hidden.code_challenge, resource: form.hidden.resource, scope: form.hidden.scope, state: form.hidden.state },
      0,
    );
    const cases: [string, string, Record<string, string>][] = [
      ["another person's session", regular, {}],
      ["widened scope", admin, { scope: "highwater:read highwater:admin" }],
      ["changed redirect", admin, { redirect_uri: other }],
      ["changed challenge", admin, { code_challenge: pkce().challenge }],
      ["changed state", admin, { state: "s2" }],
      ["nonce past its TTL", admin, { nonce: expired }],
    ];
    for (const [name, cookie, over] of cases) {
      const r = await post(cookie, over);
      assert.equal(r.status, 400, name);
      assert.equal(r.headers.get("location"), null, name);
      assert.match(await r.text(), /Consent expired/, name);
    }
    const codes = async () => (await t.base.owner.query<{ n: number }>("select count(*)::int as n from mcp_auth_code")).rows[0].n;
    assert.equal(await codes(), 0);
    // The untouched form still works (the cases above failed for their tampering, not for the harness).
    const ok = await post(admin, {});
    assert.equal(ok.status, 302);
    assert.ok(new URL(ok.headers.get("location") ?? "").searchParams.get("code"));
    assert.equal(await codes(), 1);
  });

  test("harness: an admin with admin_scope_grantable gets highwater:admin and highwater:operate on the grant", async () => {
    const t = await target();
    const got = await oauthOnly(t, { as: DEFAULT_ADMIN, scopes: ["highwater:read", "highwater:admin", "highwater:operate"] });
    assert.deepEqual(consentForm(got.provider.consentHtml).ticked, ["highwater:read"], "admin and operate are never pre-checked");
    const g = await grants(t);
    assert.deepEqual([...g[0].scopes].sort(), ["highwater:admin", "highwater:operate", "highwater:read"]);
    assert.equal(got.tokens.scope, "highwater:read highwater:admin highwater:operate");
  });

  test("admin path is gated at authorize: a regular person, and the admin while not grantable, get invalid_scope", async () => {
    const t = await target();
    const reg = await registerClient(t);
    const clientId = String(reg.body.client_id);
    const regular = await signInAs(t, REGULAR);
    for (const scope of ["highwater:admin", "highwater:read highwater:operate"]) {
      const r = await fetch(authorizeUrl(t, clientId, { scope }), { redirect: "manual", headers: { cookie: regular } });
      assert.equal(r.status, 302);
      assert.equal(new URL(r.headers.get("location") ?? "").searchParams.get("error"), "invalid_scope", scope);
    }
    // A regular person's read request: the consent page offers read only.
    const page = await fetch(authorizeUrl(t, clientId), { headers: { cookie: regular } });
    assert.equal(page.status, 200);
    assert.deepEqual(consentForm(await page.text()).boxes, ["highwater:read"]);

    t.base.config.web.mcp.admin_scope_grantable = false;
    const admin = await signInAs(t, DEFAULT_ADMIN);
    for (const scope of ["highwater:admin", "highwater:operate"]) {
      const r = await fetch(authorizeUrl(t, clientId, { scope }), { redirect: "manual", headers: { cookie: admin } });
      assert.equal(new URL(r.headers.get("location") ?? "").searchParams.get("error"), "invalid_scope", scope);
    }
    const adminPage = await fetch(authorizeUrl(t, clientId), { headers: { cookie: admin } });
    const html = await adminPage.text();
    assert.deepEqual(consentForm(html).boxes, ["highwater:read"]);
    assert.ok(!html.includes('value="highwater:admin"') && !html.includes('value="highwater:operate"'));
    // Security headers on the consent page.
    assert.match(adminPage.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'.*script-src 'none'/);
    assert.equal(adminPage.headers.get("referrer-policy"), "no-referrer");
    assert.equal(adminPage.headers.get("cache-control"), "no-store");
  });

  test("an unknown client or redirect gets an error page, never a redirect; a wrong resource is invalid_target; the name is escaped", async () => {
    const t = await target();
    const reg = await registerClient(t, { client_name: "<b>Evil</b>" });
    const clientId = String(reg.body.client_id);
    const cookie = await signInAs(t, DEFAULT_ADMIN);
    const unknown = await fetch(authorizeUrl(t, "hwc_unknown"), { redirect: "manual", headers: { cookie } });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.headers.get("location"), null);
    const badRedirect = await fetch(authorizeUrl(t, clientId, { redirect_uri: "http://127.0.0.1:9/other" }), { redirect: "manual", headers: { cookie } });
    assert.equal(badRedirect.status, 400);
    assert.equal(badRedirect.headers.get("location"), null);
    const wrongResource = await fetch(authorizeUrl(t, clientId, { resource: "https://other.example.com/mcp" }), { redirect: "manual", headers: { cookie } });
    assert.equal(new URL(wrongResource.headers.get("location") ?? "").searchParams.get("error"), "invalid_target");
    const plain = await fetch(authorizeUrl(t, clientId, { code_challenge_method: "plain" }), { redirect: "manual", headers: { cookie } });
    assert.equal(new URL(plain.headers.get("location") ?? "").searchParams.get("error"), "invalid_request");
    const page = await (await fetch(authorizeUrl(t, clientId), { headers: { cookie } })).text();
    assert.ok(page.includes("&lt;b&gt;Evil&lt;/b&gt;") && !page.includes("<b>Evil</b>"));
    assert.ok(page.includes("name given by the app, not verified"));
  });

  test("code exchange binding: wrong verifier, redirect, resource or client is invalid_grant and rolls the claim back", async () => {
    const t = await target();
    const c = await codeFor(t);
    const other = String((await registerClient(t)).body.client_id);
    for (const [over, reason] of [
      [{ code_verifier: pkce().verifier }, "pkce_mismatch"],
      [{ redirect_uri: "http://127.0.0.1:53682/other" }, "bad_code"],
      [{ resource: "https://other.example.com/mcp" }, "wrong_resource"],
      [{ client_id: other }, "wrong_client"],
    ] as const) {
      const r = await exchange(t, c, over);
      assert.equal(r.status, 400);
      assert.equal(r.body.error, "invalid_grant");
      assert.equal(reasons(t).at(-1), reason);
    }
    assert.equal((await grants(t)).length, 0, "no failed exchange made a grant");
    // Every failure rolled its claim back, so the real exchange still works, once.
    const ok = await exchange(t, c);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const again = await exchange(t, c);
    assert.equal(again.body.error, "invalid_grant");
    assert.equal(reasons(t).at(-1), "bad_code");
    // The code expires after 60 seconds.
    const late = await codeFor(t);
    t.base.clock.advance(61_000);
    assert.equal((await exchange(t, late)).body.error, "invalid_grant");
  });

  test("refresh client binding: client B with A's refresh token is wrong_client, and A's refresh still works", async () => {
    const t = await target();
    const a = await oauthOnly(t);
    const b = String((await registerClient(t)).body.client_id);
    const stolen = await refreshWith(t, String(a.tokens.refresh_token), b);
    assert.equal(stolen.status, 400);
    assert.equal(stolen.body.error, "invalid_grant");
    assert.equal(reasons(t).at(-1), "wrong_client");
    const unused = await t.base.owner.query("select used_at from mcp_token where kind = 'refresh'");
    assert.equal(unused.rows[0].used_at, null, "the refresh token stays unused");
    const ok = await refreshWith(t, String(a.tokens.refresh_token), a.clientId);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.match(String(ok.body.refresh_token), /^hwrt_/);
    // The Basic header's user part counts as the client id; a different client_id in the body is refused.
    const basic = `Basic ${Buffer.from(`${a.clientId}:ignored-secret`).toString("base64")}`;
    const viaBasic = await rawToken(t, { grant_type: "refresh_token", refresh_token: String(ok.body.refresh_token), resource: `${t.publicUrl}/mcp` }, { headers: { authorization: basic } });
    assert.equal(viaBasic.status, 200, JSON.stringify(viaBasic.body));
    const mismatch = await rawToken(t, { grant_type: "refresh_token", refresh_token: String(viaBasic.body.refresh_token), client_id: b }, { headers: { authorization: basic } });
    assert.equal(mismatch.body.error, "invalid_request");
  });

  test("refresh reuse revokes the grant and logs mcp_refresh_reuse; an access token sent as a refresh token is unknown_token", async () => {
    const t = await target();
    const a = await oauthOnly(t);
    const asRefresh = await refreshWith(t, String(a.tokens.access_token), a.clientId);
    assert.equal(asRefresh.body.error, "invalid_grant");
    assert.equal(reasons(t).at(-1), "unknown_token");
    const r1 = String(a.tokens.refresh_token);
    const first = await refreshWith(t, r1, a.clientId);
    assert.equal(first.status, 200);
    assert.equal(events(t, "mcp_refresh").length, 1);
    const replay = await refreshWith(t, r1, a.clientId);
    assert.equal(replay.body.error, "invalid_grant");
    assert.equal(events(t, "mcp_refresh_reuse").length, 1);
    assert.equal((await grants(t))[0].revoked_reason, "refresh_reuse");
    const next = await refreshWith(t, String(first.body.refresh_token), a.clientId);
    assert.equal(next.body.error, "invalid_grant");
    assert.equal(reasons(t).at(-1), "revoked");
  });

  test("single use under concurrency: two refreshes at once give one success and revoke the grant; two code exchanges give one grant", async () => {
    const t = await target();
    const a = await oauthOnly(t);
    const r = String(a.tokens.refresh_token);
    const both = await Promise.all([refreshWith(t, r, a.clientId), refreshWith(t, r, a.clientId)]);
    assert.deepEqual(both.map((x) => x.status).sort(), [200, 400]);
    assert.equal(both.find((x) => x.status === 400)?.body.error, "invalid_grant");
    assert.equal((await grants(t))[0].revoked_reason, "refresh_reuse");
    assert.equal(events(t, "mcp_refresh_reuse").length, 1);

    const c = await codeFor(t);
    const two = await Promise.all([exchange(t, c), exchange(t, c)]);
    assert.deepEqual(two.map((x) => x.status).sort(), [200, 400]);
    assert.equal(reasons(t).at(-1), "bad_code");
    assert.equal((await grants(t)).filter((g) => g.client_id === c.clientId).length, 1);
  });

  test("refresh checks grant-level reasons first: grant_idle, grant_expired, person_not_authorized; a lapsed access token still refreshes", async () => {
    const t = await target();
    const a = await oauthOnly(t);
    // 61 minutes inside a live grant: the access token is past its expiry, the refresh works.
    t.base.clock.advance(61 * 60_000);
    const ok = await refreshWith(t, String(a.tokens.refresh_token), a.clientId);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    // Policy: removed from authorized_users, the refresh fails (the token stays unused, the grant is not revoked).
    const users = t.base.config.web.auth?.authorized_users ?? [];
    const kept = [...users];
    users.splice(0, users.length, ...kept.filter((u) => u !== DEFAULT_ADMIN));
    const denied = await refreshWith(t, String(ok.body.refresh_token), a.clientId);
    assert.equal(denied.body.error, "invalid_grant");
    assert.equal(reasons(t).at(-1), "person_not_authorized");
    users.splice(0, users.length, ...kept);
    // Idle past idle_grant_days (3) with no use: grant_idle, not the token's own expiry.
    t.base.clock.advance(3 * DAY + 60_000);
    const idle = await refreshWith(t, String(ok.body.refresh_token), a.clientId);
    assert.equal(idle.body.error, "invalid_grant");
    assert.equal(reasons(t).at(-1), "grant_idle");
    // A new grant, kept alive by refreshes, ends at grant_max_days (7): grant_expired.
    let tok = String((await oauthOnly(t)).tokens.refresh_token);
    const clientId = String((await grants(t)).at(-1)?.client_id);
    for (let day = 0; day < 6; day++) {
      t.base.clock.advance(DAY + 60_000);
      const step = await refreshWith(t, tok, clientId);
      assert.equal(step.status, 200, `day ${day}: ${JSON.stringify(step.body)}`);
      tok = String(step.body.refresh_token);
    }
    t.base.clock.advance(DAY);
    const ended = await refreshWith(t, tok, clientId);
    assert.equal(ended.body.error, "invalid_grant");
    assert.equal(reasons(t).at(-1), "grant_expired");
  });

  test("/oauth/revoke: an unknown token is 200; the refresh token revokes the grant (reason client)", async () => {
    const t = await target();
    const unknown = await rawToken(t, { token: "hwrt_nothing" }, { path: "/oauth/revoke" });
    assert.equal(unknown.status, 200);
    const a = await oauthOnly(t);
    const r = await rawToken(t, { token: String(a.tokens.refresh_token), client_id: a.clientId }, { path: "/oauth/revoke" });
    assert.equal(r.status, 200);
    assert.equal((await grants(t))[0].revoked_reason, "client");
    assert.equal(events(t, "mcp_revoke").length, 1);
    assert.equal((await refreshWith(t, String(a.tokens.refresh_token), a.clientId)).body.error, "invalid_grant");
    // No log line holds a token or a prefix of one.
    const all = JSON.stringify(t.base.logs);
    for (const tok of [a.tokens.access_token, a.tokens.refresh_token]) assert.ok(!all.includes(String(tok).slice(5, 20)));
  });

  test("/oauth/revoke: a body client_id that differs from the Basic user revokes nothing (as at the token endpoint)", async () => {
    const t = await target();
    const a = await oauthOnly(t);
    const basicFor = (id: string) => ({ authorization: `Basic ${Buffer.from(`${encodeURIComponent(id)}:secret`).toString("base64")}` });
    // The right client in Basic, another in the body; then the right client in the body, another in Basic.
    const one = await rawToken(t, { token: String(a.tokens.refresh_token), client_id: "hwc_someone_else" }, { path: "/oauth/revoke", headers: basicFor(a.clientId) });
    assert.equal(one.status, 200);
    const two = await rawToken(t, { token: String(a.tokens.access_token), client_id: a.clientId }, { path: "/oauth/revoke", headers: basicFor("hwc_someone_else") });
    assert.equal(two.status, 200);
    assert.equal((await grants(t))[0].revoked_reason, null);
    assert.equal(events(t, "mcp_revoke").length, 0);
    // The grant is still live: its refresh token still works.
    const again = await refreshWith(t, String(a.tokens.refresh_token), a.clientId);
    assert.equal(again.status, 200, JSON.stringify(again.body));
  });

  test("request bodies are read as bytes: a multibyte character split across chunks survives, and the cap counts bytes", async () => {
    const t = await target();
    const name = "Bot é ünïcødé";
    const body = Buffer.from(JSON.stringify({ client_name: name, redirect_uris: [TEST_REDIRECT] }), "utf8");
    const cut = body.indexOf(Buffer.from("é", "utf8")) + 1; // between the two bytes of é
    const r = await postInChunks(`${t.url}/oauth/register`, [body.subarray(0, cut), body.subarray(cut)], { "content-type": "application/json" });
    assert.equal(r.status, 201, r.body);
    assert.equal(JSON.parse(r.body).client_name, name);
    const stored = await t.base.owner.query<{ name: string }>("select name from mcp_client");
    assert.deepEqual(
      stored.rows.map((x) => x.name),
      [name],
    );
    // 6000 three-byte characters: 18000 bytes, over the 16 KiB cap, though only 6000 UTF-16 units.
    const big = await registerClient(t, { padding: "€".repeat(6000) });
    assert.equal(big.status, 413, JSON.stringify(big.body));
  });

  test("an error after the answer has started is logged as mcp_oauth_error and the connection is closed", async () => {
    const base = await mcpBase({ dbUrl: DB ?? "" });
    // Fault injection on the real server: for a marked request, res.end throws after writeHead has set the status line.
    const failEnd: Handlers = {
      async public(req, res) {
        if (req.headers["x-fail-end"])
          res.end = () => {
            throw new Error("end failed");
          };
        return false;
      },
    };
    for (const old of open.splice(0)) await old.close();
    const t = await mountGated(base, [failEnd, oauthRoutes({ config: base.config, mcpDb: base.mcp, log: base.log, now: base.now, sealer: base.sealer, cloudflareOn: false })]);
    open.push(t);
    const outcome = await fetch(`${t.url}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-fail-end": "1" },
      body: "token=x",
      signal: AbortSignal.timeout(3000),
    }).then(
      async (r) => {
        await r.text();
        return "answered";
      },
      (e: unknown) => (e instanceof Error && e.name === "TimeoutError" ? "left open" : "closed"),
    );
    assert.equal(outcome, "closed", "the socket is destroyed, not left hanging");
    const logged = events(t, "mcp_oauth_error");
    assert.equal(logged.length, 1);
    assert.equal(logged[0].endpoint, "revoke");
  });

  test("per-IP limits: each endpoint has its own bucket; over it is 429 with Retry-After and nothing written", async () => {
    assert.deepEqual(OAUTH_IP_LIMITS, { register: 10, authorize: 30, device_authorization: 10, token: 60, revoke: 30 });
    const t = await target({ limits: { revoke: 3, token: 3 } });
    for (let i = 0; i < 3; i++) assert.equal((await rawToken(t, { token: "x" }, { path: "/oauth/revoke" })).status, 200);
    const fourth = await rawToken(t, { token: "x" }, { path: "/oauth/revoke" });
    assert.equal(fourth.status, 429);
    assert.ok(Number(fourth.headers.get("retry-after")) >= 1);
    for (let i = 0; i < 3; i++) assert.equal((await rawToken(t, { grant_type: "refresh_token", refresh_token: "x", client_id: "c" })).status, 400);
    const tokenFourth = await rawToken(t, { grant_type: "refresh_token", refresh_token: "x", client_id: "c" });
    assert.equal(tokenFourth.status, 429);
    assert.ok(tokenFourth.headers.get("retry-after"));
    // Register has its own bucket: still accepted from the same IP.
    assert.equal((await registerClient(t)).status, 201);
    t.base.clock.advance(60_000);
    assert.equal((await rawToken(t, { token: "x" }, { path: "/oauth/revoke" })).status, 200);
    // Over the register limit nothing is written.
    const r = await target({ limits: { register: 1 } });
    assert.equal((await registerClient(r)).status, 201);
    assert.equal((await registerClient(r)).status, 429);
    assert.equal((await r.base.owner.query("select count(*)::int as n from mcp_client")).rows[0].n, 1);
  });

  test("disabled: with web.mcp.enabled false every OAuth path falls through", async () => {
    const t = await target();
    t.base.config.web.mcp.enabled = false;
    assert.equal((await fetch(`${t.url}/.well-known/oauth-authorization-server`, { redirect: "manual" })).status, 302, "the login gate, not the metadata");
    assert.equal((await registerClient(t)).status, 401);
  });
});
