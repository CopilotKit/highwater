import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decide, failureAlertDue } from "../src/dedupe.ts";
import { Level } from "../src/types.ts";

const t0 = new Date("2026-12-09T17:00:00Z");
const h = (n: number) => new Date(t0.getTime() + n * 3_600_000);

describe("decide", () => {
  it("sends the first non-OK level", () => {
    assert.equal(decide(null, Level.WARN, t0).send, true);
  });
  it("never sends OK", () => {
    assert.equal(decide(null, Level.OK, t0).send, false);
  });
  it("does not resend the same level", () => {
    const a = decide(null, Level.WARN, t0).next;
    assert.equal(decide(a, Level.WARN, h(1)).send, false);
    assert.equal(decide(a, Level.WARN, h(48)).send, false);
  });
  it("sends when the level goes up", () => {
    const a = decide(null, Level.WARN, t0).next;
    const b = decide(a, Level.CRITICAL, h(1));
    assert.equal(b.send, true);
    assert.equal(b.next.sentLevel, Level.CRITICAL);
  });
  it("never reposts an unchanged URGENT or CRITICAL, however long it stays (alert review, Dec 16, 2026)", () => {
    for (const level of [Level.URGENT, Level.CRITICAL]) {
      const a = decide(null, level, t0).next;
      for (const n of [23, 24, 48, 24 * 30]) assert.equal(decide(a, level, h(n)).send, false, `level ${level} after ${n} h`);
    }
  });
  it("is quiet going down, then alerts again on the next rise", () => {
    const a = decide(null, Level.URGENT, t0).next;
    const down = decide(a, Level.WARN, h(1));
    assert.equal(down.send, false);
    assert.equal(down.next.level, Level.WARN);
    assert.equal(down.next.sentAt, a.sentAt);
    assert.equal(decide(down.next, Level.URGENT, h(2)).send, true);
  });
  it("forgets the level after it goes back to OK", () => {
    const a = decide(null, Level.WARN, t0).next;
    const ok = decide(a, Level.OK, h(1)).next;
    assert.equal(decide(ok, Level.WARN, h(2)).send, true);
  });
});

describe("failureAlertDue", () => {
  it("is due from the third failure in a row until the WARN is posted", () => {
    assert.deepEqual([1, 2, 3, 4, 5].map((n) => failureAlertDue(n, false)), [false, false, true, true, true]);
    assert.deepEqual([3, 4, 5].map((n) => failureAlertDue(n, true)), [false, false, false]);
  });
});
