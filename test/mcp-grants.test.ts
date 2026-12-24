/**
 * The /grants page on the real surface: real Postgres 18 with the highwater_mcp login, the real login gate over real
 * HTTP (mountGated with oauthRoutes to mint grants through the SDK's OAuth flow, and grantsRoutes). Spec section 12
 * rows: "Revocation" (/grants part, database effect) and "Admin revoke all" (database part). The "next /mcp call is
 * 401 revoked" half of both rows is proven with /mcp in S09.
 */
import assert from "node:assert/strict";
import { request } from "node:http";
import { after, describe, test } from "node:test";
import { grantsRoutes } from "../src/mcp/grants.ts";
import { signNonce } from "../src/mcp/nonce.ts";
import { oauthRoutes } from "../src/mcp/oauth.ts";
import { DEFAULT_ADMIN, mcpBase, mountGated, oauthOnly, REGULAR, signInAs, type McpTarget } from "./mcp-helpers.ts";

const DB = process.env.TEST_DATABASE_URL;
const open: McpTarget[] = [];
after(async () => {
  for (const t of open.splice(0)) await t.close();
});

async function target(): Promise<McpTarget> {
  const base = await mcpBase({ dbUrl: DB ?? "" });
  const common = { config: base.config, mcpDb: base.mcp, log: base.log, now: base.now, sealer: base.sealer };
  const t = await mountGated(base, [oauthRoutes({ ...common, cloudflareOn: false }), grantsRoutes(common)]);
  open.push(t);
  return t;
}

const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e] ?? _);

interface PageForm {
  action: string;
  fields: Record<string, string>;
}

/** Every form on the page: its action and hidden fields. */
function forms(html: string): PageForm[] {
  const out: PageForm[] = [];
  for (const m of html.matchAll(/<form method="post" action="([^"]*)">(.*?)<\/form>/gs)) {
    const fields: Record<string, string> = {};
    for (const h of m[2].matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)) fields[unescape(h[1])] = unescape(h[2]);
    out.push({ action: unescape(m[1]), fields });
  }
  return out;
}

async function getPage(t: McpTarget, cookie: string): Promise<{ status: number; html: string; headers: Headers }> {
  const r = await fetch(`${t.url}/grants`, { redirect: "manual", headers: { cookie } });
  return { status: r.status, html: await r.text(), headers: r.headers };
}

async function post(t: McpTarget, cookie: string, f: PageForm): Promise<{ status: number; location: string | null; text: string }> {
  const r = await fetch(`${t.url}${f.action}`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(f.fields) });
  return { status: r.status, location: r.headers.get("location"), text: await r.text() };
}

/**
 * POST `parts` as separate chunked writes over a real socket, back to back. Settles once the response has ended and
 * the upload has finished or failed: `upload` is "sent" when every byte was written and the request ended, else the
 * socket error's code (the server dropped the connection mid-body).
 */
function postInParts(t: McpTarget, cookie: string, path: string, parts: Buffer[]): Promise<{ status: number; text: string; upload: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(`${t.url}${path}`);
    let response: { status: number; text: string } | null = null;
    let upload: string | null = null;
    // A reset can follow the last write handed to the kernel, so settle 200 ms after both ends, an error overriding "sent".
    const settle = () => {
      if (response && upload) setTimeout(() => response && resolve({ ...response, upload: upload ?? "" }), 200);
    };
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded", "transfer-encoding": "chunked" } }, (res) => {
      const got: Buffer[] = [];
      res.on("data", (c: Buffer) => got.push(c));
      res.on("end", () => {
        response = { status: res.statusCode ?? 0, text: Buffer.concat(got).toString("utf8") };
        settle();
      });
      res.on("error", () => undefined);
    });
    req.on("error", (e: NodeJS.ErrnoException) => {
      const first = upload === null;
      upload = e.code ?? e.message;
      if (response) {
        if (first) settle();
      }
      else reject(e);
    });
    req.on("finish", () => {
      upload ??= "sent";
      settle();
    });
    req.setTimeout(5000, () => req.destroy(new Error("timed out")));
    req.flushHeaders();
    for (const p of parts) req.write(p);
    req.end();
  });
}

const grantRows = async (t: McpTarget) =>
  (await t.base.owner.query<{ id: string; person: string; revoked_at: Date | null; revoked_reason: string | null }>("select id, person, revoked_at, revoked_reason from mcp_grant order by id")).rows.map((r) => ({
    id: Number(r.id),
    person: r.person,
    revoked: r.revoked_at != null,
    reason: r.revoked_reason,
  }));

describe("/grants", { skip: DB ? false : "TEST_DATABASE_URL is not set" }, () => {
  test("lists own grants, admins see all; own revoke, refused revokes change nothing, admin revoke and revoke all", async () => {
    const t = await target();
    // Mint grants through the real OAuth flow: one for the admin, two for the regular person (one with a hostile name).
    await oauthOnly(t, { as: DEFAULT_ADMIN, clientMetadata: { client_name: "Admin bot" } });
    await oauthOnly(t, { as: REGULAR, clientMetadata: { client_name: "Avery bot" } });
    await oauthOnly(t, { as: REGULAR, clientMetadata: { client_name: '<img src=x onerror="alert(1)">' } });
    const minted = await grantRows(t);
    assert.equal(minted.length, 3);
    const adminGrant = minted.find((g) => g.person === DEFAULT_ADMIN)?.id ?? 0;
    const [averyA, averyB] = minted.filter((g) => g.person === REGULAR).map((g) => g.id);

    // The regular person's page: their own two grants only, escaped and labelled unverified, with the consent headers.
    const avery = await signInAs(t, REGULAR);
    const page = await getPage(t, avery);
    assert.equal(page.status, 200, page.html.slice(0, 300));
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'; script-src 'none'/);
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.ok(!page.html.includes("<img src=x"), "the client name is escaped");
    assert.ok(page.html.includes("&lt;img src=x"), "the escaped client name is shown");
    assert.ok(page.html.includes("not verified"));
    assert.ok(!page.html.includes("Admin bot"), "a regular person never sees another person's grant");
    const own = forms(page.html);
    assert.deepEqual(own.map((f) => f.action), ["/grants/revoke", "/grants/revoke"]);
    assert.deepEqual(own.map((f) => Number(f.fields.grant_id)).sort(), [averyA, averyB].sort());

    // The admin's page: one own form, an admin form per grant, and Revoke all.
    const alex = await signInAs(t, DEFAULT_ADMIN);
    const adminPage = await getPage(t, alex);
    assert.equal(adminPage.status, 200);
    const adminForms = forms(adminPage.html);
    assert.equal(adminForms.filter((f) => f.action === "/grants/revoke").length, 1);
    assert.equal(adminForms.filter((f) => f.action === "/grants/admin/revoke").length, 3);
    assert.equal(adminForms.filter((f) => f.action === "/grants/admin/revoke-all").length, 1);

    // Own revoke: revoked_at set, reason user.
    const mine = own.find((f) => Number(f.fields.grant_id) === averyA);
    assert.ok(mine);
    const r1 = await post(t, avery, mine);
    assert.equal(r1.status, 303);
    assert.equal(r1.location, "/grants");
    assert.deepEqual((await grantRows(t)).find((g) => g.id === averyA), { id: averyA, person: REGULAR, revoked: true, reason: "user" });

    // A nonce moved onto the same person's other grant does not open (the person check would pass, so only the nonce's
    // grant binding refuses it): not_found, bad_nonce, nothing changes.
    const before = await grantRows(t);
    const badNonces = () => t.base.logs.filter((l) => l.event === "mcp_revoke" && l.detail === "bad_nonce").length;
    const nonceRefusals = badNonces();
    const moved = await post(t, avery, { action: "/grants/revoke", fields: { grant_id: String(averyB), nonce: mine.fields.nonce } });
    assert.equal(moved.status, 404);
    assert.match(moved.text, /not_found/);
    assert.equal(badNonces(), nonceRefusals + 1, "refused by the nonce, not a later check");
    assert.deepEqual(await grantRows(t), before);
    // A valid nonce for someone else's grant id: the person check refuses it (not_found), nothing changes.
    const forged = await signNonce(t.base.sealer, { person: REGULAR, action: "revoke", grant: String(adminGrant) }, 600);
    const notTheirs = await post(t, avery, { action: "/grants/revoke", fields: { grant_id: String(adminGrant), nonce: forged } });
    assert.equal(notTheirs.status, 404);
    assert.deepEqual(await grantRows(t), before);

    // A regular person posts the admin forms (a page loaded while they were an admin, then removed from
    // authorized_admins): isAdmin is checked at the POST, so both answer not_found and revoke nothing.
    const authCfg = t.base.config.web.auth;
    assert.ok(authCfg);
    authCfg.authorized_admins.push(REGULAR);
    const wasAdmin = forms((await getPage(t, avery)).html);
    authCfg.authorized_admins.splice(authCfg.authorized_admins.indexOf(REGULAR), 1);
    const adminOne = wasAdmin.find((f) => f.action === "/grants/admin/revoke" && Number(f.fields.grant_id) === adminGrant);
    const adminAll = wasAdmin.find((f) => f.action === "/grants/admin/revoke-all");
    assert.ok(adminOne && adminAll, "an admin's page carries the admin forms");
    const r2 = await post(t, avery, adminOne);
    assert.equal(r2.status, 404);
    assert.match(r2.text, /not_found/);
    const r3 = await post(t, avery, adminAll);
    assert.equal(r3.status, 404);
    assert.deepEqual(await grantRows(t), before, "a regular person's admin POST changes no row");

    // An admin's own nonce does not open for a second admin (bound to the session person): the second admin passes the
    // isAdmin check, so only the person binding refuses it. Both admin forms: not_found, bad_nonce, nothing changes.
    const stolenAll = adminForms.find((f) => f.action === "/grants/admin/revoke-all");
    const stolenOne = adminForms.find((f) => f.action === "/grants/admin/revoke" && Number(f.fields.grant_id) === adminGrant);
    assert.ok(stolenAll && stolenOne);
    authCfg.authorized_admins.push(REGULAR);
    try {
      const refusalsBefore = badNonces();
      assert.equal((await post(t, avery, stolenAll)).status, 404);
      assert.equal((await post(t, avery, stolenOne)).status, 404);
      assert.equal(badNonces(), refusalsBefore + 2, "refused by the nonce, not by not_admin");
    } finally {
      authCfg.authorized_admins.splice(authCfg.authorized_admins.indexOf(REGULAR), 1);
    }
    assert.deepEqual(await grantRows(t), before);

    // Admin revokes one grant (reason admin), then Revoke all: every live grant is revoked with reason admin;
    // the one the person revoked earlier keeps reason user.
    const one = adminForms.find((f) => f.action === "/grants/admin/revoke" && Number(f.fields.grant_id) === averyB);
    assert.ok(one);
    assert.equal((await post(t, alex, one)).status, 303);
    assert.equal((await grantRows(t)).find((g) => g.id === averyB)?.reason, "admin");
    await oauthOnly(t, { as: REGULAR, clientMetadata: { client_name: "Another bot" } });
    const freshAll = forms((await getPage(t, alex)).html).find((f) => f.action === "/grants/admin/revoke-all");
    assert.ok(freshAll);
    assert.equal((await post(t, alex, freshAll)).status, 303);
    const final = await grantRows(t);
    assert.ok(final.every((g) => g.revoked), "every grant is revoked");
    assert.deepEqual(
      final.map((g) => g.reason),
      final.map((g) => (g.id === averyA ? "user" : "admin")),
    );
    assert.equal(forms((await getPage(t, alex)).html).filter((f) => f.action !== "/grants/admin/revoke-all").length, 0, "revoked grants leave the page");

    // mcp_revoke log lines: grant id, reason, the person via emailForLog only (never the raw address).
    const revokes = t.base.logs.filter((l) => l.event === "mcp_revoke");
    assert.ok(revokes.some((l) => l.grant_id === averyA && l.reason === "user" && l.outcome === "revoked"));
    assert.ok(revokes.some((l) => l.grant_id === "all" && l.reason === "admin" && l.outcome === "revoked"));
    assert.ok(revokes.some((l) => l.detail === "not_admin"));
    for (const l of revokes) assert.ok(!JSON.stringify(l).includes("@example.com"), JSON.stringify(l));
  });

  test("the 4 KiB form cap counts bytes: a valid revoke padded past it with multibyte characters is refused", async () => {
    const t = await target();
    await oauthOnly(t, { as: REGULAR, clientMetadata: { client_name: "Avery bot" } });
    const avery = await signInAs(t, REGULAR);
    const mine = forms((await getPage(t, avery)).html).find((f) => f.action === "/grants/revoke");
    assert.ok(mine);
    // 1400 three-byte characters: 4200 bytes, past the cap, though under 4096 UTF-16 units with the real fields.
    const body = `${new URLSearchParams(mine.fields).toString()}&pad=${"€".repeat(1400)}`;
    assert.ok(body.length < 4096 && Buffer.byteLength(body, "utf8") > 4096);
    const r = await fetch(`${t.url}${mine.action}`, { method: "POST", redirect: "manual", headers: { cookie: avery, "content-type": "application/x-www-form-urlencoded" }, body });
    assert.equal(r.status, 404, "over the cap: not_found");
    assert.ok((await grantRows(t)).every((g) => !g.revoked), "nothing is revoked");
  });

  test("R2-01/R2-02: a form over the cap sent in several chunks gets the 404 page, not a reset socket", async () => {
    const t = await target();
    await oauthOnly(t, { as: REGULAR, clientMetadata: { client_name: "Avery bot" } });
    const avery = await signInAs(t, REGULAR);
    const mine = forms((await getPage(t, avery)).html).find((f) => f.action === "/grants/revoke");
    assert.ok(mine);
    // The real fields, then 1024 writes of 2 KiB padding back to back (2 MiB, more than the loopback socket buffers): past
    // the 4 KiB cap partway through, so body bytes are still in flight when the server stops reading.
    const parts = [Buffer.from(`${new URLSearchParams(mine.fields).toString()}&pad=`), ...Array.from({ length: 1024 }, () => Buffer.alloc(2048, "a"))];
    let outcome: { status: number; upload: string } | string;
    try {
      const r = await postInParts(t, avery, mine.action, parts);
      outcome = { status: r.status, upload: r.upload };
    } catch (e) {
      outcome = `request failed: ${(e as NodeJS.ErrnoException).code ?? String(e)}`;
    }
    assert.deepEqual(outcome, { status: 404, upload: "sent" }, "the not_found page arrives and the connection is not dropped mid-body");
    assert.ok((await grantRows(t)).every((g) => !g.revoked), "nothing is revoked");
    assert.ok(t.base.logs.some((l) => l.event === "mcp_revoke" && l.detail === "too_large"), "logged as too_large, not bad_request");
  });
});
