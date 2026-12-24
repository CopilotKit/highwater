/**
 * principal.ts and audit.ts units (spec section 12 "Other tests": principal.ts scope times role). The real-surface
 * proofs of step 8 (reasons, order, re-check) are in test/mcp-server.test.ts.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { z } from "zod";
import { auditKeyFrom, projectArgs, registerGuard } from "../src/mcp/audit.ts";
import { bearerOf, flagsFor, mayRun } from "../src/mcp/principal.ts";
import type { Principal, Scope } from "../src/mcp/types.ts";
import { REGULAR } from "./mcp-helpers.ts";
import { accessLists, configWith, DEFAULT_ADMIN, SESSION_SECRET, WEB } from "./web-helpers.ts";

const config = configWith(WEB("http://127.0.0.1:1", accessLists([DEFAULT_ADMIN, REGULAR], [DEFAULT_ADMIN])));
const ALL: Scope[] = ["highwater:read", "highwater:admin", "highwater:operate"];
const principal = (person: string, scopes: Scope[]): Principal => ({ person, clientId: "c", grantId: 1, scopes, ...flagsFor(scopes, person, config) });

describe("principal: scope times role", () => {
  const tools = {
    read: { scope: "highwater:read" as Scope, adminOnly: false },
    adminOnly: { scope: "highwater:read" as Scope, adminOnly: true },
    admin: { scope: "highwater:admin" as Scope, adminOnly: true },
    operate: { scope: "highwater:operate" as Scope, adminOnly: false },
  };
  // [person, scopes, admin flag, operate flag, may run read/adminOnly/admin/operate]
  const table: [string, Scope[], boolean, boolean, [boolean, boolean, boolean, boolean]][] = [
    [REGULAR, ["highwater:read"], false, false, [true, false, false, false]],
    [REGULAR, ALL, false, false, [true, false, false, false]],
    [DEFAULT_ADMIN, ["highwater:read"], false, false, [true, false, false, false]],
    [DEFAULT_ADMIN, ["highwater:read", "highwater:admin"], true, false, [true, true, true, false]],
    [DEFAULT_ADMIN, ["highwater:read", "highwater:operate"], false, true, [true, false, false, true]],
    [DEFAULT_ADMIN, ALL, true, true, [true, true, true, true]],
    // Without highwater:read, a read-scoped tool is denied even when it is admin-only; an admin-scoped tool runs.
    [DEFAULT_ADMIN, ["highwater:admin"], true, false, [false, false, true, false]],
  ];
  for (const [person, scopes, admin, operate, may] of table) {
    test(`${person} with ${scopes.join(" ")}`, () => {
      const p = principal(person, scopes);
      assert.equal(p.admin, admin);
      assert.equal(p.operate, operate);
      assert.deepEqual([mayRun(p, tools.read), mayRun(p, tools.adminOnly), mayRun(p, tools.admin), mayRun(p, tools.operate)], may);
    });
  }

  test("the flags follow today's config: an admin removed from authorized_admins loses them", () => {
    const auth = config.web.auth;
    assert.ok(auth);
    const before = auth.authorized_admins;
    auth.authorized_admins = [];
    try {
      assert.deepEqual(flagsFor(ALL, DEFAULT_ADMIN, config), { admin: false, operate: false });
    } finally {
      auth.authorized_admins = before;
    }
    assert.deepEqual(flagsFor(ALL, DEFAULT_ADMIN, config), { admin: true, operate: true });
  });

  test("bearerOf", () => {
    assert.equal(bearerOf("Bearer hwat_abc"), "hwat_abc");
    assert.equal(bearerOf("bearer   hwat_abc "), "hwat_abc");
    assert.equal(bearerOf("Basic abc"), null);
    assert.equal(bearerOf(undefined), null);
  });
});

describe("audit projection", () => {
  const key = auditKeyFrom(SESSION_SECRET);
  test("keep fields as given, text fields as length and HMAC (equal values group)", () => {
    const a = projectArgs({ month: "keep", q: "text" }, { month: "2026-11", q: "SENTINEL-arg-q-7f3a" }, key);
    const b = projectArgs({ month: "keep", q: "text" }, { q: "SENTINEL-arg-q-7f3a" }, key);
    assert.equal(a.month, "2026-11");
    assert.deepEqual(a.q, b.q);
    assert.equal((a.q as { len: number }).len, 19);
    assert.equal(JSON.stringify(a).includes("SENTINEL"), false);
    assert.notDeepEqual(projectArgs({ q: "text" }, { q: "x" }, auditKeyFrom("another-secret-0123456789abcdef0123")).q, projectArgs({ q: "text" }, { q: "x" }, key).q);
  });
  test("a tool cannot be registered without a projection for every input field", () => {
    assert.throws(() => registerGuard({ name: "t", input: { a: z.string(), b: z.string() }, audit: { a: "keep" } }), /no audit projection for b/);
    registerGuard({ name: "t", input: { a: z.string() }, audit: { a: "text" } });
  });
});
