/** The origin lock's parts (src/cloudflare.ts): the flag, the header check and the client address. SYNTHETIC values only. */
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { describe, it } from "node:test";
import { checkOrigin, clientIp, cloudflareLock, originAuthMatches } from "../src/cloudflare.ts";
import { ConfigError } from "../src/config/index.ts";

const SECRET = "synthetic-origin-secret-0123456789abcdef"; // gitleaks:allow (synthetic)
const req = (headers: Record<string, string>, remoteAddress = "10.0.0.7") => ({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage;

describe("HIGHWATER_CLOUDFLARE: the flag", () => {
  it("U1: unset, empty or 0 is off, whatever the secret", () => {
    for (const flag of [undefined, "", " ", "0"]) assert.equal(cloudflareLock({ HIGHWATER_CLOUDFLARE: flag, HIGHWATER_CLOUDFLARE_SECRET: SECRET }), null, String(flag));
  });

  it("U2: 1 enforces, log watches", () => {
    assert.deepEqual(cloudflareLock({ HIGHWATER_CLOUDFLARE: "1", HIGHWATER_CLOUDFLARE_SECRET: SECRET }), { mode: "enforce", secret: SECRET });
    assert.deepEqual(cloudflareLock({ HIGHWATER_CLOUDFLARE: "log", HIGHWATER_CLOUDFLARE_SECRET: SECRET }), { mode: "log", secret: SECRET });
  });

  it("U3: on without a secret, or an unknown value, is a config error naming the variable (never off by mistake)", () => {
    for (const env of [{ HIGHWATER_CLOUDFLARE: "1" }, { HIGHWATER_CLOUDFLARE: "log", HIGHWATER_CLOUDFLARE_SECRET: " " }]) assert.throws(() => cloudflareLock(env), (e: unknown) => e instanceof ConfigError && /HIGHWATER_CLOUDFLARE_SECRET/.test(e.message));
    for (const flag of ["true", "yes", "enforce", "2"]) assert.throws(() => cloudflareLock({ HIGHWATER_CLOUDFLARE: flag, HIGHWATER_CLOUDFLARE_SECRET: SECRET }), /must be 0, 1 or log/, flag);
  });
});

describe("X-Origin-Auth and the client address", () => {
  it("U4: the header must be exactly the secret", () => {
    assert.ok(originAuthMatches(SECRET, SECRET));
    for (const h of [undefined, "", "wrong", `${SECRET} `, SECRET.slice(1), [SECRET, SECRET]]) assert.equal(originAuthMatches(h, SECRET), false, String(h));
    assert.equal(originAuthMatches("", ""), false, "an empty secret matches nothing");
  });

  it("U5: the reason names whether a header came, never its value", () => {
    const lock = { mode: "enforce" as const, secret: SECRET };
    assert.deepEqual(checkOrigin(req({}), lock), { ok: false, reason: "no_header" });
    assert.deepEqual(checkOrigin(req({ "x-origin-auth": "nope" }), lock), { ok: false, reason: "wrong_header" });
    assert.deepEqual(checkOrigin(req({ "x-origin-auth": SECRET }), lock), { ok: true });
  });

  it("U6: CF-Connecting-IP only after a passed check; the socket peer after a failed one; nothing when the lock never ran", () => {
    const lock = { mode: "log" as const, secret: SECRET };
    const unchecked = req({ "cf-connecting-ip": "203.0.113.9" });
    assert.equal(clientIp(unchecked), undefined);
    const passed = req({ "x-origin-auth": SECRET, "cf-connecting-ip": "203.0.113.9" });
    checkOrigin(passed, lock);
    assert.equal(clientIp(passed), "203.0.113.9");
    const v6 = req({ "x-origin-auth": SECRET, "cf-connecting-ip": "2001:db8::9" });
    checkOrigin(v6, lock);
    assert.equal(clientIp(v6), "2001:db8::9");
    const failed = req({ "x-origin-auth": "nope", "cf-connecting-ip": "203.0.113.9" });
    checkOrigin(failed, lock);
    assert.equal(clientIp(failed), "10.0.0.7");
    const junk = req({ "x-origin-auth": SECRET, "cf-connecting-ip": "203.0.113.9, 198.51.100.1" });
    checkOrigin(junk, lock);
    assert.equal(clientIp(junk), "10.0.0.7", "not an address: the socket peer");
  });
});
