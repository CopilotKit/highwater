import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import type { WebMcpConfig } from "../config/index.ts";
import { inTransaction, type Db, type DbLog } from "../db.ts";
import { SCOPES, type Scope } from "./types.ts";

/**
 * The only web code that writes the mcp_* tables (migration 016), through the highwater_mcp login. Every time is a
 * parameter (the app clock): no statement here uses the database's now(). Every function takes a pool or, inside a
 * transaction (inTransaction in src/db.ts), the transaction's client. The three claims (claimAuthCode, claimDeviceCode,
 * claimRefresh) are each one conditional update, never a read and a later update, so two concurrent claims of one
 * code or token give at most one row.
 */

/** A pool or a transaction's client. */
export type Q = Pick<pg.PoolClient, "query">;

const DAY_MS = 24 * 60 * 60_000;
const MINUTE_MS = 60_000;

/** SHA-256 of a code or token: the only form any of them is stored in. */
export function hashToken(t: string): Buffer {
  return createHash("sha256").update(t, "utf8").digest();
}

/** A new token: the prefix (so secret scanners can find it) and 32 random bytes, base64url. */
export function newToken(prefix: "hwat_" | "hwrt_"): string {
  return prefix + randomBytes(32).toString("base64url");
}

/** Stored scopes, as the type knows them (an unknown value is dropped, never granted). */
const toScopes = (xs: string[] | null): Scope[] => (xs ?? []).filter((x): x is Scope => (SCOPES as readonly string[]).includes(x));

const earliest = (a: Date, b: Date) => (a.getTime() <= b.getTime() ? a : b);

// ---------- clients ----------

export interface ClientRow {
  clientId: string;
  name: string;
  redirectUris: string[];
  /** The grant types the client registered; the token and device endpoints refuse any other. */
  grantTypes: string[];
  registeredIpHash: string | null;
  createdAt: Date;
  lastUsedAt: Date | null;
}

type DbClient = { client_id: string; name: string; redirect_uris: string[]; grant_types: string[]; registered_ip_hash: string | null; created_at: Date; last_used_at: Date | null };
const toClient = (x: DbClient): ClientRow => ({
  clientId: x.client_id,
  name: x.name,
  redirectUris: x.redirect_uris,
  grantTypes: x.grant_types,
  registeredIpHash: x.registered_ip_hash,
  createdAt: x.created_at,
  lastUsedAt: x.last_used_at,
});

export async function insertClient(q: Q, row: { clientId: string; name: string; redirectUris: string[]; grantTypes: string[]; registeredIpHash: string | null; createdAt: Date }): Promise<void> {
  await q.query("insert into mcp_client (client_id, name, redirect_uris, grant_types, registered_ip_hash, created_at) values ($1, $2, $3, $4, $5, $6)", [
    row.clientId,
    row.name,
    row.redirectUris,
    row.grantTypes,
    row.registeredIpHash,
    row.createdAt,
  ]);
}

export async function getClient(q: Q, clientId: string): Promise<ClientRow | null> {
  const r = await q.query<DbClient>("select client_id, name, redirect_uris, grant_types, registered_ip_hash, created_at, last_used_at from mcp_client where client_id = $1", [clientId]);
  return r.rows[0] ? toClient(r.rows[0]) : null;
}

/** Clients registered from this IP hash at or after `since` (the per-IP cap). */
export async function countClientsByIpHash(q: Q, ipHash: string, since: Date): Promise<number> {
  const r = await q.query<{ n: number }>("select count(*)::int as n from mcp_client where registered_ip_hash = $1 and created_at >= $2", [ipHash, since]);
  return r.rows[0]?.n ?? 0;
}

/** Set at token issue and refresh only (never on /mcp calls). */
export async function touchClient(q: Q, clientId: string, now: Date): Promise<void> {
  await q.query("update mcp_client set last_used_at = $2 where client_id = $1", [clientId, now]);
}

// ---------- authorization codes ----------

export interface AuthCodeInsert {
  hash: Buffer;
  clientId: string;
  person: string;
  domain: string;
  scopes: Scope[];
  codeChallenge: string;
  redirectUri: string;
  resource: string;
  expiresAt: Date;
}

/** What a claimed code carries: the token endpoint checks it, and a failed check rolls the claim back. */
export interface ClaimedCode {
  clientId: string;
  person: string;
  domain: string;
  scopes: Scope[];
  codeChallenge: string;
  redirectUri: string;
  resource: string;
}

export async function insertAuthCode(q: Q, row: AuthCodeInsert): Promise<void> {
  await q.query(
    `insert into mcp_auth_code (hash, client_id, person, domain, scopes, code_challenge, redirect_uri, resource, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [row.hash, row.clientId, row.person, row.domain, row.scopes, row.codeChallenge, row.redirectUri, row.resource, row.expiresAt],
  );
}

/**
 * Claim a code (spec section 7 step 6): one conditional statement at the start of the token endpoint's transaction.
 * null: unknown, expired or already used (including by a request running at the same moment).
 */
export async function claimAuthCode(q: Q, hash: Buffer, now: Date): Promise<ClaimedCode | null> {
  const r = await q.query<{ client_id: string; person: string; domain: string; scopes: string[]; code_challenge: string; redirect_uri: string; resource: string }>(
    `update mcp_auth_code set used_at = $2 where hash = $1 and used_at is null and expires_at > $2
     returning client_id, person, domain, scopes, code_challenge, redirect_uri, resource`,
    [hash, now],
  );
  const x = r.rows[0];
  return x ? { clientId: x.client_id, person: x.person, domain: x.domain, scopes: toScopes(x.scopes), codeChallenge: x.code_challenge, redirectUri: x.redirect_uri, resource: x.resource } : null;
}

// ---------- device codes (RFC 8628) ----------

export interface DeviceCodeInsert {
  hash: Buffer;
  userCode: string;
  clientId: string;
  scopes: Scope[];
  resource: string;
  expiresAt: Date;
}

export interface DeviceCodeRow {
  userCode: string;
  clientId: string;
  scopes: Scope[];
  resource: string;
  expiresAt: Date;
  person: string | null;
  domain: string | null;
  approvedAt: Date | null;
  deniedAt: Date | null;
  lastPolledAt: Date | null;
  usedAt: Date | null;
}

export interface ClaimedDevice {
  person: string;
  domain: string;
  scopes: Scope[];
  resource: string;
}

type DbDevice = {
  user_code: string;
  client_id: string;
  scopes: string[];
  resource: string;
  expires_at: Date;
  person: string | null;
  domain: string | null;
  approved_at: Date | null;
  denied_at: Date | null;
  last_polled_at: Date | null;
  used_at: Date | null;
};
const DEVICE_COLS = "user_code, client_id, scopes, resource, expires_at, person, domain, approved_at, denied_at, last_polled_at, used_at";
const toDevice = (x: DbDevice): DeviceCodeRow => ({
  userCode: x.user_code,
  clientId: x.client_id,
  scopes: toScopes(x.scopes),
  resource: x.resource,
  expiresAt: x.expires_at,
  person: x.person,
  domain: x.domain,
  approvedAt: x.approved_at,
  deniedAt: x.denied_at,
  lastPolledAt: x.last_polled_at,
  usedAt: x.used_at,
});

export async function insertDeviceCode(q: Q, row: DeviceCodeInsert): Promise<void> {
  await q.query("insert into mcp_device_code (hash, user_code, client_id, scopes, resource, expires_at) values ($1, $2, $3, $4, $5, $6)", [
    row.hash,
    row.userCode,
    row.clientId,
    row.scopes,
    row.resource,
    row.expiresAt,
  ]);
}

/** The row a person's typed user code names (any state: the caller decides what to show). */
export async function findDeviceByUserCode(q: Q, userCode: string): Promise<DeviceCodeRow | null> {
  const r = await q.query<DbDevice>(`select ${DEVICE_COLS} from mcp_device_code where user_code = $1`, [userCode]);
  return r.rows[0] ? toDevice(r.rows[0]) : null;
}

/**
 * Approve a pending device code with the approved scopes (they replace the requested ones). false when the code is
 * unknown, already approved or denied, used, or expired: nothing changes then.
 */
export async function approveDevice(q: Q, userCode: string, person: string, domain: string, scopes: Scope[], now: Date): Promise<boolean> {
  const r = await q.query(
    `update mcp_device_code set approved_at = $5, person = $2, domain = $3, scopes = $4
     where user_code = $1 and approved_at is null and denied_at is null and used_at is null and expires_at > $5`,
    [userCode, person, domain, scopes, now],
  );
  return (r.rowCount ?? 0) === 1;
}

/** Deny a pending device code. false when it is unknown, already decided, used or expired. */
export async function denyDevice(q: Q, userCode: string, now: Date): Promise<boolean> {
  const r = await q.query(
    "update mcp_device_code set denied_at = $2 where user_code = $1 and approved_at is null and denied_at is null and used_at is null and expires_at > $2",
    [userCode, now],
  );
  return (r.rowCount ?? 0) === 1;
}

/**
 * Claim a device code (spec "Headless bots"): one conditional statement. null when the polling client is not the
 * row's, or the row is unknown, not approved, denied, used or expired; the caller then reads it (peekDeviceCode) to
 * choose the answer. A wrong client's poll changes nothing.
 */
export async function claimDeviceCode(q: Q, hash: Buffer, clientId: string, now: Date): Promise<ClaimedDevice | null> {
  const r = await q.query<{ person: string; domain: string; scopes: string[]; resource: string }>(
    `update mcp_device_code set used_at = $3 where hash = $1 and client_id = $2 and approved_at is not null and denied_at is null and used_at is null and expires_at > $3
     returning person, domain, scopes, resource`,
    [hash, clientId, now],
  );
  const x = r.rows[0];
  return x ? { person: x.person, domain: x.domain, scopes: toScopes(x.scopes), resource: x.resource } : null;
}

export async function peekDeviceCode(q: Q, hash: Buffer): Promise<DeviceCodeRow | null> {
  const r = await q.query<DbDevice>(`select ${DEVICE_COLS} from mcp_device_code where hash = $1`, [hash]);
  return r.rows[0] ? toDevice(r.rows[0]) : null;
}

/** Record a poll (for slow_down: read lastPolledAt with peekDeviceCode first). */
export async function touchDevicePoll(q: Q, hash: Buffer, now: Date): Promise<void> {
  await q.query("update mcp_device_code set last_polled_at = $2 where hash = $1", [hash, now]);
}

// ---------- grants ----------

export interface GrantRow {
  id: number;
  clientId: string;
  person: string;
  domain: string;
  scopes: Scope[];
  resource: string;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date;
  revokedAt: Date | null;
  revokedReason: string | null;
}

export type RevokeReason = "user" | "admin" | "client" | "refresh_reuse";

type DbGrant = {
  id: number;
  client_id: string;
  person: string;
  domain: string;
  scopes: string[];
  resource: string;
  created_at: Date;
  expires_at: Date;
  last_used_at: Date;
  revoked_at: Date | null;
  revoked_reason: string | null;
};
const GRANT_COLS = "g.id, g.client_id, g.person, g.domain, g.scopes, g.resource, g.created_at, g.expires_at, g.last_used_at, g.revoked_at, g.revoked_reason";
const toGrant = (x: DbGrant): GrantRow => ({
  id: Number(x.id),
  clientId: x.client_id,
  person: x.person,
  domain: x.domain,
  scopes: toScopes(x.scopes),
  resource: x.resource,
  createdAt: x.created_at,
  expiresAt: x.expires_at,
  lastUsedAt: x.last_used_at,
  revokedAt: x.revoked_at,
  revokedReason: x.revoked_reason,
});

/** A new grant, active from `now`: created_at = last_used_at = now, expires_at = now + grant_max_days (never extended). */
export async function createGrant(
  q: Q,
  row: { clientId: string; person: string; domain: string; scopes: Scope[]; resource: string },
  now: Date,
  cfg: Pick<WebMcpConfig, "grant_max_days">,
): Promise<GrantRow> {
  const expires = new Date(now.getTime() + cfg.grant_max_days * DAY_MS);
  const r = await q.query<DbGrant>(
    `insert into mcp_grant as g (client_id, person, domain, scopes, resource, created_at, expires_at, last_used_at)
     values ($1, $2, $3, $4, $5, $6, $7, $6) returning ${GRANT_COLS}`,
    [row.clientId, row.person, row.domain, row.scopes, row.resource, now, expires],
  );
  return toGrant(r.rows[0]);
}

/** Revoke one grant. false when it is unknown or already revoked (the first reason stays). */
export async function revokeGrant(q: Q, id: number, reason: RevokeReason, now: Date): Promise<boolean> {
  const r = await q.query("update mcp_grant set revoked_at = $3, revoked_reason = $2 where id = $1 and revoked_at is null", [id, reason, now]);
  return (r.rowCount ?? 0) === 1;
}

/** Revoke a grant only when it is the person's own (reason `user`). false when it is not theirs, unknown or already revoked. */
export async function revokeGrantIfPerson(q: Q, id: number, person: string, now: Date): Promise<boolean> {
  const r = await q.query("update mcp_grant set revoked_at = $3, revoked_reason = 'user' where id = $1 and person = $2 and revoked_at is null", [id, person, now]);
  return (r.rowCount ?? 0) === 1;
}

/** The emergency stop: revoke every grant not yet revoked (reason `admin`). Returns how many. */
export async function revokeAll(q: Q, now: Date): Promise<number> {
  const r = await q.query("update mcp_grant set revoked_at = $1, revoked_reason = 'admin' where revoked_at is null", [now]);
  return r.rowCount ?? 0;
}

/**
 * Mark a grant used on an /mcp call (spec section 7 step 8): writes at most once a minute per grant. true when it wrote.
 */
export async function markGrantUsed(q: Q, id: number, now: Date): Promise<boolean> {
  const r = await q.query("update mcp_grant set last_used_at = $2 where id = $1 and last_used_at < $2::timestamptz - interval '1 minute'", [id, now]);
  return (r.rowCount ?? 0) === 1;
}

/** Set at each refresh (no once-a-minute limit there). */
export async function touchGrant(q: Q, id: number, now: Date): Promise<void> {
  await q.query("update mcp_grant set last_used_at = $2 where id = $1", [id, now]);
}

export async function getGrant(q: Q, id: number): Promise<GrantRow | null> {
  const r = await q.query<DbGrant>(`select ${GRANT_COLS} from mcp_grant g where g.id = $1`, [id]);
  return r.rows[0] ? toGrant(r.rows[0]) : null;
}

/**
 * Grants not revoked, newest first, with the client's name (given by the app, not verified): one person's, or with
 * null every person's (the admin view). Expired grants are included; the caller compares expiresAt and lastUsedAt
 * with its clock.
 */
export async function listGrants(q: Q, person: string | null): Promise<(GrantRow & { clientName: string })[]> {
  const r = await q.query<DbGrant & { client_name: string }>(
    `select ${GRANT_COLS}, c.name as client_name from mcp_grant g join mcp_client c on c.client_id = g.client_id
     where g.revoked_at is null and ($1::text is null or g.person = $1) order by g.created_at desc, g.id desc`,
    [person],
  );
  return r.rows.map((x) => ({ ...toGrant(x), clientName: x.client_name }));
}

// ---------- tokens ----------

export interface IssuedTokens {
  access: string;
  refresh: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
}

/**
 * A new access token (token_minutes) and refresh token (refresh_days) for the grant; neither ever past the grant's
 * expires_at. Only their hashes are stored.
 */
export async function issueTokens(q: Q, grant: { id: number; expiresAt: Date }, now: Date, cfg: Pick<WebMcpConfig, "token_minutes" | "refresh_days">): Promise<IssuedTokens> {
  const access = newToken("hwat_");
  const refresh = newToken("hwrt_");
  const accessExpiresAt = earliest(new Date(now.getTime() + cfg.token_minutes * MINUTE_MS), grant.expiresAt);
  const refreshExpiresAt = earliest(new Date(now.getTime() + cfg.refresh_days * DAY_MS), grant.expiresAt);
  await q.query("insert into mcp_token (hash, grant_id, kind, expires_at) values ($1, $3, 'access', $4), ($2, $3, 'refresh', $5)", [
    hashToken(access),
    hashToken(refresh),
    grant.id,
    accessExpiresAt,
    refreshExpiresAt,
  ]);
  return { access, refresh, accessExpiresAt, refreshExpiresAt };
}

/**
 * An access token by hash, with its grant (spec section 7 step 8). Filters on hash and kind = 'access' only: every
 * other condition (revoked, expiry, idle, resource, policy, token expiry) is the caller's, so it can log the reason.
 */
export async function lookupAccess(q: Q, hash: Buffer): Promise<{ expiresAt: Date; grant: GrantRow } | null> {
  const r = await q.query<DbGrant & { token_expires_at: Date }>(
    `select t.expires_at as token_expires_at, ${GRANT_COLS} from mcp_token t join mcp_grant g on g.id = t.grant_id where t.hash = $1 and t.kind = 'access'`,
    [hash],
  );
  const x = r.rows[0];
  return x ? { expiresAt: x.token_expires_at, grant: toGrant(x) } : null;
}

/**
 * Claim a refresh token (spec section 7 step 7): one conditional statement. A second concurrent claim blocks on the row
 * lock, then sees used_at set and gets null. null also for an unknown hash or an access token: the caller then reads it
 * with lookupRefresh to tell unknown from reuse.
 */
export async function claimRefresh(q: Q, hash: Buffer, now: Date): Promise<{ grantId: number; expiresAt: Date } | null> {
  const r = await q.query<{ grant_id: number; expires_at: Date }>(
    "update mcp_token set used_at = $2 where hash = $1 and kind = 'refresh' and used_at is null returning grant_id, expires_at",
    [hash, now],
  );
  const x = r.rows[0];
  return x ? { grantId: Number(x.grant_id), expiresAt: x.expires_at } : null;
}

/** A refresh token by hash (kind = 'refresh'), used or not. */
export async function lookupRefresh(q: Q, hash: Buffer): Promise<{ grantId: number; expiresAt: Date; usedAt: Date | null } | null> {
  const r = await q.query<{ grant_id: number; expires_at: Date; used_at: Date | null }>("select grant_id, expires_at, used_at from mcp_token where hash = $1 and kind = 'refresh'", [hash]);
  const x = r.rows[0];
  return x ? { grantId: Number(x.grant_id), expiresAt: x.expires_at, usedAt: x.used_at } : null;
}

// ---------- audit and action requests ----------

export interface AuditInsert {
  /** The call's uuid: its first row and its follow-up row (the release failed after the first) share it. */
  callId: string;
  at: Date;
  grantId: number | null;
  clientId: string | null;
  person: string | null;
  tool: string;
  args: Record<string, unknown>;
  outcome: string;
  rows: number;
  admin: boolean;
  ran: boolean;
  delivered: boolean;
  ms: number;
}

export async function insertAudit(q: Q, row: AuditInsert): Promise<void> {
  await q.query("insert into mcp_audit (at, grant_id, client_id, person, tool, args, outcome, rows, admin, ran, delivered, ms, call_id) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)", [
    row.at,
    row.grantId,
    row.clientId,
    row.person,
    row.tool,
    JSON.stringify(row.args),
    row.outcome,
    row.rows,
    row.admin,
    row.ran,
    row.delivered,
    Math.round(row.ms),
    row.callId,
  ]);
}

export type ActionKind = "collect" | "acknowledge";
export type ActionState = "queued" | "running" | "done" | "failed";

export interface ActionRequestInsert {
  at: Date;
  grantId: number;
  action: ActionKind;
  /** collect: one connector id, or null for every enabled connector. */
  connector: string | null;
  /** acknowledge: the numeric alert id. */
  alertId: number | null;
}

export interface ActionRequestRow {
  id: number;
  at: Date;
  grantId: number;
  action: ActionKind;
  connector: string | null;
  alertId: number | null;
  state: ActionState;
  result: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
}

/** Advisory lock key for queueing action requests ("hwar" in ASCII): two requests at the same moment queue one row. */
const ACTION_LOCK = 0x68776172;

/**
 * Queue an operate action. Per grant, at most one queued request per connector and one for "all connectors" (collect),
 * and one per alert (acknowledge): another returns that queued row's id with `already: true`. Dedupe is per grant, so a
 * caller learns nothing about another grant's requests and every id it gets is one action_status shows it. Runs in its
 * own transaction under an advisory lock, so two concurrent requests from one grant never both queue.
 */
export async function insertActionRequest(db: Db, log: DbLog, row: ActionRequestInsert): Promise<{ id: number; already: boolean }> {
  return inTransaction(db, log, "mcp action request", async (c) => {
    await c.query("select pg_advisory_xact_lock($1)", [ACTION_LOCK]);
    const dup =
      row.action === "collect"
        ? await c.query<{ id: number }>("select id from mcp_action_request where state = 'queued' and grant_id = $1 and action = 'collect' and connector is not distinct from $2 order by id limit 1", [
            row.grantId,
            row.connector,
          ])
        : await c.query<{ id: number }>("select id from mcp_action_request where state = 'queued' and grant_id = $1 and action = 'acknowledge' and alert_id = $2 order by id limit 1", [
            row.grantId,
            row.alertId,
          ]);
    if (dup.rows.length) return { id: Number(dup.rows[0].id), already: true };
    const r = await c.query<{ id: number }>("insert into mcp_action_request (at, grant_id, action, connector, alert_id, state) values ($1, $2, $3, $4, $5, 'queued') returning id", [
      row.at,
      row.grantId,
      row.action,
      row.connector,
      row.alertId,
    ]);
    return { id: Number(r.rows[0].id), already: false };
  });
}

/** One request, only when the given grant made it (else null). */
export async function getActionRequest(q: Q, id: number, grantId: number): Promise<ActionRequestRow | null> {
  const r = await q.query<{
    id: number;
    at: Date;
    grant_id: number;
    action: ActionKind;
    connector: string | null;
    alert_id: number | null;
    state: ActionState;
    result: string | null;
    started_at: Date | null;
    finished_at: Date | null;
  }>("select id, at, grant_id, action, connector, alert_id, state, result, started_at, finished_at from mcp_action_request where id = $1 and grant_id = $2", [id, grantId]);
  const x = r.rows[0];
  return x
    ? {
        id: Number(x.id),
        at: x.at,
        grantId: Number(x.grant_id),
        action: x.action,
        connector: x.connector,
        alertId: x.alert_id == null ? null : Number(x.alert_id),
        state: x.state,
        result: x.result,
        startedAt: x.started_at,
        finishedAt: x.finished_at,
      }
    : null;
}
