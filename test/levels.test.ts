import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluate } from "../src/levels.ts";
import { defaultChecks } from "../src/config/index.ts";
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
    assert.equal(evaluate(watch({ spend24hUsd: 250, spend7dUsd: 700 }), NOW).level, Level.WARN);
  });
  it("URGENT when 24 h > 3x the 7 day average", () => {
    assert.equal(evaluate(watch({ spend24hUsd: 280, spend7dUsd: 560 }), NOW).level, Level.URGENT);
  });
  it("URGENT when one key spends over $300 in 24 h", () => {
    assert.equal(evaluate(watch({ spend24hUsd: 301, spend7dUsd: 2100 }), NOW).level, Level.URGENT);
  });
  it("does not apply spike rules to org limits", () => {
    assert.equal(evaluate(watch({ kind: "org_limit", spend24hUsd: 400, spend7dUsd: 700, limitUsd: 100000, remainingUsd: 90000 }), NOW).level, Level.OK);
  });
});

describe("evaluate: balances", () => {
  it("a low balance with a tiny burn and years left is OK, not CRITICAL", () => {
    // $99.44 at about $0.105/day: about 950 days left. Under the $150 floor, but nowhere near empty.
    const e = evaluate(watch({ kind: "balance", remainingUsd: 99.44, spend24hUsd: 0.09, spend7dUsd: 0.7322 }), NOW);
    assert.ok(e.hoursLeft != null && e.hoursLeft / 24 > 900, `days left ${e.hoursLeft! / 24}`);
    assert.equal(e.level, Level.OK);
    assert.ok(!e.reasons.some((r) => r.text.includes("balance under")), JSON.stringify(e.reasons));
  });
  it("with spend known, a low balance follows the runway day thresholds", () => {
    // $50 at $30/day: 40 h left (< 48 h) -> URGENT.
    assert.equal(evaluate(watch({ kind: "balance", remainingUsd: 50, spend24hUsd: 30, spend7dUsd: 210 }), NOW).level, Level.URGENT);
    // $5 at $30/day: 4 h left (< 12 h) -> CRITICAL.
    assert.equal(evaluate(watch({ kind: "balance", remainingUsd: 5, spend24hUsd: 30, spend7dUsd: 210 }), NOW).level, Level.CRITICAL);
    // $100 at $30/day: 80 h left (< 7 days) -> WARN.
    assert.equal(evaluate(watch({ kind: "balance", remainingUsd: 100, spend24hUsd: 30, spend7dUsd: 210 }), NOW).level, Level.WARN);
  });
  it("with spend unknown, a balance under the floor is WARN at most", () => {
    const e = evaluate(watch({ kind: "balance", remainingUsd: 108 }), NOW);
    assert.equal(e.level, Level.WARN);
    assert.equal(e.pctUsed, null);
    assert.ok(e.reasons.some((r) => r.text.includes("balance under $150")), JSON.stringify(e.reasons));
  });
  it("with zero spend history, a balance under the floor is WARN at most", () => {
    assert.equal(evaluate(watch({ kind: "balance", remainingUsd: 20, spend24hUsd: 0, spend7dUsd: 0 }), NOW).level, Level.WARN);
  });
  it("a balance at or below $0 is CRITICAL", () => {
    assert.equal(evaluate(watch({ kind: "balance", remainingUsd: 0 }), NOW).level, Level.CRITICAL);
    assert.equal(evaluate(watch({ kind: "balance", remainingUsd: -3, spend24hUsd: 0.1, spend7dUsd: 0.7 }), NOW).level, Level.CRITICAL);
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
  const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
  const bucket = (hAgo: number, usd: number) => ({ startMs: Math.floor(ago(hAgo).getTime() / 3_600_000) * 3_600_000, usd });
  it("no alert for 7 day spend when the disabled time is unknown (it may all be from before)", () => {
    assert.equal(evaluate(watch({ disabled: true, spend24hUsd: 40, spend7dUsd: 400 }), NOW).level, Level.OK);
  });
  it("ignores an old disabled key with no recent spend", () => {
    assert.equal(evaluate(watch({ disabled: true, spend24hUsd: 0, spend7dUsd: 0, disabledAt: ago(48), disabledAtFrom: "first_seen" }), NOW).level, Level.OK);
  });
  it("hourly buckets: only buckets that start after the disable count; the disable's own hour does not", () => {
    const base = { disabled: true, spend24hUsd: 100, spend7dUsd: 1000, disabledAt: ago(5.5), disabledAtFrom: "provider" as const };
    assert.equal(evaluate(watch({ ...base, hourlySpend: [bucket(30, 400), bucket(6, 600)] }), NOW).level, Level.OK);
    assert.equal(evaluate(watch({ ...base, hourlySpend: [bucket(30, 400), bucket(5.5, 600)] }), NOW).level, Level.OK, "the bucket the disable falls in");
    const leak = evaluate(watch({ ...base, hourlySpend: [bucket(30, 400), bucket(2, 6)] }), NOW);
    assert.equal(leak.level, Level.CRITICAL);
    assert.ok(leak.reasons.some((r) => r.text === "key is disabled but spent $6.00 since it was disabled 5.5 h ago"), leak.reasons.map((r) => r.text).join("; "));
  });
  it("spend after the disable at or under the $0.01 floor is not news", () => {
    const base = { disabled: true, disabledAt: ago(10), disabledAtFrom: "first_seen" as const };
    assert.equal(evaluate(watch({ ...base, hourlySpend: [bucket(2, 0.004), bucket(1, 0.006)] }), NOW).level, Level.OK);
    assert.equal(evaluate(watch({ ...base, hourlySpend: [bucket(2, 0.02)] }), NOW).level, Level.CRITICAL);
  });
  it("a usage counter: its rise since the first sighting counts; a counter that went down is unknown", () => {
    const base = { disabled: true, spend24hUsd: 50, spend7dUsd: 300, disabledAt: ago(3), disabledAtFrom: "first_seen" as const };
    assert.equal(evaluate(watch({ ...base, usageUsd: 1000, usageAtDisabledUsd: 1000 }), NOW).level, Level.OK);
    assert.equal(evaluate(watch({ ...base, usageUsd: 1004, usageAtDisabledUsd: 1000 }), NOW).level, Level.CRITICAL);
    assert.equal(evaluate(watch({ ...base, usageUsd: 10, usageAtDisabledUsd: 1000 }), NOW).level, Level.OK, "counter reset, disabled under 24 h");
  });
  it("only 24 h and 7 day totals: the 24 h spend counts once the key has been disabled for 24 h, never before", () => {
    const base = { disabled: true, spend24hUsd: 50, spend7dUsd: 350, disabledAtFrom: "first_seen" as const };
    assert.equal(evaluate(watch({ ...base, disabledAt: ago(23) }), NOW).level, Level.OK, "the 24 h window still holds spend from before");
    assert.equal(evaluate(watch({ ...base, disabledAt: ago(24) }), NOW).level, Level.CRITICAL);
    assert.equal(evaluate(watch({ ...base, spend24hUsd: 0, disabledAt: ago(30) }), NOW).level, Level.OK);
    assert.equal(evaluate(watch({ ...base, spend24hUsd: null, disabledAt: ago(30) }), NOW).level, Level.OK, "missing data invents no alert");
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

describe("evaluate: a spike needs real money and some history (alert review, Dec 16, 2026)", () => {
  // The four shapes posted on pennies, as OpenAI keys. Each must post nothing.
  const pennies = [
    { name: "24 h $0.004, 7 d $0.004 (7.0x)", spend24hUsd: 0.004, spend7dUsd: 0.004 },
    { name: "24 h $0.01, 7 d $0.013 (5.4x)", spend24hUsd: 0.01, spend7dUsd: 0.013 },
    { name: "24 h $0.17, 7 d $0.17 (7.0x)", spend24hUsd: 0.17, spend7dUsd: 0.17 },
    { name: "24 h $3.79, 7 d $10.49 (2.5x)", spend24hUsd: 3.79, spend7dUsd: 10.49 },
  ];
  for (const p of pennies) {
    it(`no alert: ${p.name}`, () => {
      const e = evaluate(watch({ platform: "openai", id: "openai#key#key_fake", spend24hUsd: p.spend24hUsd, spend7dUsd: p.spend7dUsd }), NOW);
      assert.equal(e.level, Level.OK, e.reasons.map((r) => r.text).join("; "));
      assert.ok(!e.reasons.some((r) => /7 day average/.test(r.text)));
    });
  }
  it("no alert when all 7 day spend is in the last 24 h, even with real dollars (no history to compare)", () => {
    const e = evaluate(watch({ spend24hUsd: 200, spend7dUsd: 200 }), NOW);
    assert.equal(e.level, Level.OK, e.reasons.map((r) => r.text).join("; "));
  });
  it("no alert when 24 h is over 2x but less than $25 over the daily average", () => {
    // avg $10/day, 24 h $34: 3.4x, but only $24 over.
    const e = evaluate(watch({ spend24hUsd: 34, spend7dUsd: 70 }), NOW);
    assert.equal(e.level, Level.OK, e.reasons.map((r) => r.text).join("; "));
  });
  it("no URGENT below the floor: a 6x ratio on small dollars posts nothing", () => {
    // avg $3/day, 24 h $18: 6x, $15 over.
    assert.equal(evaluate(watch({ spend24hUsd: 18, spend7dUsd: 21 }), NOW).level, Level.OK);
  });
  it("still alerts on a real spike: 24 h $200 vs 7 d $280", () => {
    const e = evaluate(watch({ platform: "openai", spend24hUsd: 200, spend7dUsd: 280 }), NOW);
    assert.equal(e.level, Level.URGENT);
    assert.ok(e.reasons.some((r) => r.text === "24 h spend is 5.0x the 7 day average"));
  });
  it("the floor comes from config: checks.runway.spike_floor_usd", () => {
    const t = { ...defaultChecks().runway, spike_floor_usd: 10 };
    assert.equal(evaluate(watch({ spend24hUsd: 34, spend7dUsd: 70 }), NOW, t).level, Level.URGENT);
  });
  it("a used-up enforced limit is still CRITICAL on a penny key", () => {
    const e = evaluate(watch({ platform: "openai", limitUsd: 5, remainingUsd: 0, spend24hUsd: 0.17, spend7dUsd: 0.17 }), NOW);
    assert.equal(e.level, Level.CRITICAL);
    assert.ok(e.reasons.some((r) => r.text === "limit reached, requests are blocked"));
  });
});

describe("evaluate: a key under 48 h old gets no spike ratio, whatever the provider", () => {
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
  const why = (e: ReturnType<typeof evaluate>) => e.reasons.map((r) => r.text).join("; ");
  // $50 in the first 6 h, $100 in the last 24 h: history check passes, ~4.7x, ~$79 over the floor.
  const shape = { spend24hUsd: 100, spend7dUsd: 150 };
  for (const platform of ["openai", "openrouter", "anthropic"]) {
    it(`${platform}: no ratio for a key made 30 h ago`, () => {
      const e = evaluate(watch({ platform, ...shape, createdAt: hoursAgo(30) }), NOW);
      assert.equal(e.level, Level.OK, why(e));
      assert.ok(e.reasons.some((r) => r.text === "key is under 48 h old: no spike ratio"), why(e));
    });
  }
  it("the same spend on a key 48 h old or older is a spike", () => {
    assert.equal(evaluate(watch({ ...shape, createdAt: hoursAgo(48) }), NOW).level, Level.URGENT);
  });
  it("an unknown creation time keeps the history check (the same spend is a spike)", () => {
    assert.equal(evaluate(watch({ ...shape, createdAt: null }), NOW).level, Level.URGENT);
  });
  it("a creation time a few minutes ahead is clock skew (young); a day ahead is bad data (old)", () => {
    assert.equal(evaluate(watch({ ...shape, createdAt: hoursAgo(-0.05) }), NOW).level, Level.OK);
    assert.equal(evaluate(watch({ ...shape, createdAt: hoursAgo(-24) }), NOW).level, Level.URGENT);
  });
  it("other rules still apply to a young key: disabled and still spending, used-up limit, $300 in 24 h", () => {
    assert.equal(evaluate(watch({ ...shape, createdAt: hoursAgo(30), disabled: true, disabledAt: hoursAgo(10), hourlySpend: [{ startMs: hoursAgo(2).getTime(), usd: 5 }] }), NOW).level, Level.CRITICAL);
    assert.equal(evaluate(watch({ ...shape, createdAt: hoursAgo(30), limitUsd: 100, remainingUsd: 0 }), NOW).level, Level.CRITICAL);
    const big = evaluate(watch({ spend24hUsd: 400, spend7dUsd: 450, createdAt: hoursAgo(30) }), NOW);
    assert.equal(big.level, Level.URGENT);
    assert.ok(big.reasons.some((r) => r.text === "$400 in 24 h (> $300 on one key)"), why(big));
  });
  it("only keys: a balance's creation time is ignored", () => {
    const e = evaluate(watch({ kind: "balance", remainingUsd: 10_000, ...shape, createdAt: hoursAgo(30) }), NOW);
    assert.ok(!e.reasons.some((r) => /48 h old/.test(r.text)), why(e));
  });
});
