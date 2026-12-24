import type { ServerResponse } from "node:http";
import { escapeHtml } from "../dashboard/html.ts";
import { SCOPES, type Scope } from "./types.ts";

/**
 * The consent screen (spec section 7 step 4) and the scope rules (step 3) that the authorize request, the consent POST,
 * the device authorization and the device page share. The page has no scripts, so a test (or a bot owner's terminal)
 * can post it with plain HTTP. Everything the client chose (its name, its redirect host) is escaped and the name is
 * labelled as unverified.
 */

/** Pathfinder's hardening for every MCP page: no framing, no scripts, no referrer, never cached. */
export const PAGE_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  // No form-action: the consent POST answers with a redirect to the client's registered URI, which form-action would block.
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; script-src 'none'",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

const ADMIN_SCOPES: readonly Scope[] = ["highwater:admin", "highwater:operate"];

/** What each scope gives, in plain words. */
const SCOPE_TEXT: Record<Scope, string> = {
  "highwater:read": "Read spend, budgets, alerts and data freshness (the view every signed-in person has).",
  "highwater:admin": "Admin only: also read admin-only fields (cardholders, personal-looking charges, excluded spend).",
  "highwater:operate": "Admin only: request a collector run and acknowledge alerts.",
};

/**
 * The scopes a request asks for (step 3): a scope outside the `highwater:` namespace is ignored; nothing left means
 * `highwater:read`; an unknown `highwater:*` scope is invalid_scope; admin or operate is invalid_scope unless
 * `admin_scope_grantable` is true and (once the person is known) the person is a current admin. `admin: null` means the
 * person is not known yet (device authorization): the admin check then waits for the device page.
 */
export function requestedScopes(raw: string | null | undefined, o: { grantable: boolean; admin: boolean | null }): { scopes: Scope[] } | { error: "invalid_scope" } {
  const asked = (raw ?? "").split(/\s+/).filter((s) => s.startsWith("highwater:"));
  const out: Scope[] = [];
  for (const s of asked) {
    if (!(SCOPES as readonly string[]).includes(s)) return { error: "invalid_scope" };
    const scope = s as Scope;
    if (ADMIN_SCOPES.includes(scope) && (!o.grantable || o.admin === false)) return { error: "invalid_scope" };
    if (!out.includes(scope)) out.push(scope);
  }
  return { scopes: out.length ? out : ["highwater:read"] };
}

/** The boxes the page shows for `requested`: read always; admin and operate only to a current admin, only when grantable. */
export function offeredScopes(requested: Scope[], o: { grantable: boolean; admin: boolean }): Scope[] {
  return requested.filter((s) => !ADMIN_SCOPES.includes(s) || (o.grantable && o.admin));
}

/** The scopes the person ticked, kept only when offered (a box the page did not show can never be granted). */
export function approvedScopes(offered: Scope[], ticked: string[]): Scope[] {
  return offered.filter((s) => ticked.includes(s));
}

export interface ConsentPage {
  /** Where the form posts (a path on this server). */
  action: string;
  /** client_name as registered: given by the app, never verified. */
  clientName: string;
  /** The host the code goes back to, shown large; null for the device grant (no redirect). */
  redirectHost: string | null;
  /** The device grant's user code, shown so the person can match it to the device (RFC 8628 section 5.4). */
  userCode?: string;
  /** The boxes to show (offeredScopes). */
  scopes: Scope[];
  /** The signed-in person (their own address, shown so they know which account approves). */
  person: string;
  /** Hidden form fields: the request's parameters and the nonce. */
  hidden: Record<string, string>;
}

function shell(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#111}.host{font-size:1.6rem;font-weight:700;word-break:break-all}.note{color:#555;font-size:.9rem}label{display:block;margin:.5rem 0}button{font-size:1rem;margin-right:1rem;padding:.4rem 1rem}</style></head><body>
${body}
</body></html>`;
}

/** The consent page: one box per offered scope, read ticked, admin and operate never pre-checked. */
export function consentHtml(p: ConsentPage): string {
  const boxes = p.scopes
    .map((s) => `<label><input type="checkbox" name="scope_ok" value="${escapeHtml(s)}"${s === "highwater:read" ? " checked" : ""}> <code>${escapeHtml(s)}</code>: ${escapeHtml(SCOPE_TEXT[s])}</label>`)
    .join("\n");
  const hidden = Object.entries(p.hidden)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join("\n");
  const where = p.redirectHost
    ? `<p>After you approve, access goes back to:</p><p class="host">${escapeHtml(p.redirectHost)}</p>`
    : `<p>This is a device sign-in: the app waits for your answer and has no address to send you back to.</p>${
        p.userCode ? `<p>Code for this request:</p><p class="host">${escapeHtml(p.userCode)}</p><p>Only approve if your device shows this same code.</p>` : ""
      }`;
  return shell(
    "Allow access?",
    `<h1>Allow an app to use highwater as you?</h1>
<p>App: <strong>${escapeHtml(p.clientName)}</strong> <span class="note">(name given by the app, not verified)</span></p>
${where}
<p>Signed in as ${escapeHtml(p.person)}. The app gets what you tick below, never more than you can see today. Results are internal data of this organization: only approve an app whose output stays where you could share it.</p>
<form method="post" action="${escapeHtml(p.action)}">
${hidden}
${boxes}
<p><button type="submit" name="decision" value="approve">Approve</button><button type="submit" name="decision" value="deny">Deny</button></p>
</form>`,
  );
}

/** A plain page (no redirect): errors for an unknown client or redirect, and the device grant's answers. */
export function sendPage(res: ServerResponse, status: number, title: string, message: string): void {
  res.writeHead(status, PAGE_HEADERS).end(shell(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`));
}

export function sendConsent(res: ServerResponse, p: ConsentPage): void {
  res.writeHead(200, PAGE_HEADERS).end(consentHtml(p));
}
