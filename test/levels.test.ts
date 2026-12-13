import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluate } from "../src/levels.ts";
import { Level } from "../src/types.ts";
import { NOW, watch } from "./helpers.ts";

const far = new Date("2027-01-01T00:00:00Z");

describe("evaluate: time to empty", () => {
  it("CRITICAL under 12 h", () => {
    const e = evaluate(watch({ limitUsd: 1000, remainingUsd: 40, spend24hUsd: 120, spend7dUsd: 140 }), NOW);
    assert.equal(e.level, Level.CRITICAL);
    assert.equal(e.hoursLeft, 8);
  });
  it("URGENT under 48 h", () => {
    assert.equal(evaluate(watch({ limitUsd: 1000, remainingUsd: 100, spend24hUsd: 60, spend7dUsd: 420 }), NOW).level, Level.URGENT);
  });
  it("WARN under 7 days", () => {
    assert.equal(evaluate(watch({ limitUsd: 600, remainingUsd: 300, spend24hUsd: 60, spend7dUsd: 420 }), NOW).level, Level.WARN);
  });
  it("OK beyond 7 days", () => {
    assert.equal(evaluate(watch({ limitUsd: 5000, remainingUsd: 4500, spend24hUsd: 60, spend7dUsd: 420 }), NOW).level, Level.OK);
  });
  it("uses the higher burn, so a spike shortens the forecast", () => {
    // 7 d avg says 10/day (60 h left on $25), the last 24 h says 100/day (6 h left)
    const e = evaluate(watch({ limitUsd: 1000, remainingUsd: 25, spend24hUsd: 100, spend7dUsd: 70 }), NOW);
    assert.equal(e.hoursLeft, 6);
    assert.equal(e.level, Level.CRITICAL);
  });
});

describe("evaluate: percent of limit", () => {
  it("WARN at 50% and 80%", () => {
    assert.equal(evaluate(watch({ limitUsd: 100, remainingUsd: 50 }), NOW).level, Level.WARN);
    assert.equal(evaluate(watch({ limitUsd: 100, remainingUsd: 20 }), NOW).level, Level.WARN);
  });
  it("URGENT at 95%", () => {
    assert.equal(evaluate(watch({ limitUsd: 100, remainingUsd: 5 }), NOW).level, Level.URGENT);
  });
  it("CRITICAL when an enforced limit is reached", () => {
    const e = evaluate(watch({ limitUsd: 100, remainingUsd: 0, spend24hUsd: 10 }), NOW);
    assert.equal(e.level, Level.CRITICAL);
    assert.equal(e.hoursLeft, 0);
  });
  it("only URGENT when an alert-only limit is passed", () => {
    assert.equal(evaluate(watch({ limitUsd: 100, remainingUsd: -10, enforced: false }), NOW).level, Level.URGENT);
  });
});

describe("evaluate: spikes (keys only)", () => {
  it("WARN when 24 h > 2x the 7 day average", () => {
    assert.equal(evaluate(watch({ spend24hUsd: 25, spend7dUsd: 70 }), NOW).level, Level.WARN);
  });
  it("URGENT when 24 h > 3x the 7 day average", () => {
    assert.equal(evaluate(watch({ spend24hUsd: 35, spend7dUsd: 70 }), NOW).level, Level.URGENT);
  });
  it("URGENT when one key spends over $300 in 24 h", () => {
    assert.equal(evaluate(watch({ spend24hUsd: 301, spend7dUsd: 2100 }), NOW).level, Level.URGENT);
  });
  it("does not apply spike rules to org limits", () => {
    assert.equal(evaluate(watch({ kind: "org_limit", spend24hUsd: 400, spend7dUsd: 700, limitUsd: 100000, remainingUsd: 90000 }), NOW).level, Level.OK);
  });
});

describe("evaluate: balances", () => {
  it("CRITICAL under $150 even with no spend data", () => {
    const e = evaluate(watch({ kind: "balance", remainingUsd: 108 }), NOW);
    assert.equal(e.level, Level.CRITICAL);
    assert.equal(e.pctUsed, null);
  });
  it("no percent rule for balances", () => {
    assert.equal(evaluate(watch({ kind: "balance", remainingUsd: 5000, spend24hUsd: 10, spend7dUsd: 70 }), NOW).level, Level.OK);
  });
});

describe("evaluate: reset before empty", () => {
  it("lowers the level by one when the limit resets first", () => {
    // $30 left, 31.7/day burn = 22.7 h left (URGENT); daily reset in 6.9 h -> WARN
    const resetAt = new Date("2026-12-10T00:00:00Z");
    const e = evaluate(watch({ limitUsd: 50, remainingUsd: 30, spend24hUsd: 20, spend7dUsd: 221.6, resetAt, resetLabel: "daily" }), NOW);
    assert.equal(e.resetBeforeEmpty, true);
    assert.equal(e.level, Level.WARN);
    assert.match(e.reasons.at(-1)!.text, /resets in 6\.9 h/);
  });
  it("does not lower when it runs dry first", () => {
    const e = evaluate(watch({ limitUsd: 500, remainingUsd: 40, spend24hUsd: 110, spend7dUsd: 950, resetAt: far }), NOW);
    assert.equal(e.resetBeforeEmpty, false);
    assert.equal(e.level, Level.CRITICAL);
  });
  it("does not lower a spike: a reset does not undo money already spent", () => {
    // $10,000 left at $600/day = 400 h (no runway reason); monthly reset in 6.9 h; $600 in 24 h on one key.
    const resetAt = new Date("2026-12-10T00:00:00Z");
    const e = evaluate(watch({ limitUsd: 20_000, remainingUsd: 10_000, spend24hUsd: 600, spend7dUsd: 4200, resetAt, resetLabel: "monthly" }), NOW);
    assert.equal(e.resetBeforeEmpty, true);
    assert.equal(e.level, Level.URGENT);
  });
  it("lowers only the runway reasons when a spike is also present", () => {
    // Runway URGENT (24.8 h left) lowered to WARN by the reset; a 2.2x spike (WARN) stays WARN.
    const resetAt = new Date("2026-12-10T00:00:00Z");
    const e = evaluate(watch({ limitUsd: 1000, remainingUsd: 300, spend24hUsd: 290, spend7dUsd: 924, resetAt, resetLabel: "monthly" }), NOW);
    assert.equal(e.resetBeforeEmpty, true);
    assert.equal(e.level, Level.WARN);
  });
  it("does not lower when the limit is already reached", () => {
    const resetAt = new Date("2026-12-10T00:00:00Z");
    assert.equal(evaluate(watch({ limitUsd: 50, remainingUsd: 0, spend24hUsd: 50, resetAt }), NOW).level, Level.CRITICAL);
  });
});

describe("evaluate: disabled keys", () => {
  it("CRITICAL when a key in use is disabled", () => {
    assert.equal(evaluate(watch({ disabled: true, spend7dUsd: 40 }), NOW).level, Level.CRITICAL);
  });
  it("ignores an old disabled key with no recent spend", () => {
    assert.equal(evaluate(watch({ disabled: true, spend24hUsd: 0, spend7dUsd: 0 }), NOW).level, Level.OK);
  });
});

describe("evaluate: missing data", () => {
  it("is OK with nothing known, and does not throw", () => {
    const e = evaluate(watch(), NOW);
    assert.equal(e.level, Level.OK);
    assert.equal(e.hoursLeft, null);
    assert.equal(e.burnPerDayUsd, null);
  });
  it("still uses percent when spend is unknown, and says it cannot forecast", () => {
    const e = evaluate(watch({ limitUsd: 100, remainingUsd: 4 }), NOW);
    assert.equal(e.level, Level.URGENT);
    assert.ok(e.reasons.some((r) => r.text.includes("cannot forecast")));
  });
  it("notes an unknown remaining amount", () => {
    const e = evaluate(watch({ limitUsd: 100, remainingUsd: null, spend24hUsd: 1, spend7dUsd: 7 }), NOW);
    assert.equal(e.level, Level.OK);
    assert.ok(e.reasons.some((r) => r.text.includes("remaining amount unknown")));
  });
});
