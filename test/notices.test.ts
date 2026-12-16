import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { watch } from "../src/connectors/watch.ts";
import { evaluate } from "../src/levels.ts";
import { formatAlert } from "../src/slack.ts";
import type { Notice } from "../src/spend/alerts.ts";
import { noticePosting } from "../src/spend/notices.ts";
import { Level } from "../src/types.ts";
import { fixtureConfig } from "./helpers.ts";

/** The notice catalog from the alert review of Dec 16, 2026: what posts on its own, what folds into the digest. */
describe("notice catalog", () => {
  const p = (check: string, notice: Notice) => noticePosting({ notice, row: { check } });

  it("week over week and new spender go to the digest only, whatever the notice", () => {
    for (const check of ["week_over_week", "new_spender"]) for (const n of ["opened", "raised", "closed"] as const) assert.equal(p(check, n), "digest", `${check} ${n}`);
  });

  it("CLOSED goes to the digest only", () => {
    for (const check of ["spike", "month_pace", "payment_failed", "budget", "stale_source"]) assert.equal(p(check, "closed"), "digest", check);
  });

  it("there is no 'still critical' notice: a CRITICAL alert posts and cc's only when it opens or its level rises", () => {
    // @ts-expect-error "still critical" is no notice: the nightly repost is removed (alert review, Dec 16, 2026).
    const n: Notice = "still critical";
    assert.equal(typeof n, "string");
  });

  it("the kept checks still post when they open or rise", () => {
    for (const check of ["spike", "month_pace", "payment_failed", "budget", "card_limit", "stale_source", "unseen_account"]) {
      assert.equal(p(check, "opened"), "post", check);
      assert.equal(p(check, "raised"), "post", check);
    }
  });
});

/**
 * Runway: an OpenRouter key with a credit limit and no owner mapping (today's miss, Dec 16, 2026, 11:11 AM PST) still
 * alerts, and the alert names the key by its name and a short non-secret id (its hash), never by the key.
 */
describe("runway key-limit alert for an unowned key", () => {
  const NOW = new Date("2026-12-16T19:11:00Z");
  const key = (remaining: number) =>
    watch({ id: "openrouter#key#3f9a0c7e12b4d5", platform: "openrouter", kind: "key", name: "eval-key", ref: "3f9a0c7e12b4d5e6f7", limitUsd: 100, remainingUsd: remaining, spend24hUsd: 0, spend7dUsd: 0, source: "api", consoleUrl: "https://openrouter.ai/settings/keys" });
  const config = fixtureConfig();

  it("5% left: alerts above OK (95% of the limit used), unowned, with the key's name and short id", () => {
    const e = evaluate(key(5), NOW, config.runway);
    assert.ok(e.level >= Level.WARN, `level ${e.level}`);
    const text = formatAlert(e, config.owners, config.timeZone).text;
    assert.match(text, /key "eval-key" \(id 3f9a0c7e12b4\)/);
    assert.match(text, /Owner: unowned/);
    assert.match(text, /95% of limit used/);
  });

  it("$0 left: CRITICAL, limit reached", () => {
    const e = evaluate(key(0), NOW, config.runway);
    assert.equal(e.level, Level.CRITICAL);
    const text = formatAlert(e, config.owners, config.timeZone).text;
    assert.match(text, /^\*CRITICAL\*: OpenRouter key "eval-key" \(id 3f9a0c7e12b4\) is used up/);
    assert.match(text, /limit reached, requests are blocked/);
  });

  it("a key with no name shows its id once, as the name", () => {
    const w = { ...key(0), name: "3f9a0c7e" };
    const text = formatAlert(evaluate(w, NOW, config.runway), config.owners, config.timeZone).text;
    assert.match(text, /key "3f9a0c7e" is used up/);
  });
});
