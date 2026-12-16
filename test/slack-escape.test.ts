import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluate } from "../src/levels.ts";
import { LogOutputs, SlackOutputs, type UploadFile } from "../src/outputs/sinks.ts";
import { formatAiKeysLine, formatAlert, formatDigest, formatFailure } from "../src/slack.ts";
import { Level, type FetchLike } from "../src/types.ts";
import { NOW, fixtureConfig, watch } from "./helpers.ts";

/**
 * Slack reads `<...>` as control syntax (`<!channel>`, `<!here>`, `<@U…>`, links): text from outside (a key, member,
 * vendor, service or provider name) must reach Slack with `&`, `<` and `>` escaped (api.slack.com "Escaping text"),
 * so a name cannot ping a channel, mention a person or make a link. The mentions highwater means stay.
 */
const HOSTILE = "<!channel> & <@U0EVIL> <https://evil.example|ok>";
const ESCAPED = "&lt;!channel&gt; &amp; &lt;@U0EVIL&gt; &lt;https://evil.example|ok&gt;";

/** No Slack control token from the hostile name survived. */
function noControl(text: string): void {
  for (const raw of ["<!channel>", "<@U0EVIL>", "<https://evil.example|ok>", "<!here>", "<!subteam^S0EVIL>"]) assert.ok(!text.includes(raw), `${raw} reached Slack in:\n${text}`);
}

describe("Slack text escapes outside names (runway messages, slack.ts)", () => {
  const config = fixtureConfig();
  // An OpenAI key: its names are not cleaned at the source (only OpenRouter's are).
  const key = watch({ id: "openai#key#k1", platform: "openai", kind: "key", name: HOSTILE, ref: "key_hostile0001", owner: "<!here> Pat", team: "<!subteam^S0EVIL>", limitUsd: 100, remainingUsd: 1, spend24hUsd: 50, spend7dUsd: 99, consoleUrl: "https://platform.openai.com/settings?a=1&b=2" });
  const limit = watch({ id: "openai#project_limit#p1", platform: "openai", kind: "project_limit", name: `project ${HOSTILE}`, ref: "p1", limitUsd: 100, remainingUsd: 1, spend24hUsd: 50, spend7dUsd: 99 });

  it("formatAlert: the key name, owner, team, project name and console link are escaped; the configured cc stays a mention", () => {
    const e = evaluate(key, NOW, config.runway);
    assert.equal(e.level, Level.CRITICAL);
    const text = formatAlert(e, config.owners, "America/Los_Angeles").text;
    noControl(text);
    assert.ok(text.includes(`"${ESCAPED}"`), text);
    assert.ok(text.includes("Owner: &lt;!here&gt; Pat (&lt;!subteam^S0EVIL&gt;)"), text);
    assert.ok(text.includes("Fix: https://platform.openai.com/settings?a=1&amp;b=2"), text);
    assert.match(text, /cc <@U[A-Z0-9]+>/); // alerts.mentions.critical, on purpose
    noControl(formatAlert(evaluate(limit, NOW, config.runway), config.owners, "America/Los_Angeles").text);
  });

  it("a configured person without a Slack id is named as text, escaped", () => {
    const owners = { ...config.owners, people: { ...config.owners.people, x: { id: "x", name: "<!channel> X", slackId: null, emails: [], team: null } }, mentions: { ...config.owners.mentions, critical: ["x"] } };
    const text = formatAlert(evaluate(key, NOW, config.runway), owners,"America/Los_Angeles").text;
    noControl(text);
    assert.ok(text.includes("cc @&lt;!channel&gt; X"), text);
  });

  it("formatAiKeysLine, formatDigest and formatFailure escape names and errors", () => {
    const e = evaluate(key, NOW, config.runway);
    const line = formatAiKeysLine([e])!;
    noControl(line);
    assert.ok(line.includes(ESCAPED), line);
    const digest = formatDigest([e, evaluate(limit, NOW, config.runway)], [{ platform: "openai", state: "ok", consecutiveFailures: 0 }], config, NOW).text;
    noControl(digest);
    const failure = formatFailure("openai", 3, `openai ${HOSTILE} failed (HTTP 500)`).text;
    noControl(failure);
    assert.ok(failure.includes(ESCAPED), failure);
  });
});

describe("Slack outputs never send a broadcast token (any builder)", () => {
  const file: UploadFile = { name: "c.png", title: "c", bytes: new Uint8Array([1]) };

  it("a webhook post, an upload comment and a dry run neutralize <!channel>, <!here>, <!everyone> and <!subteam^…>; user mentions and links stay", async () => {
    const bodies: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      bodies.push(String(init?.body ?? ""));
      const method = new URL(url).pathname.replace("/api/", "");
      const body = method === "users.conversations" ? { ok: true, channels: [{ id: "C1", name: "alerts" }] } : method === "files.getUploadURLExternal" ? { ok: true, upload_url: "https://files.example.invalid/u", file_id: "F1" } : { ok: true };
      return { ok: true, status: 200, json: async () => body };
    };
    const out = new SlackOutputs(new Map([["alerts", "https://hooks.example.invalid/x"]]), fetchImpl, () => {}, async () => {}, { token: "bot-token-placeholder", sendBytes: async () => ({ ok: true, status: 200 }) });
    const text = "*CRITICAL*: service <!channel> <!here> <!everyone> <!subteam^S0EVIL|team> spiked. cc <@U0OWNER> <https://example.invalid/a|alert>";
    await out.post(["alerts"], text);
    await out.upload("alerts", file, text);
    const sent = [JSON.parse(bodies[0]).text as string, JSON.parse(bodies[bodies.length - 1]).initial_comment as string];
    for (const s of sent) {
      for (const raw of ["<!channel>", "<!here>", "<!everyone>", "<!subteam^S0EVIL|team>"]) assert.ok(!s.includes(raw), `${raw} sent in ${s}`);
      assert.ok(s.includes("&lt;!channel&gt;") && s.includes("cc <@U0OWNER> <https://example.invalid/a|alert>"), s);
    }
    const dry = new LogOutputs(() => {});
    await dry.post(["alerts"], text);
    assert.ok(!dry.messages[0].text.includes("<!channel>"), dry.messages[0].text);
  });
});
