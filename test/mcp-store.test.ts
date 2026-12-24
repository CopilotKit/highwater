/**
 * src/mcp/store.ts on real Postgres as the highwater_mcp login: single use under concurrency (the code and refresh
 * claims are one conditional update each), the token kind filter, the once-a-minute grant mark, the device claim's
 * conditions and the one-queued-request rule.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { inTransaction } from "../src/db.ts";
import {
  approveDevice,
  claimAuthCode,
  claimDeviceCode,
  claimRefresh,
  createGrant,
  getActionRequest,
  getGrant,
  hashToken,
  insertActionRequest,
  insertAuthCode,
  insertClient,
  insertDeviceCode,
  issueTokens,
  listGrants,
  lookupAccess,
  lookupRefresh,
  markGrantUsed,
  newToken,
  peekDeviceCode,
  revokeGrantIfPerson,
  type Q,
} from "../src/mcp/store.ts";
import { freshMcpDb, type McpDb } from "./mcp-db.ts";

const URL_ = process.env.TEST_DATABASE_URL;
const noLog = () => {};
const RESOURCE = "https://highwater.example.com/mcp";
const CFG = { grant_max_days: 7, token_minutes: 60, refresh_days: 7 };
const T0 = new Date("2026-12-23T18:00:00.000Z");
const plus = (d: Date, ms: number) => new Date(d.getTime() + ms);

describe("mcp store on Postgres (highwater_mcp)", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let t: McpDb;

  before(async () => {
    t = await freshMcpDb(URL_!);
    await insertClient(t.mcp, { clientId: "client-a", name: "Test app A", redirectUris: ["http://127.0.0.1:9999/cb"], grantTypes: ["authorization_code", "refresh_token"], registeredIpHash: "iphash", createdAt: T0 });
    await insertClient(t.mcp, { clientId: "client-b", name: "Test app B", redirectUris: ["http://127.0.0.1:9998/cb"], grantTypes: ["authorization_code", "refresh_token"], registeredIpHash: "iphash", createdAt: T0 });
  });
  after(async () => {
    await t?.close();
  });

  /** Two claims at the same moment, each in its own transaction on its own pool client, each holding its transaction 0.2 s after claiming. */
  async function race<T>(claim: (c: Q) => Promise<T | null>): Promise<(T | null)[]> {
    const one = () =>
      inTransaction(t.mcp, noLog, "race", async (c) => {
        const got = await claim(c);
        await c.query("select pg_sleep(0.2)");
        return got;
      });
    return Promise.all([one(), one()]);
  }

  it("two concurrent claims of one authorization code: exactly one gets the row", async () => {
    const code = "test-code-1";
    await insertAuthCode(t.mcp, {
      hash: hashToken(code),
      clientId: "client-a",
      person: "avery@example.com",
      domain: "example.com",
      scopes: ["highwater:read"],
      codeChallenge: "challenge",
      redirectUri: "http://127.0.0.1:9999/cb",
      resource: RESOURCE,
      expiresAt: plus(T0, 60_000),
    });
    const got = await race((c) => claimAuthCode(c, hashToken(code), plus(T0, 1_000)));
    assert.equal(got.filter((x) => x != null).length, 1, `claims that got a row: ${JSON.stringify(got)}`);
    const won = got.find((x) => x != null)!;
    assert.deepEqual(won, { clientId: "client-a", person: "avery@example.com", domain: "example.com", scopes: ["highwater:read"], codeChallenge: "challenge", redirectUri: "http://127.0.0.1:9999/cb", resource: RESOURCE });
  });

  it("an expired code is never claimed; a rolled-back claim leaves the code unused", async () => {
    const code = "test-code-2";
    await insertAuthCode(t.mcp, { hash: hashToken(code), clientId: "client-a", person: "avery@example.com", domain: "example.com", scopes: ["highwater:read"], codeChallenge: "c", redirectUri: "http://127.0.0.1:9999/cb", resource: RESOURCE, expiresAt: plus(T0, 60_000) });
    await assert.rejects(
      inTransaction(t.mcp, noLog, "rollback", async (c) => {
        assert.ok(await claimAuthCode(c, hashToken(code), plus(T0, 1_000)));
        throw new Error("pkce mismatch");
      }),
      /pkce mismatch/,
    );
    assert.equal(await claimAuthCode(t.mcp, hashToken(code), plus(T0, 60_000)), null, "expires_at > now: at expiry it is gone");
    assert.ok(await claimAuthCode(t.mcp, hashToken(code), plus(T0, 59_000)), "the rollback undid the claim");
  });

  it("two concurrent claims of one refresh token: exactly one gets the row", async () => {
    const g = await createGrant(t.mcp, { clientId: "client-a", person: "avery@example.com", domain: "example.com", scopes: ["highwater:read"], resource: RESOURCE }, T0, CFG);
    const tok = await issueTokens(t.mcp, g, T0, CFG);
    const got = await race((c) => claimRefresh(c, hashToken(tok.refresh), plus(T0, 1_000)));
    assert.equal(got.filter((x) => x != null).length, 1, `claims that got a row: ${JSON.stringify(got)}`);
    assert.equal(got.find((x) => x != null)!.grantId, g.id);
    const after = await lookupRefresh(t.mcp, hashToken(tok.refresh));
    assert.equal(after?.usedAt?.toISOString(), plus(T0, 1_000).toISOString(), "a second claim sees it used (reuse detection reads this)");
  });

  it("lookupAccess filters on kind: a refresh token's hash is not an access token, and claimRefresh refuses an access token", async () => {
    const g = await createGrant(t.mcp, { clientId: "client-a", person: "avery@example.com", domain: "example.com", scopes: ["highwater:read"], resource: RESOURCE }, T0, CFG);
    const tok = await issueTokens(t.mcp, g, T0, CFG);
    assert.match(tok.access, /^hwat_[A-Za-z0-9_-]{43}$/);
    assert.match(tok.refresh, /^hwrt_[A-Za-z0-9_-]{43}$/);
    assert.equal(await lookupAccess(t.mcp, hashToken(tok.refresh)), null);
    const a = await lookupAccess(t.mcp, hashToken(tok.access));
    assert.equal(a?.grant.id, g.id);
    assert.equal(a?.expiresAt.toISOString(), plus(T0, 60 * 60_000).toISOString());
    assert.equal(await claimRefresh(t.mcp, hashToken(tok.access), T0), null);
    assert.equal(await lookupRefresh(t.mcp, hashToken(tok.access)), null);
    assert.equal(await lookupAccess(t.mcp, hashToken(newToken("hwat_"))), null);
  });

  it("issueTokens never sets a token past the grant's expires_at", async () => {
    const g = await createGrant(t.mcp, { clientId: "client-a", person: "avery@example.com", domain: "example.com", scopes: ["highwater:read"], resource: RESOURCE }, T0, { grant_max_days: 7 });
    assert.equal(g.expiresAt.toISOString(), plus(T0, 7 * 86_400_000).toISOString());
    assert.equal(g.lastUsedAt.toISOString(), T0.toISOString());
    const late = plus(T0, 6 * 86_400_000 + 23 * 3_600_000 + 30 * 60_000); // 30 minutes before the grant ends
    const tok = await issueTokens(t.mcp, g, late, CFG);
    assert.equal(tok.refreshExpiresAt.toISOString(), g.expiresAt.toISOString());
    assert.equal(tok.accessExpiresAt.toISOString(), g.expiresAt.toISOString());
    assert.equal((await lookupRefresh(t.mcp, hashToken(tok.refresh)))?.expiresAt.toISOString(), g.expiresAt.toISOString());
  });

  it("markGrantUsed twice within 59 s writes once", async () => {
    const g = await createGrant(t.mcp, { clientId: "client-a", person: "avery@example.com", domain: "example.com", scopes: ["highwater:read"], resource: RESOURCE }, T0, CFG);
    assert.equal(await markGrantUsed(t.mcp, g.id, plus(T0, 30_000)), false, "within a minute of creation: no write");
    const first = plus(T0, 2 * 60_000);
    assert.equal(await markGrantUsed(t.mcp, g.id, first), true);
    assert.equal(await markGrantUsed(t.mcp, g.id, plus(first, 59_000)), false);
    assert.equal((await getGrant(t.mcp, g.id))?.lastUsedAt.toISOString(), first.toISOString());
    assert.equal(await markGrantUsed(t.mcp, g.id, plus(first, 61_000)), true);
  });

  it("the device claim needs the row's client, approval and no expiry; another client's poll changes nothing", async () => {
    const device = "test-device-1";
    const h = hashToken(device);
    await insertDeviceCode(t.mcp, { hash: h, userCode: "ABCD-EFGH", clientId: "client-a", scopes: ["highwater:read"], resource: RESOURCE, expiresAt: plus(T0, 600_000) });
    assert.equal(await claimDeviceCode(t.mcp, h, "client-a", plus(T0, 1_000)), null, "not approved yet");
    assert.equal(await approveDevice(t.mcp, "ABCD-EFGH", "avery@example.com", "example.com", ["highwater:read"], plus(T0, 2_000)), true);
    assert.equal(await approveDevice(t.mcp, "ABCD-EFGH", "alex@example.com", "example.com", ["highwater:read"], plus(T0, 3_000)), false, "approved once");
    assert.equal(await claimDeviceCode(t.mcp, h, "client-b", plus(T0, 4_000)), null, "wrong client");
    assert.equal((await peekDeviceCode(t.mcp, h))?.usedAt, null, "the wrong client's poll left it unused");
    assert.equal(await claimDeviceCode(t.mcp, h, "client-a", plus(T0, 600_000)), null, "expired at expires_at");
    assert.deepEqual(await claimDeviceCode(t.mcp, h, "client-a", plus(T0, 5_000)), { person: "avery@example.com", domain: "example.com", scopes: ["highwater:read"], resource: RESOURCE });
    assert.equal(await claimDeviceCode(t.mcp, h, "client-a", plus(T0, 6_000)), null, "used once");
  });

  it("revokeGrantIfPerson revokes only the person's own grant; listGrants leaves revoked grants out", async () => {
    const g = await createGrant(t.mcp, { clientId: "client-b", person: "avery@example.com", domain: "example.com", scopes: ["highwater:read"], resource: RESOURCE }, T0, CFG);
    assert.equal(await revokeGrantIfPerson(t.mcp, g.id, "alex@example.com", T0), false);
    assert.ok((await listGrants(t.mcp, "avery@example.com")).some((x) => x.id === g.id && x.clientName === "Test app B"));
    assert.equal(await revokeGrantIfPerson(t.mcp, g.id, "avery@example.com", T0), true);
    assert.equal((await getGrant(t.mcp, g.id))?.revokedReason, "user");
    assert.ok(!(await listGrants(t.mcp, null)).some((x) => x.id === g.id));
  });

  it("per grant: one queued action request per connector, one for all connectors, one per alert; already queued returns the queued id; concurrent requests queue one row", async () => {
    const g = await createGrant(t.mcp, { clientId: "client-a", person: "alex@example.com", domain: "example.com", scopes: ["highwater:operate"], resource: RESOURCE }, T0, CFG);
    const h = await createGrant(t.mcp, { clientId: "client-a", person: "alex@example.com", domain: "example.com", scopes: ["highwater:operate"], resource: RESOURCE }, T0, CFG);
    const req = (connector: string | null, grantId = g.id) => insertActionRequest(t.mcp, noLog, { at: T0, grantId, action: "collect", connector, alertId: null });
    const both = await Promise.all([req("vendor-a"), req("vendor-a")]);
    assert.equal(both.filter((x) => x.already).length, 1, JSON.stringify(both));
    assert.equal(both[0].id, both[1].id, "the already-queued result carries the queued row's id");
    const all = await req(null);
    assert.equal(all.already, false);
    assert.deepEqual(await req(null), { id: all.id, already: true });
    const other = await req(null, h.id);
    assert.equal(other.already, false, "another grant's queued row does not dedupe this grant's request");
    assert.notEqual(other.id, all.id);
    const ack = await insertActionRequest(t.mcp, noLog, { at: T0, grantId: g.id, action: "acknowledge", connector: null, alertId: 42 });
    assert.equal(ack.already, false);
    assert.deepEqual(await insertActionRequest(t.mcp, noLog, { at: T0, grantId: g.id, action: "acknowledge", connector: null, alertId: 42 }), { id: ack.id, already: true });
    assert.equal((await getActionRequest(t.mcp, ack.id, g.id))?.state, "queued");
    assert.equal(await getActionRequest(t.mcp, ack.id, g.id + 1000), null, "another grant's request is not found");
  });
});
