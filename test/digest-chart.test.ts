import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { parseConfig } from "../src/config/index.ts";
import { connect, migrate, type ContributorRow, type Db, type FactRow, type RunInfo, type ServiceRow } from "../src/db.ts";
import { readCoverage, readServiceProfiles, readSpend } from "../src/dashboard/queries.ts";
import { stackedChart } from "../src/dashboard/v2/html.ts";
import { calendar, context, spendChart, v2WindowStart, type SpendChart } from "../src/dashboard/v2/model.ts";
import { digestChartSvg, drawable, readDigestChart, renderPng, type DigestChart } from "../src/outputs/chart.ts";
import { LogOutputs, makeOutputs, postBytes, SlackOutputs, type SendBytes } from "../src/outputs/sinks.ts";
import { collectOnce } from "../src/spend/run.ts";
import type { AlertRow } from "../src/spend/alerts.ts";
import { digestNoticeLines, formatDigest, type MessageContext } from "../src/spend/messages.ts";
import { Level } from "../src/types.ts";
import { buildSeries } from "../src/spend/series.ts";
import { addDays, isoDay } from "../src/time.ts";
import type { FetchLike } from "../src/types.ts";
import { dashConfig, DASH_YAML, seedDashboard } from "./dashboard-seed.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

/**
 * The morning digest: one short post, the dashboard's daily spend chart as a file with a headline and the dashboard
 * link (with a bot token), else short text. Spend by service never goes to Slack as text.
 */

// A made-up channel id, built so the leak check sees no id shape: what Slack returns for #alerts.
const CHANNEL_ID = ["C", "0".repeat(8), "1"].join("");

const services: ServiceRow[] = Array.from({ length: 90 }, (_, i) => ({ id: `svc-${i}`, name: `Vendor number ${i}`, category: "ci", owner: null, primaryConnector: "ci", costType: "metered" }));
const CONFIG = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
services:
${services.map((s) => `  ${s.id}: { name: ${s.name}, category: ci, primary_connector: ci }`).join("\n")}
alerts: { default_route: alerts }
outputs:
  slack: { channels: { alerts: { webhook_env: TEST_SLACK } } }
  dashboard_url: https://spend.example.com
`);
const days = (from: string, n: number) => Array.from({ length: n }, (_, i) => addDays(from, i));
const contributors: ContributorRow[] = services.map((s, i) => ({ id: i + 1, service: s.id, parent: null, kind: "repo", name: `repo-${i}`, owner: null, firstSeen: "2026-11-01" }));
const facts: FactRow[] = services.flatMap((s, i) => days("2026-11-01", 42).map((day) => ({ service: s.id, connector: "ci", day, kind: "usage", list: 100 + i, net: 100 + i, contributor: i + 1 })));
const ctx: MessageContext = { config: CONFIG, set: buildSeries(CONFIG, services, contributors, facts, "2026-12-12"), todayVendor: "2026-12-12", now: new Date("2026-12-12T16:00:00Z") };
const runs = new Map<string, RunInfo>([["ci", { connector: "ci", lastOkAt: new Date("2026-12-12T15:30:00Z"), lastAttemptAt: null, lastError: null, newestDay: "2026-12-12", unparsed: 0 }]]);

describe("digest text", () => {
  it("has no spend by service: no table, no vendor's amount", () => {
    const text = formatDigest({ ctx, alerts: [], runs, localDate: "2026-12-12" });
    assert.doesNotMatch(text, /```/);
    assert.doesNotMatch(text, /Vendor number/);
    assert.doesNotMatch(text, /Last month/);
  });

  it("is one Slack post (under 3,000 characters) with 90 vendors", () => {
    const text = formatDigest({ ctx, alerts: [], runs, localDate: "2026-12-12" });
    assert.ok(text.length < 3000, `${text.length} characters`);
  });

  it("starts with one line of company totals and ends with the dashboard link", () => {
    const lines = formatDigest({ ctx, alerts: [], runs, localDate: "2026-12-12" }).split("\n");
    // 90 vendors at $100 + i a day: $13,005 a day, 12 days of December.
    assert.match(lines[0], /^\*Spend digest\* for 2026-12-12\. Yesterday \$13,005, 7 days \$91,035, month to date \$156,060 \(net\)\. Open alerts: 0\.$/);
    assert.equal(lines.at(-1), "Dashboard: https://spend.example.com");
  });

  it("takes the digestLines hook's extra lines (the AI keys line), after the headline and before the link", () => {
    const extra = ["AI keys at WARN or above (1 of 3): WARN OpenAI ci-bot (id abcdef012345)", "AI keys: none at WARN or above (2 watched)"];
    const text = formatDigest({ ctx, alerts: [], runs, localDate: "2026-12-12", extra }).split("\n");
    assert.deepEqual(text.slice(-3), [...extra, "Dashboard: https://spend.example.com"]);
  });

  it("with the chart or without, the text keeps the open alerts and source health, and no spend by service", () => {
    const open = [alert({ scopeLabel: "Vendor number 7" })];
    const text = formatDigest({ ctx, alerts: open, runs, localDate: "2026-12-12" }).split("\n");
    assert.deepEqual(text.slice(1, -1), ["- WARN Spike: Vendor number 7 (since Dec 1)", "Sources: ci ok Dec 12, 7:30 AM PST, newest day Dec 12"]);
    assert.doesNotMatch(text.join("\n"), /```|Vendor number 7 +\$/);
  });

  it("links web.public_url when outputs.dashboard_url is not set", () => {
    const cfg = parseConfig(`
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
outputs: { slack: { channels: { alerts: { webhook_env: TEST_SLACK } } } }
alerts: { default_route: alerts }
web: { public_url: "https://dash.example.com" }
`);
    assert.match(formatDigest({ ctx: { ...ctx, config: cfg }, alerts: [], runs, localDate: "2026-12-12" }), /Dashboard: https:\/\/dash\.example\.com$/);
  });
});

const chartYaml = (extra: string) => `
version: 1
org: { name: Example Co, time_zone: America/Los_Angeles }
connectors:
  ci: { type: github, orgs: [example-org], auth: { token_env: TEST_GH_TOKEN } }
alerts: { default_route: alerts }
outputs:
${extra}
`;

describe("digest chart config", () => {
  it("is off by default, and needs only a bot token env when on: no channel id to keep by hand", () => {
    assert.equal(parseConfig(chartYaml("  slack: { channels: { alerts: { webhook_env: S } } }")).outputs.digest.chart, false);
    assert.throws(() => parseConfig(chartYaml("  slack: { channels: { alerts: { webhook_env: S } } }\n  digest: { chart: true }")), /outputs\.slack\.bot_token_env/);
    assert.equal(parseConfig(chartYaml("  slack: { bot_token_env: SLACK_BOT, channels: { alerts: { webhook_env: S } } }\n  digest: { chart: true }")).outputs.digest.chart, true);
  });

  it("can upload only with the token's value set", () => {
    const cfg = parseConfig(chartYaml("  slack: { bot_token_env: SLACK_BOT, channels: { alerts: { webhook_env: S } } }\n  digest: { chart: true }"));
    const env = { S: "https://hooks.example.invalid/x" };
    const ok: FetchLike = async () => ({ ok: true, status: 200, json: async () => ({}) });
    assert.equal(makeOutputs(cfg, true, env, ok, () => {}).canUpload("alerts"), false);
    assert.equal(makeOutputs(cfg, true, { ...env, SLACK_BOT: "placeholder" }, ok, () => {}).canUpload("alerts"), true);
    assert.equal(makeOutputs(cfg, false, { ...env, SLACK_BOT: "placeholder" }, ok, () => {}).canUpload("alerts"), true);
    assert.equal(makeOutputs(cfg, false, env, ok, () => {}).canUpload("alerts"), false);
  });
});

describe("Slack upload", () => {
  const TOKEN = "placeholder-bot-token";
  const file = { name: "spend.png", title: "Daily spend", bytes: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) };
  function fake(answers: Record<string, unknown>[]) {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, headers: init?.headers ?? {}, body: init?.body ?? "" });
      const a = answers.shift() ?? { ok: true };
      return { ok: true, status: 200, json: async () => a };
    };
    const sent: { url: string; bytes: Uint8Array }[] = [];
    const sendBytes: SendBytes = async (url, bytes) => {
      sent.push({ url, bytes });
      return { ok: true, status: 200 };
    };
    const logs: Record<string, unknown>[] = [];
    const out = new SlackOutputs(new Map(), fetchImpl, (m) => logs.push(m), async () => {}, { token: TOKEN, sendBytes });
    return { calls, sent, logs, out };
  }

  it("posts one message: the file, with the text as its comment, in the channel it finds by name", async () => {
    const f = fake([{ ok: true, channels: [{ id: "C9", name: "general" }, { id: CHANNEL_ID, name: "alerts" }], response_metadata: { next_cursor: "" } }, { ok: true, upload_url: "https://files.example.invalid/up", file_id: "F1" }, { ok: true }]);
    const res = await f.out.upload("alerts", file, "*Spend digest* for 2026-12-12.");
    assert.deepEqual(res, { delivered: ["alerts"], failed: [] });
    assert.deepEqual(f.calls.map((c) => c.url), ["https://slack.com/api/users.conversations", "https://slack.com/api/files.getUploadURLExternal", "https://slack.com/api/files.completeUploadExternal"]);
    assert.ok(f.calls.every((c) => c.headers.Authorization === `Bearer ${TOKEN}`));
    assert.equal(new URLSearchParams(f.calls[1].body).get("length"), String(file.bytes.length));
    assert.deepEqual(f.sent.map((s) => [s.url, [...s.bytes]]), [["https://files.example.invalid/up", [...file.bytes]]]);
    assert.deepEqual(JSON.parse(f.calls[2].body), { files: [{ id: "F1", title: "Daily spend" }], channel_id: CHANNEL_ID, initial_comment: "*Spend digest* for 2026-12-12." });
    assert.ok(!JSON.stringify(f.logs).includes(TOKEN), "the token is never logged");
    assert.ok(!JSON.stringify(f.logs).includes("files.example.invalid"), "the upload URL is never logged");
  });

  it("reports Slack's error code (ok: false) as a failed channel, and does not throw", async () => {
    const f = fake([{ ok: true, channels: [{ id: "C9", name: "general" }, { id: CHANNEL_ID, name: "alerts" }], response_metadata: { next_cursor: "" } }, { ok: true, upload_url: "https://files.example.invalid/up", file_id: "F1" }, { ok: false, error: "not_in_channel" }]);
    const res = await f.out.upload("alerts", file, "x");
    assert.deepEqual(res.delivered, []);
    assert.match(res.failed[0].error, /files\.completeUploadExternal.*not_in_channel/);
  });

  it("a channel the bot is not in fails before any upload; a channel found is kept, a miss is read again", async () => {
    const list = { ok: true, channels: [{ id: "C9", name: "general" }, { id: CHANNEL_ID, name: "alerts" }], response_metadata: { next_cursor: "" } };
    const f = fake([list, { ok: true, upload_url: "https://files.example.invalid/up", file_id: "F1" }, { ok: true }, list]);
    const res = await f.out.upload("other", file, "x");
    assert.match(res.failed[0].error, /no channel of this name/);
    assert.equal(f.sent.length, 0);
    // #alerts was on the list read for #other: kept, so its upload reads no list.
    assert.deepEqual((await f.out.upload("alerts", file, "x")).delivered, ["alerts"]);
    assert.match((await f.out.upload("other", file, "x")).failed[0].error, /no channel of this name/);
    const reads = f.calls.map((c) => c.url.replace("https://slack.com/api/", ""));
    assert.deepEqual(reads, ["users.conversations", "files.getUploadURLExternal", "files.completeUploadExternal", "users.conversations"]);
  });

  it("a channel the bot joined after a miss is found on the next upload", async () => {
    const f = fake([{ ok: true, channels: [{ id: "C9", name: "general" }], response_metadata: { next_cursor: "" } }, { ok: true, channels: [{ id: "C9", name: "general" }, { id: CHANNEL_ID, name: "alerts" }], response_metadata: { next_cursor: "" } }, { ok: true, upload_url: "https://files.example.invalid/up", file_id: "F1" }, { ok: true }]);
    assert.match((await f.out.upload("alerts", file, "x")).failed[0].error, /no channel of this name/);
    assert.deepEqual(await f.out.upload("alerts", file, "x"), { delivered: ["alerts"], failed: [] });
  });

  it("says the channel list was cut short, not that the bot is in no such channel, past the page cap", async () => {
    const page = (i: number) => ({ ok: true, channels: [{ id: `C${i}`, name: `other-${i}` }], response_metadata: { next_cursor: `cur${i}` } });
    const f = fake(Array.from({ length: 25 }, (_, i) => page(i)));
    const res = await f.out.upload("alerts", file, "x");
    assert.match(res.failed[0].error, /channel list cut short after 20 pages/);
    assert.doesNotMatch(res.failed[0].error, /no channel of this name/);
    assert.equal(f.calls.length, 20);
  });

  /** Slack answering each Web API method with an HTTP status (and a body for 200); every call recorded. */
  function slackAt(complete: { status: number; body?: Record<string, unknown> } | { throws: Error }) {
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      const m = url.replace("https://slack.com/api/", "");
      calls.push(m);
      const at = (status: number, body: Record<string, unknown>) => ({ ok: status < 400, status, json: async () => body });
      if (m === "users.conversations") return at(200, { ok: true, channels: [{ id: CHANNEL_ID, name: "alerts" }], response_metadata: { next_cursor: "" } });
      if (m === "files.getUploadURLExternal") return at(200, { ok: true, upload_url: "https://files.example.invalid/up", file_id: "F1" });
      if ("throws" in complete) throw complete.throws;
      return at(complete.status, complete.body ?? {});
    };
    const logs: Record<string, unknown>[] = [];
    const out = new SlackOutputs(new Map(), fetchImpl, (m) => logs.push(m), async () => {}, { token: TOKEN, sendBytes: async () => ({ ok: true, status: 200 }) });
    return { calls, logs, out };
  }

  it("sends files.completeUploadExternal once (it shares the file: never retried), and says Slack may have shared it on a 5xx", async () => {
    const s = slackAt({ status: 500 });
    const res = await s.out.upload("alerts", file, "x");
    assert.equal(s.calls.filter((m) => m === "files.completeUploadExternal").length, 1);
    assert.deepEqual(res.delivered, []);
    assert.equal(res.failed[0].maybeDelivered, true);
    assert.match(res.failed[0].error, /files\.completeUploadExternal \(HTTP 500\)/);
  });

  it("a network error on files.completeUploadExternal may have shared the file too, and its code is kept", async () => {
    const s = slackAt({ throws: Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }) });
    const res = await s.out.upload("alerts", file, "x");
    assert.equal(s.calls.filter((m) => m === "files.completeUploadExternal").length, 1);
    assert.equal(res.failed[0].maybeDelivered, true);
    assert.match(res.failed[0].error, /ECONNRESET/);
  });

  it("Slack's own no (ok: false, or HTTP 429) did not share the file: a plain failure the text digest may follow", async () => {
    for (const complete of [{ status: 200, body: { ok: false, error: "not_in_channel" } }, { status: 429 }]) {
      const s = slackAt(complete);
      const res = await s.out.upload("alerts", file, "x");
      assert.equal(s.calls.filter((m) => m === "files.completeUploadExternal").length, 1);
      assert.equal(res.failed[0].maybeDelivered, undefined, JSON.stringify(complete));
    }
  });

  it("an upload URL that cannot be reached names the network code, in the error and the log", async () => {
    // A port nothing listens on (one just freed): the bytes POST fails at connect.
    const port = await new Promise<number>((done) => {
      const srv = createServer().listen(0, "127.0.0.1", () => {
        const p = (srv.address() as AddressInfo).port;
        srv.close(() => done(p));
      });
    });
    const sent = await postBytes(`http://127.0.0.1:${port}/up`, file.bytes);
    assert.deepEqual([sent.ok, sent.status, sent.code], [false, null, "ECONNREFUSED"]);
    const list = { ok: true, channels: [{ id: CHANNEL_ID, name: "alerts" }], response_metadata: { next_cursor: "" } };
    const answers: Record<string, unknown>[] = [list, { ok: true, upload_url: "https://files.example.invalid/up", file_id: "F1" }];
    const logs: Record<string, unknown>[] = [];
    const out = new SlackOutputs(new Map(), async () => ({ ok: true, status: 200, json: async () => answers.shift() }), (m) => logs.push(m), async () => {}, { token: TOKEN, sendBytes: async () => sent });
    const res = await out.upload("alerts", file, "x");
    assert.match(res.failed[0].error, /upload url.*ECONNREFUSED/);
    assert.ok(logs.some((m) => m.event === "slack_upload" && m.code === "ECONNREFUSED"));
  });
});

/** A digest chart of `names`, 12 days, one series a day each; the cash peak (yMax) far above what is drawn. */
function synthetic(names: string[], yMax = 9999): DigestChart {
  const colors = ["#2a7de1", "#00b894", "#f37335", "#8e44ad", "#7f8c8d"];
  const buckets = days("2026-12-01", 12).map((d, i) => ({ from: d, to: d, values: names.map((_, k) => (i === 2 ? 400 : 60) + k * 10) }));
  const chart: SpendChart = { grain: "day", basis: "accrued", keys: names.map((name, k) => ({ name, color: colors[k % colors.length] })), buckets, yMax, noPayment: [], paidLater: [], total: 0 };
  return { chart, cal: calendar("2026-12-12"), from: "2026-12-01", to: "2026-12-12" };
}
/** The legend as drawn: each entry's swatch and name. */
const legendOf = (svg: string) =>
  [...svg.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="10" height="10" rx="2" fill="([^"]+)"\/><text x="([\d.]+)" y="([\d.]+)" class="lg">([^<]*)<\/text>/g)].map((m) => ({ x: Number(m[1]), textX: Number(m[4]), y: Number(m[5]), name: m[6] }));
const svgWidth = (svg: string) => Number(/^<svg [^>]*\bwidth="([\d.]+)"/.exec(svg)?.[1]);

/** An 8-bit RGBA PNG (what resvg writes) as pixels: inflate the IDAT data and undo each row's filter. */
function decodePng(png: Uint8Array): { width: number; height: number; px: Uint8Array } {
  const buf = Buffer.from(png);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  assert.deepEqual([buf[24], buf[25], buf[28]], [8, 6, 0], "8-bit RGBA, not interlaced");
  const idat: Buffer[] = [];
  for (let at = 8; at < buf.length; ) {
    const len = buf.readUInt32BE(at);
    if (buf.toString("latin1", at + 4, at + 8) === "IDAT") idat.push(buf.subarray(at + 8, at + 8 + len));
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const px = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const v = raw[y * (stride + 1) + 1 + i];
      const a = i >= 4 ? px[y * stride + i - 4] : 0;
      const b = y > 0 ? px[(y - 1) * stride + i] : 0;
      const c = i >= 4 && y > 0 ? px[(y - 1) * stride + i - 4] : 0;
      const p = a + b - c;
      const pred = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      px[y * stride + i] = (v + [0, a, b, Math.floor((a + b) / 2), pred][f]) & 255;
    }
  }
  return { width, height, px };
}

/** The x of each column in [x0, x1) with a pixel in rows [y0, y1) that is not near white. */
function inkColumns(img: { width: number; height: number; px: Uint8Array }, x0: number, x1: number, y0: number, y1: number): number[] {
  const out: number[] = [];
  for (let x = Math.max(0, x0); x < Math.min(img.width, x1); x++) {
    for (let y = Math.max(0, y0); y < Math.min(img.height, y1); y++) {
      const i = (y * img.width + x) * 4;
      if (img.px[i] < 200 || img.px[i + 1] < 200 || img.px[i + 2] < 200) {
        out.push(x);
        break;
      }
    }
  }
  return out;
}

describe("digest chart drawing", () => {
  it("the y axis fits the accrued columns it draws, not the cash peak it does not", () => {
    const svg = digestChartSvg(synthetic(["CI runner", "Hosting", "Build cache"]));
    const ticks = [...svg.matchAll(/<text x="[\d.]+" y="[\d.]+" text-anchor="end" class="tick">([^<]+)<\/text>/g)].map((m) => Number(m[1].replace("K", "e3").replace(/[$,]/g, "")));
    // The peak drawn: 400 + 410 + 420 = 1,230.
    assert.ok(ticks.length > 1, svg.slice(0, 400));
    assert.ok(Math.max(...ticks) >= 1230 && Math.max(...ticks) < 2 * 1230, `ticks ${ticks}`);
  });

  it("shows every series in the legend, in order, each name once", () => {
    const names = ["CI runner", "Hosting", "Build cache"];
    const legend = legendOf(digestChartSvg(synthetic(names)));
    assert.deepEqual(legend.map((e) => e.name), names);
  });

  it("wraps a long legend into rows inside the image, with no entry over the next (read from the PNG's pixels)", async () => {
    const names = ["Amazon Web Services Elastic Compute Cloud (us-east-1)", "Microsoft Azure Kubernetes Service WWWWWWWW", "Google Cloud Platform BigQuery Storage", "Vercel Enterprise Bandwidth & Edge Functions", "Other"];
    const svg = digestChartSvg(synthetic(names));
    const legend = legendOf(svg);
    assert.equal(legend.length, names.length);
    assert.ok(new Set(legend.map((e) => e.y)).size >= 2, "more than one row");
    const img = decodePng(await renderPng(svg));
    const z = img.width / svgWidth(svg);
    for (const [i, e] of legend.entries()) {
      // What the row draws, swatch and text, in this entry's band.
      const band = (x0: number, x1: number) => inkColumns(img, Math.round(x0 * z), Math.round(x1 * z), Math.round((e.y - 10) * z), Math.round((e.y + 4) * z));
      const next = legend[i + 1];
      const rowEnd = next && next.y === e.y ? next.x : svgWidth(svg);
      // Up to just before the next swatch (its antialiased edge is not this entry).
      const ink = band(e.x, rowEnd - 1);
      assert.ok(ink.length > 0, `${e.name} drawn`);
      // The text ends before the next swatch with a gap, and before the image's right margin.
      const last = Math.max(...ink) / z;
      assert.ok(last <= rowEnd - (next && next.y === e.y ? 6 : 18), `${e.name} ends at ${last.toFixed(1)}, next at ${rowEnd}`);
    }
    // The columns start below the last legend row.
    const chartY = Number(/<svg x="[\d.]+" y="([\d.]+)"/.exec(svg)?.[1]);
    assert.ok(chartY > Math.max(...legend.map((e) => e.y)), `chart at ${chartY}`);
  });

  it("cuts a name too long for a whole row, ending it with an ellipsis inside the image", async () => {
    const svg = digestChartSvg(synthetic(["W".repeat(200)]));
    const [e] = legendOf(svg);
    assert.match(e.name, /^W+…$/);
    const img = decodePng(await renderPng(svg));
    const z = img.width / svgWidth(svg);
    const ink = inkColumns(img, 0, img.width, Math.round((e.y - 10) * z), Math.round((e.y + 4) * z));
    assert.ok(Math.max(...ink) / z <= svgWidth(svg) - 18, `ends at ${Math.max(...ink) / z}`);
  });

  it("draws only what the image font has: no empty boxes for CJK or emoji in a name", () => {
    assert.equal(drawable("Vercel ▲ 🚀"), "Vercel ▲");
    assert.equal(drawable(`R&D <"tools"> 'x'`), `R&D <"tools"> 'x'`);
    assert.equal(drawable("Ünïcödé — café"), "Ünïcödé — café");
    assert.equal(drawable("日本語クラウド"), "?");
    assert.equal(drawable("Cloud 日本 East"), "Cloud East");
    const legend = legendOf(digestChartSvg(synthetic(["日本語クラウド", "Vercel ▲ 🚀"])));
    assert.deepEqual(legend.map((e) => e.name), ["?", "Vercel ▲"]);
  });

  it("is as wide as the dashboard's chart it embeds, whatever attribute order that markup has", () => {
    const svg = digestChartSvg(synthetic(["CI runner"]));
    const inner = /<svg x="([\d.]+)" y="[\d.]+" width="([\d.]+)"/.exec(svg);
    assert.ok(inner);
    assert.equal(svgWidth(svg), Number(inner[1]) * 2 + Number(inner[2]));
  });
});

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

describe("digest chart on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  const now = new Date("2026-12-12T17:05:00Z");
  before(async () => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  beforeEach(async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await seedDashboard(db, dashConfig(), isoDay(now), now);
  });
  after(async () => db?.end());

  it("draws the dashboard overview's daily chart through yesterday: the same series, colors and columns, scaled to what it draws", async () => {
    const config = dashConfig();
    const d = await readDigestChart(config, db, now);
    // The dashboard's own read (dashboard/v2/index.ts load) at its default view, as it stood at the end of yesterday
    // (Dec 11, 11:59 PM in Los Angeles): today's column is not a whole day yet.
    const endOfYesterday = new Date("2026-12-12T07:59:00Z");
    const [read, coverage, profiles] = await Promise.all([readSpend(db, v2WindowStart(isoDay(endOfYesterday))), readCoverage(db), readServiceProfiles(db)]);
    const page = spendChart(context(config, { read, alerts: [], events: [], cards: [], fresh: [], coverage, profiles }, endOfYesterday));
    assert.deepEqual(d.chart.keys, page.keys);
    assert.deepEqual(d.chart.buckets, page.buckets);
    assert.deepEqual([d.from, d.to], ["2026-12-01", "2026-12-11"]);
    const svg = digestChartSvg(d);
    // The accrued columns set the axis: the cash peak (page.yMax) is not drawn, so it does not squash them.
    const bars = stackedChart({ keys: page.keys, days: page.buckets.map((b) => ({ day: b.from, to: b.to, values: b.values })), step: 1, dividers: false }, "").value;
    const paths = (s: string) => [...s.matchAll(/<path d="[^"]+" fill="[^"]+"\/>/g)].map((m) => m[0]);
    assert.ok(paths(bars).length > 0);
    assert.deepEqual(paths(svg), paths(bars));
    assert.deepEqual(legendOf(svg).map((e) => e.name), page.keys.map((k) => k.name));
  });

  it("on the 1st of the month, draws the whole month before, not one partial day", async () => {
    const first = new Date("2026-12-01T17:05:00Z");
    await db.query("drop schema if exists public cascade; create schema public");
    await migrate(db, MIGRATIONS);
    await seedDashboard(db, dashConfig(), isoDay(first), first);
    const d = await readDigestChart(dashConfig(), db, first);
    assert.deepEqual([d.from, d.to, d.chart.buckets.length], ["2026-11-01", "2026-11-30", 30]);
  });

  it("renders to a PNG at twice the chart's size", async () => {
    const svg = digestChartSvg(await readDigestChart(dashConfig(), db, now));
    const png = await renderPng(svg);
    assert.deepEqual([...png.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    const view = new DataView(png.buffer, png.byteOffset);
    assert.equal(view.getUint32(16), 2 * svgWidth(svg));
  });

  it("a collect run posts the digest as one upload: the chart and the short text, no table", async () => {
    const config = parseConfig(`${DASH_YAML}
alerts: { default_route: alerts }
outputs:
  slack: { bot_token_env: TEST_BOT, channels: { alerts: { webhook_env: TEST_SLACK } } }
  digest: { time: "07:05", chart: true }
  dashboard_url: https://spend.example.com
`);
    const outputs = new LogOutputs(() => {}, true);
    const noFetch: FetchLike = async () => ({ ok: false, status: 404, json: async () => ({}) });
    await collectOnce({ config, db, env: {}, now, fetchImpl: noFetch, log: () => {}, outputs, notion: null, only: ["none"] });
    const digest = outputs.messages.filter((m) => m.text.startsWith("*Spend digest*"));
    assert.equal(digest.length, 1);
    assert.equal(digest[0].file?.name, "spend-2026-12-12.png");
    assert.ok((digest[0].file?.bytes ?? 0) > 1000);
    // The headline, the open alerts, source health, the notice lines this run noticed, and the link. The seeded alerts
    // were never announced, so the run closes them quietly: only what it opened on a digest-only check is listed.
    const lines = digest[0].text.split("\n");
    assert.match(lines[0], /^\*Spend digest\* for 2026-12-12\. Yesterday \$/);
    assert.ok(Number(/Open alerts: (\d+)/.exec(lines[0])?.[1]) > 0, `control: alerts are open: ${lines[0]}`);
    assert.ok(lines.some((l) => /^- (WARN|URGENT|CRITICAL) /.test(l)), digest[0].text);
    assert.ok(lines.some((l) => l.startsWith("Sources: ")), digest[0].text);
    assert.ok(lines.some((l) => l.startsWith("New since yesterday: Week over week")), digest[0].text);
    assert.ok(!lines.some((l) => l.startsWith("Closed since yesterday")), digest[0].text);
    assert.equal(lines.at(-1), "Dashboard: https://spend.example.com");
    assert.doesNotMatch(digest[0].text, /```|CI runner +\$|Last month/);
  });

  it("without the bot token's value the digest is text, with no table, and the log names the missing token", async () => {
    const config = parseConfig(`${DASH_YAML}
alerts: { default_route: alerts }
outputs:
  slack: { bot_token_env: TEST_BOT, channels: { alerts: { webhook_env: TEST_SLACK } } }
  digest: { time: "07:05", chart: true }
`);
    const outputs = new LogOutputs(() => {});
    const logs: Record<string, unknown>[] = [];
    const noFetch: FetchLike = async () => ({ ok: false, status: 404, json: async () => ({}) });
    await collectOnce({ config, db, env: {}, now, fetchImpl: noFetch, log: (m) => logs.push(m), outputs, notion: null, only: ["none"] });
    const digest = outputs.messages.filter((m) => m.text.startsWith("*Spend digest*"));
    assert.equal(digest.length, 1);
    assert.equal(digest[0].file, undefined);
    // Open alerts may name a service; spend by service (a table row) never shows.
    assert.doesNotMatch(digest[0].text, /```|CI runner +\$|Last month/);
    // canUpload checks the token only: the channel is found when uploading, so the reason names the token alone.
    assert.deepEqual(logs.filter((m) => m.event === "digest_chart_skipped").map((m) => m.reason), ["no bot token: posted as text"]);
  });

  it("takes the digestLines hook's lines (the AI keys line), and goes without them when it fails, logging why", async () => {
    const config = parseConfig(`${DASH_YAML}
alerts: { default_route: alerts }
outputs: { slack: { channels: { alerts: { webhook_env: TEST_SLACK } } }, digest: { time: "07:05" } }
`);
    const noFetch: FetchLike = async () => ({ ok: false, status: 404, json: async () => ({}) });
    const outputs = new LogOutputs(() => {});
    const line = "AI keys at WARN or above (1 of 3): WARN OpenAI ci-bot (id abcdef012345)";
    await collectOnce({ config, db, env: {}, now, fetchImpl: noFetch, log: () => {}, outputs, notion: null, only: ["none"], digestLines: async () => [line] });
    assert.ok(outputs.messages.find((m) => m.text.startsWith("*Spend digest*"))!.text.split("\n").includes(line));
    await db.query("delete from marker");
    const logs: Record<string, unknown>[] = [];
    const again = new LogOutputs(() => {});
    const boom = async (): Promise<string[]> => {
      throw new Error("OPENAI_ADMIN_KEY is not set");
    };
    await collectOnce({ config, db, env: {}, now, fetchImpl: noFetch, log: (m) => logs.push(m), outputs: again, notion: null, only: ["none"], digestLines: boom });
    const digest = again.messages.filter((m) => m.text.startsWith("*Spend digest*"));
    assert.equal(digest.length, 1);
    assert.ok(!digest[0].text.includes(line), "the hook's line is not in the digest");
    assert.doesNotMatch(digest[0].text, /AI keys/);
    const failed = logs.find((m) => m.event === "digest_lines_failed");
    assert.equal(failed?.message, "OPENAI_ADMIN_KEY is not set");
  });

  it("a chart that cannot be read logs why (class, code, message), and the digest goes as text", async () => {
    const config = parseConfig(`${DASH_YAML}
alerts: { default_route: alerts }
outputs:
  slack: { bot_token_env: TEST_BOT, channels: { alerts: { webhook_env: TEST_SLACK } } }
  digest: { time: "07:05", chart: true }
`);
    // Only the chart's own read (readCoverage) fails, as a dropped relation would.
    const failing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "query") {
          const v: unknown = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        }
        return (sql: unknown, ...rest: unknown[]) => {
          if (typeof sql === "string" && sql.includes("as first_day from spend_fact group by connector")) return Promise.reject(Object.assign(new Error('relation "spend_fact" does not exist'), { code: "42P01" }));
          return (target.query as (...a: unknown[]) => unknown)(sql, ...rest);
        };
      },
    });
    const outputs = new LogOutputs(() => {}, true);
    const logs: Record<string, unknown>[] = [];
    const noFetch: FetchLike = async () => ({ ok: false, status: 404, json: async () => ({}) });
    await collectOnce({ config, db: failing, env: {}, now, fetchImpl: noFetch, log: (m) => logs.push(m), outputs, notion: null, only: ["none"] });
    const digest = outputs.messages.filter((m) => m.text.startsWith("*Spend digest*"));
    assert.equal(digest.length, 1);
    assert.equal(digest[0].file, undefined);
    const skipped = logs.find((m) => m.event === "digest_chart_skipped");
    assert.equal(skipped?.code, "42P01");
    assert.equal(skipped?.message, 'relation "spend_fact" does not exist');
  });

  /** Live Slack, stubbed at its HTTP transport only: every Web API call and webhook post recorded. */
  function liveSlack(complete: { status: number; body?: Record<string, unknown> }) {
    const HOOK = "https://hooks.example.invalid/x";
    const calls: { to: string; text?: string }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      if (url === HOOK) {
        calls.push({ to: "webhook", text: JSON.parse(init!.body!).text });
        return { ok: true, status: 200, json: async () => ({}) };
      }
      const m = url.replace("https://slack.com/api/", "");
      const at = (status: number, body: Record<string, unknown>) => ({ ok: status < 400, status, json: async () => body });
      if (m === "users.conversations") return (calls.push({ to: m }), at(200, { ok: true, channels: [{ id: CHANNEL_ID, name: "alerts" }], response_metadata: { next_cursor: "" } }));
      if (m === "files.getUploadURLExternal") return (calls.push({ to: m }), at(200, { ok: true, upload_url: "https://files.example.invalid/up", file_id: "F1" }));
      if (m === "files.completeUploadExternal") {
        calls.push({ to: m, text: JSON.parse(init!.body!).initial_comment });
        return at(complete.status, complete.body ?? {});
      }
      return at(404, {});
    };
    const outputs = new SlackOutputs(new Map([["alerts", HOOK]]), fetchImpl, () => {}, async () => {}, { token: "placeholder", sendBytes: async () => ({ ok: true, status: 200 }) });
    const config = parseConfig(`${DASH_YAML}
alerts: { default_route: alerts }
outputs:
  slack: { bot_token_env: TEST_BOT, channels: { alerts: { webhook_env: TEST_SLACK } } }
  digest: { time: "07:05", chart: true }
`);
    const logs: Record<string, unknown>[] = [];
    const run = (at: Date) => collectOnce({ config, db, env: {}, now: at, fetchImpl, log: (m) => logs.push(m), outputs, notion: null, only: ["none"] });
    const digests = () => calls.filter((c) => c.text?.startsWith("*Spend digest*"));
    return { calls, logs, run, digests };
  }
  const nextDay = new Date(now.getTime() + 86_400_000);

  it("live: a successful upload is the day's one digest, with the chart, and the run is good", async () => {
    const s = liveSlack({ status: 200, body: { ok: true } });
    // The first live run posts the go-live summary instead of that day's digest; the next day's digest posts.
    await s.run(now);
    const sum = await s.run(nextDay);
    assert.deepEqual(s.digests().map((c) => c.to), ["files.completeUploadExternal"]);
    assert.ok(s.logs.some((m) => m.event === "digest_posted" && m.chart === true));
    assert.equal(sum.good, true);
    assert.equal(sum.digest, true);
  });

  it("live: when Slack refuses the upload, the text digest is posted by webhook instead, and the run shows it degraded", async () => {
    const s = liveSlack({ status: 200, body: { ok: false, error: "not_in_channel" } });
    await s.run(now);
    const sum = await s.run(nextDay);
    assert.deepEqual(s.digests().map((c) => c.to), ["files.completeUploadExternal", "webhook"]);
    assert.ok(s.logs.some((m) => m.event === "digest_chart_failed" && m.fallback === "text"));
    assert.ok(s.logs.some((m) => m.event === "digest_posted" && m.chart === false));
    // The text went, but the chart did not: the heartbeat must not report a clean run.
    assert.equal(sum.digest, true);
    assert.equal(sum.good, false);
    assert.equal(sum.alerts.failedPosts, 1);
  });

  it("live: a 5xx from files.completeUploadExternal is not retried and no text digest follows: at most one digest, and the run shows it", async () => {
    const s = liveSlack({ status: 500 });
    await s.run(now);
    const sum = await s.run(nextDay);
    assert.deepEqual(s.digests().map((c) => c.to), ["files.completeUploadExternal"]);
    assert.ok(s.logs.some((m) => m.event === "digest_post_unsure"));
    assert.equal(sum.good, false);
    assert.equal(sum.digest, false);
    // Later runs that day do not post it again: Slack may have shared it.
    await s.run(new Date(nextDay.getTime() + 3_600_000));
    assert.equal(s.digests().length, 1);
  });
});

const alert = (over: Partial<AlertRow>): AlertRow => ({
  id: 1, alertKey: "k", check: "spike", scopeKey: "service:x", scopeLabel: "X", level: Level.WARN, peakLevel: Level.WARN, sentLevel: Level.OK, state: "open",
  openedOn: "2026-12-01", lastFlaggedOn: "2026-12-12", closedOn: null, closeReason: null, actionOn: null, actionBy: null, evidence: {}, owner: null, notionPageId: null, lastSentDay: null, ...over,
});

describe("digest notice lines", () => {
  /** Noticed by a run `h` hours before ctx.now (Dec 12, 8 AM PST). */
  const ago = (h: number) => new Date(ctx.now.getTime() - h * 3_600_000);
  const closedBy = (over: Partial<AlertRow>, h: number) => alert({ state: "closed", sentLevel: Level.WARN, closeReason: "resolved", noticedAt: ago(h), ...over });

  it("lists what runs noticed since the last digest: openings on the digest-only checks, announced closes, by type and vendor, never a card", () => {
    const since = ago(20);
    const alerts = [
      alert({ check: "new_spender", scopeLabel: "Vendor number 1 repo api", openedOn: "2026-12-11", noticedAt: ago(19) }),
      // Its episode opened days before the run that noticed it: listed all the same.
      alert({ check: "week_over_week", scopeLabel: "Vendor number 2", openedOn: "2026-12-02", noticedAt: ago(1) }),
      // Noticed by the run of the last digest, or before: that digest listed it.
      alert({ check: "new_spender", scopeLabel: "Vendor number 3 repo old", openedOn: "2026-12-12", noticedAt: since }),
      alert({ check: "spike", scopeLabel: "Vendor number 4", openedOn: "2026-12-12" }),
      closedBy({ check: "payment_failed", scopeLabel: "Example Hosting payment", evidence: { vendor: "Example Hosting" } }, 2),
      closedBy({ check: "unseen_account", scopeLabel: "Example Hosting · card ••4242", evidence: { vendor: "Example Hosting" } }, 3),
      closedBy({ check: "card_limit", scopeLabel: "card Ops card" }, 4),
      closedBy({ check: "spike", scopeLabel: "Vendor number 5" }, 21),
      // A close on today's vendor day that no run noticed as a notice (never announced): not listed.
      alert({ check: "spike", scopeLabel: "Vendor number 6", state: "closed", closedOn: "2026-12-12", closeReason: "corrected by vendor" }),
      // Noticed after this digest's run: the next digest lists it.
      closedBy({ check: "spike", scopeLabel: "Vendor number 8" }, -1),
    ];
    const lines = digestNoticeLines({ ctx, alerts, since });
    assert.deepEqual(lines, [
      "New since yesterday: New spender: Vendor number 1 repo api; Week over week: Vendor number 2",
      "Closed since yesterday: Payment problem: Example Hosting payment; Paying an account we can't see: Example Hosting; Card near limit",
    ]);
    assert.doesNotMatch(lines.join("\n"), /••|4242|Ops card/);
    // The digest carries them after source health, and before the link.
    const text = formatDigest({ ctx, alerts, runs, localDate: "2026-12-12", since }).split("\n");
    assert.deepEqual(text.slice(-3), [...lines, "Dashboard: https://spend.example.com"]);
  });

  it("a digest-only alert that opened and closed between digests is listed as new once, never as closed", () => {
    assert.deepEqual(digestNoticeLines({ ctx, alerts: [alert({ check: "week_over_week", scopeLabel: "Vendor number 2", state: "closed", closeReason: "corrected by vendor", noticedAt: ago(2) })] }), ["New since yesterday: Week over week: Vendor number 2"]);
  });

  it("a close noticed earlier, of an alert that opened again and closed quietly since, is not listed as closed", () => {
    assert.deepEqual(digestNoticeLines({ ctx, alerts: [closedBy({ check: "payment_failed", scopeLabel: "Example Hosting payment", closeReason: "merged into the one alert for this payment problem" }, 2)] }), []);
  });

  it("before any digest, lists what was noticed in the day before", () => {
    assert.deepEqual(digestNoticeLines({ ctx, alerts: [closedBy({ scopeLabel: "Vendor number 1" }, 23), closedBy({ scopeLabel: "Vendor number 2" }, 25)] }), ["Closed since yesterday: Spike: Vendor number 1"]);
  });

  it("counts past five names", () => {
    const closed = Array.from({ length: 7 }, (_, i) => closedBy({ scopeLabel: `Vendor number ${i}` }, 1));
    assert.match(digestNoticeLines({ ctx, alerts: closed })[0], /Vendor number 4 and 2 more$/);
  });
});
