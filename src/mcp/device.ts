import { randomBytes, randomInt } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { emailForLog, type WebUser } from "../auth/index.ts";
import { isAdmin } from "../auth/policy.ts";
import { inTransaction } from "../db.ts";
import { approvedScopes, offeredScopes, PAGE_HEADERS, requestedScopes, sendConsent, sendPage } from "./consent.ts";
import { openNonce, signNonce } from "./nonce.ts";
import { DEVICE_GRANT, type OAuthShared } from "./oauth.ts";
import { approveDevice, claimDeviceCode, denyDevice, findDeviceByUserCode, getClient, hashToken, insertDeviceCode, peekDeviceCode, touchDevicePoll, type GrantRow, type IssuedTokens } from "./store.ts";

/**
 * The device authorization grant (RFC 8628; spec "Headless bots"): /oauth/device_authorization (public, the same checks
 * as the authorize request before any code is issued), /oauth/device (behind the login gate: the owner types the user
 * code and sees the same consent page and scope rules), and the token endpoint's device_code grant, claimed with one
 * conditional statement. Served through oauthRoutes (oauth.ts), which owns the limiters and the token responses.
 */

/** How long a device code lives, and the polling interval the bot is told (slow_down below it). */
export const DEVICE_TTL_S = 10 * 60;
export const DEVICE_INTERVAL_S = 5;
/** User code letters: no vowels (no words) and nothing that reads as a digit. */
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

function newUserCode(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** What a person typed, as stored: letters only, upper case, XXXX-XXXX; null when it cannot be a user code. */
export function normalizeUserCode(typed: string | null): string | null {
  const letters = (typed ?? "").toUpperCase().replace(/[^A-Z]/g, "");
  return letters.length === 8 ? `${letters.slice(0, 4)}-${letters.slice(4)}` : null;
}

const isUniqueViolation = (e: unknown) => e instanceof Error && "code" in e && e.code === "23505";

export function deviceRoutes(s: OAuthShared) {
  const { db, log, now } = s;

  /** POST /oauth/device_authorization. */
  async function authorization(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!s.allow("device_authorization", req, res)) return;
    const form = await s.readForm(req);
    const clientId = s.clientIdOf(req, form);
    const client = clientId ? await getClient(db, clientId) : null;
    if (!clientId || !client) {
      s.oauthError(res, 401, "invalid_client", "this client is not registered");
      return;
    }
    if (!client.grantTypes.includes(DEVICE_GRANT)) {
      s.oauthError(res, 400, "unauthorized_client", "this client did not register the device grant");
      return;
    }
    if (form.get("resource") !== s.resourceUrl()) {
      s.oauthError(res, 400, "invalid_target", "resource must be this server's /mcp URL");
      return;
    }
    // The person is not known yet: the admin check waits for the device page.
    const r = requestedScopes(form.get("scope"), { grantable: s.config.web.mcp.admin_scope_grantable, admin: null });
    if ("error" in r) {
      s.oauthError(res, 400, r.error, "a requested scope cannot be granted");
      return;
    }
    const deviceCode = randomBytes(32).toString("base64url");
    const at = now();
    let userCode = "";
    for (let attempt = 0; ; attempt++) {
      userCode = newUserCode();
      try {
        await insertDeviceCode(db, { hash: hashToken(deviceCode), userCode, clientId, scopes: r.scopes, resource: s.resourceUrl(), expiresAt: new Date(at.getTime() + DEVICE_TTL_S * 1000) });
        break;
      } catch (e) {
        if (!isUniqueViolation(e) || attempt >= 4) throw e;
      }
    }
    log({ event: "mcp_device_authorize", client_id: clientId, scopes: r.scopes });
    const verification = `${s.publicUrl()}/oauth/device`;
    s.json(res, 200, {
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: verification,
      verification_uri_complete: `${verification}?user_code=${encodeURIComponent(userCode)}`,
      expires_in: DEVICE_TTL_S,
      interval: DEVICE_INTERVAL_S,
    });
  }

  const enterCodePage = (res: ServerResponse, status: number, message: string) =>
    sendPage(res, status, "Connect a device", message);

  /** GET and POST /oauth/device (behind the login gate). */
  async function page(req: IncomingMessage, res: ServerResponse, url: URL, user: WebUser): Promise<void> {
    if (!s.allow("authorize", req, res)) return;
    const post = req.method === "POST";
    const p = post ? await s.readForm(req) : url.searchParams;
    const typed = p.get("user_code");
    if (!post && !typed) {
      // The form to type the code into: a GET back here with user_code.
      res.writeHead(200, PAGE_HEADERS).end(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Connect a device</title></head><body><h1>Connect a device</h1><form method="get" action="/oauth/device"><label>Code shown by the app: <input name="user_code" autocomplete="off"></label> <button type="submit">Continue</button></form></body></html>`,
      );
      return;
    }
    const userCode = normalizeUserCode(typed);
    const row = userCode ? await findDeviceByUserCode(db, userCode) : null;
    const at = now();
    if (!userCode || !row || row.approvedAt || row.deniedAt || row.usedAt || at.getTime() >= row.expiresAt.getTime()) {
      enterCodePage(res, 400, "That code is unknown, already used or expired. Start again from the app.");
      return;
    }
    const admin = isAdmin(user.email, s.auth());
    const grantable = s.config.web.mcp.admin_scope_grantable;
    // The same scope rules as the authorize request, now that the person is known.
    const r = requestedScopes(row.scopes.join(" "), { grantable, admin });
    if ("error" in r) {
      // Change nothing: this branch runs before any nonce check (a GET, or a POST from another site, can reach it), so the
      // code stays pending for someone who may grant it (an admin) or until it expires.
      log({ event: "mcp_consent", flow: "device", client_id: row.clientId, outcome: "invalid_scope", ...emailForLog(user.email) });
      enterCodePage(res, 400, "The app asked for access you cannot grant (invalid_scope).");
      return;
    }
    const client = await getClient(db, row.clientId);
    const fields = { person: user.email, user_code: userCode, client_id: row.clientId, scope: r.scopes.join(" ") };
    const offered = offeredScopes(r.scopes, { grantable, admin });
    if (!post) {
      const nonce = await signNonce(s.sealer, fields, 10 * 60);
      sendConsent(res, { action: "/oauth/device", clientName: client?.name ?? "unknown app", redirectHost: null, userCode, scopes: offered, person: user.email, hidden: { user_code: userCode, nonce } });
      return;
    }
    const opened = await openNonce(s.sealer, p.get("nonce") ?? undefined, fields);
    if (!opened.ok) {
      log({ event: "mcp_consent", flow: "device", client_id: row.clientId, outcome: "bad_nonce", detail: opened.reason, ...emailForLog(user.email) });
      enterCodePage(res, 400, "This consent page is stale or was not made for you. Open it again.");
      return;
    }
    const approved = approvedScopes(offered, p.getAll("scope_ok"));
    if (p.get("decision") !== "approve" || !approved.length) {
      const denied = await denyDevice(db, userCode, at);
      log({ event: "mcp_consent", flow: "device", client_id: row.clientId, outcome: denied ? "denied" : "stale", ...emailForLog(user.email) });
      if (!denied) enterCodePage(res, 400, "That code is no longer pending. Start again from the app.");
      else enterCodePage(res, 200, "Denied. The app gets no access.");
      return;
    }
    const ok = await approveDevice(db, userCode, user.email, user.domain, approved, at);
    log({ event: "mcp_consent", flow: "device", client_id: row.clientId, outcome: ok ? "approved" : "stale", scopes: approved, ...emailForLog(user.email) });
    if (!ok) enterCodePage(res, 400, "That code is no longer pending. Start again from the app.");
    else enterCodePage(res, 200, "Approved. You can go back to the app.");
  }

  /** The token endpoint's device_code grant (the client id is already resolved as step 2 says). */
  async function tokenGrant(res: ServerResponse, form: URLSearchParams, clientId: string): Promise<void> {
    const at = now();
    const hash = hashToken(form.get("device_code") ?? "");
    type Out = { ok: { grant: GrantRow; tokens: IssuedTokens } } | { fail: "bad_code" | "wrong_client" } | { answer: "access_denied" | "expired_token" | "slow_down" | "authorization_pending" };
    const out = await inTransaction(db, log, "mcp device token", async (c): Promise<Out> => {
      const claimed = await claimDeviceCode(c, hash, clientId, at);
      if (claimed) return { ok: await s.newGrant(c, { clientId, ...claimed }, at) };
      // Zero rows: read the row to choose the answer. A wrong client's poll changes nothing.
      const row = await peekDeviceCode(c, hash);
      if (!row || row.usedAt) return { fail: "bad_code" };
      if (row.clientId !== clientId) return { fail: "wrong_client" };
      if (row.deniedAt) return { answer: "access_denied" };
      if (at.getTime() >= row.expiresAt.getTime()) return { answer: "expired_token" };
      const tooSoon = row.lastPolledAt != null && at.getTime() - row.lastPolledAt.getTime() < DEVICE_INTERVAL_S * 1000;
      await touchDevicePoll(c, hash, at);
      return { answer: tooSoon ? "slow_down" : "authorization_pending" };
    });
    if ("ok" in out) {
      log({ event: "mcp_token_issued", grant_type: "device_code", grant_id: out.ok.grant.id, client_id: clientId, scopes: out.ok.grant.scopes, ...emailForLog(out.ok.grant.person) });
      s.sendTokens(res, out.ok.grant, out.ok.tokens, at);
      return;
    }
    if ("fail" in out) {
      s.authFailed(out.fail, { grant_type: "device_code", client_id: clientId });
      s.oauthError(res, 400, "invalid_grant");
      return;
    }
    s.oauthError(res, 400, out.answer);
  }

  return { authorization, page, tokenGrant };
}
