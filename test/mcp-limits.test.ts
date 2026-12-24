import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { connect } from "../src/db.ts";
import { keyedLimiter } from "../src/mcp/limits.ts";

describe("keyedLimiter (per grant)", () => {
  it("gives each key its own bucket of perMinute, refilled at perMinute per minute", () => {
    let t = 1_000_000;
    const limit = keyedLimiter(2, () => t);
    assert.deepEqual([limit("a").ok, limit("a").ok], [true, true]);
    assert.deepEqual(limit("a"), { ok: false, retryAfterS: 30 });
    assert.equal(limit("b").ok, true, "another key has its own bucket");
    t += 30_000;
    assert.equal(limit("a").ok, true, "half a minute refills one of two");
    assert.equal(limit("a").ok, false);
  });

  it("forgets a key idle past the sweep time, so its bucket starts full again and memory stays bounded", () => {
    let t = 0;
    const limit = keyedLimiter(1, () => t, 60_000);
    assert.equal(limit("a").ok, true);
    assert.equal(limit("a").ok, false);
    assert.equal(limit.size(), 1);
    t += 120_000;
    assert.equal(limit("b").ok, true, "a call sweeps idle keys");
    assert.equal(limit.size(), 1, "a was swept, only b is kept");
  });
});

/**
 * The MCP's limits: the read pool's statement timeout (real Postgres, runs when TEST_DATABASE_URL is set). Nothing
 * here drops or writes anything: it only asks the server for a setting.
 */
const URL_ = process.env.TEST_DATABASE_URL;

describe("MCP read pool statement timeout (Postgres)", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  it("connect(url, log, { statementTimeoutMs }) sets statement_timeout on every connection; without it the server default stays", async () => {
    const timed = connect(URL_ ?? "", () => {}, { statementTimeoutMs: 5000 });
    const plain = connect(URL_ ?? "");
    try {
      assert.equal((await timed.query<{ statement_timeout: string }>("show statement_timeout")).rows[0].statement_timeout, "5s");
      assert.equal((await plain.query<{ statement_timeout: string }>("show statement_timeout")).rows[0].statement_timeout, "0");
      await assert.rejects(timed.query("select pg_sleep(6)"), (e: Error & { code?: string }) => e.code === "57014");
    } finally {
      await timed.end();
      await plain.end();
    }
  });
});
