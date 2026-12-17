import type { Config, LimitsConfig, OwnersConfig } from "./ai-config.ts";
import { fmtHours } from "./levels.ts";
import { vendorName } from "./connectors/registry.ts";
import { DAY_MS, fmtLocal, localParts } from "./time.ts";
import { SlackPostError, slackEscape as esc, type Outputs } from "./outputs/sinks.ts";
import { Level, LEVEL_NAMES, type Evaluation, type LevelValue, type MessageSink, type Platform, type SlackMessage } from "./types.ts";


export function usd(n: number | null): string {
  if (n == null) return "?";
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** An amount of a watch in its unit: dollars, or credits for a credit quota (Watch.unit). */
export function amount(w: Pick<Evaluation["watch"], "unit">, n: number | null): string {
  if (w.unit !== "credits") return usd(n);
  return n == null ? "?" : `${Math.round(n).toLocaleString("en-US")} credits`;
}

function mention(owners: OwnersConfig, personId: string): string {
  const p = owners.people[personId];
  if (!p) return personId;
  return p.slackId ? `<@${esc(p.slackId)}>` : `@${esc(p.name)}`;
}

/**
 * Who a runway alert mentions: `alerts.mentions.critical` on CRITICAL, nobody below it (no key owner, no
 * `alerts.mentions.urgent`). decide() posts only a new or raised level, so a CRITICAL post is always a new or raised
 * CRITICAL: the same rule as the spend alerts (spend/messages.ts ccDue; alert review, Dec 16, 2026).
 */
export function mentionsFor(owners: OwnersConfig, level: LevelValue): string[] {
  if (level !== Level.CRITICAL) return [];
  return [...new Set(owners.mentions.critical.map((id) => mention(owners, id)))];
}

/** How much of a key id an alert shows. */
const KEY_ID_CHARS = 12;

/** How many of the hash's characters OpenRouter's monitor names a key with no name by (openrouter/monitor.ts). */
const UNNAMED_OPENROUTER_CHARS = 8;

/**
 * Whether the name is the connector's fallback for a key with no name, so it already shows the id: OpenRouter's
 * first 8 characters of the hash, OpenAI's `<key id> (<project>)` (openai/monitor.ts). A short or empty real name
 * that happens to be a prefix of the id is not.
 */
function nameIsId(w: Evaluation["watch"]): boolean {
  return (w.name.length >= UNNAMED_OPENROUTER_CHARS && w.ref.startsWith(w.name)) || w.name.startsWith(`${w.ref} (`);
}

/**
 * The key's non-secret id (OpenRouter: its hash; OpenAI: its key id), shortened, so a key with a vague or shared name,
 * or no owner, can still be found in the console. Empty when the name already is that id (a key with no name).
 */
function keyId(w: Evaluation["watch"]): string {
  const id = w.ref.slice(0, KEY_ID_CHARS);
  return id && !nameIsId(w) ? ` (id ${id})` : "";
}

/** A key as Slack names it: its label (name) in quotes and its short id, e.g. `"eval-key" (id unownedhash0)`, escaped for Slack. */
export function keyLabel(w: Evaluation["watch"]): string {
  return esc(`"${w.name}"${keyId(w)}`);
}

/**
 * A key's owner as Slack shows it. A key with no owner found (no config rule, no creator in the API) is named by its
 * label and short id, so it can be found in the console; the watch itself stays unowned (owner null), so the unowned
 * count and the history's Owner column ("unowned") are unchanged.
 */
export function keyOwnerText(w: Evaluation["watch"]): string {
  return w.owner != null ? esc(w.owner) : `none found, key ${keyLabel(w)}`;
}

function headline(e: Evaluation): string {
  const w = e.watch;
  // Account-wide names already say the platform ("OpenAI org monthly limit").
  const what = w.kind === "key" ? `${vendorName(w.platform)} key ${keyLabel(w)}` : w.kind === "project_limit" ? `${vendorName(w.platform)} ${esc(w.name)}` : esc(w.name);
  if (e.hoursLeft === 0) return `${what} is used up`;
  if (e.hoursLeft != null && !e.resetBeforeEmpty) return `${what} runs dry in about ${fmtHours(e.hoursLeft)}`;
  return `${what} needs a look`;
}

export function formatAlert(e: Evaluation, owners: OwnersConfig, timeZone: string): SlackMessage {
  const w = e.watch;
  const remaining =
    w.limitUsd != null ? `${amount(w, w.remainingUsd)} of ${amount(w, w.limitUsd)} ${w.enforced ? "limit" : "alert-only limit"}` : amount(w, w.remainingUsd);
  const lines = [
    `*${LEVEL_NAMES[e.level]}*: ${headline(e)}`,
    `${w.kind === "key" ? `Owner: ${keyOwnerText(w)}${w.team ? ` (${esc(w.team)})` : ""}` : "Scope: account-wide"} | Spend 24 h: ${amount(w, w.spend24hUsd)} | 7 d: ${amount(w, w.spend7dUsd)}`,
    `Remaining: ${remaining} | Hours left: ${e.hoursLeft == null ? "no forecast" : e.hoursLeft.toFixed(1)}${
      w.resetAt ? ` | Resets: ${esc(w.resetLabel ?? "")}, ${fmtLocal(w.resetAt, timeZone)}` : ""
    }`,
    `Why: ${esc(e.reasons.map((r) => r.text).join("; "))}`,
    `Fix: ${esc(w.consoleUrl)}`,
  ];
  const m = mentionsFor(owners, e.level);
  if (m.length) lines.push(`cc ${m.join(" ")}`);
  return { text: lines.join("\n") };
}

/** At most this many keys on the digest's AI keys line; the rest are counted. */
const AI_KEYS_LINE_KEYS = 5;

/**
 * The daily spend digest's AI keys line (the AI spend digest is not posted on its own): the keys at WARN or above,
 * worst first (level, then soonest to run dry), each by level, platform, label and short id, and owner when one is
 * known. `unread`: the providers that could not be read, named at the end by platform only (the cause goes to the
 * log, never to Slack). null when no key is watched and every provider was read.
 */
export function formatAiKeysLine(evals: Evaluation[], unread: Platform[] = []): string | null {
  const notRead = unread.length ? `not read: ${unread.map((p) => vendorName(p)).join(", ")}` : "";
  const keys = evals.filter((e) => e.watch.kind === "key");
  if (!keys.length) return notRead ? `AI keys: ${notRead}` : null;
  const tail = notRead ? `; ${notRead}` : "";
  const hot = keys.filter((e) => e.level >= Level.WARN).sort((a, b) => b.level - a.level || (a.hoursLeft ?? Infinity) - (b.hoursLeft ?? Infinity));
  if (!hot.length) return `AI keys: none at WARN or above (${keys.length} watched)${tail}`;
  const names = hot.map((e) => `${LEVEL_NAMES[e.level]} ${vendorName(e.watch.platform)} ${keyLabel(e.watch)}${e.watch.owner ? `, ${esc(e.watch.owner)}` : ""}`);
  const more = names.length > AI_KEYS_LINE_KEYS ? ` and ${names.length - AI_KEYS_LINE_KEYS} more` : "";
  return `AI keys at WARN or above (${hot.length} of ${keys.length}): ${names.slice(0, AI_KEYS_LINE_KEYS).join("; ")}${more}${tail}`;
}

export function formatFailure(platform: Platform, count: number, error: string): SlackMessage {
  return {
    text: [
      `*WARN*: ${vendorName(platform)} check failed ${count} runs in a row`,
      `Last error: ${esc(error)}`,
      `Spend for ${vendorName(platform)} is not being watched until this is fixed. Check its key (the env var the config names) and the collector logs.`,
    ].join("\n"),
  };
}


function pad(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}~` : s.padEnd(n);
}

export interface ProviderStatus {
  platform: Platform;
  state: "ok" | "failed" | "not configured" | "stub";
  consecutiveFailures: number;
}

/**
 * The AI spend digest. Not posted on its own (alert review, Dec 16, 2026): its content is to fold into the daily spend
 * digest. Kept for that.
 */
export function formatDigest(evals: Evaluation[], status: ProviderStatus[], config: Config, now: Date): SlackMessage {
  const { limits } = config;
  const keys = evals.filter((e) => e.watch.kind === "key").sort((a, b) => (b.watch.spend24hUsd ?? 0) - (a.watch.spend24hUsd ?? 0));
  const top = keys.slice(0, 10);
  const limited = evals
    .filter((e) => e.watch.kind !== "key" || e.watch.limitUsd != null)
    .sort((a, b) => (a.hoursLeft ?? Infinity) - (b.hoursLeft ?? Infinity));
  const unowned = keys.filter((e) => e.watch.owner == null && (e.watch.spend7dUsd ?? 0) > 0);

  const lines: string[] = [`*AI spend digest* for ${localParts(now, config.timeZone).date}`, ""];
  lines.push("*Top keys by 24 h spend*", "```");
  lines.push(`${pad("Platform", 11)} ${pad("Key", 34)} ${pad("Owner", 14)} ${"24 h".padStart(10)} ${"7 d".padStart(10)}`);
  for (const e of top) {
    const w = e.watch;
    lines.push(`${pad(vendorName(w.platform), 11)} ${esc(pad(w.name, 34))} ${esc(pad(w.owner ?? "unowned", 14))} ${amount(w, w.spend24hUsd).padStart(10)} ${amount(w, w.spend7dUsd).padStart(10)}`);
  }
  lines.push("```", "", "*Limits and balances, soonest to run dry first*", "```");
  lines.push(`${pad("Level", 9)} ${pad("What", 44)} ${"Remaining".padStart(11)} ${"Hours left".padStart(11)} ${pad("Src", 6)}`);
  for (const e of limited) {
    const w = e.watch;
    const hl = e.hoursLeft == null ? "-" : e.hoursLeft.toFixed(0);
    lines.push(`${pad(LEVEL_NAMES[e.level], 9)} ${esc(pad(`${vendorName(w.platform)}: ${w.name}`, 44))} ${amount(w, w.remainingUsd).padStart(11)} ${hl.padStart(11)} ${esc(pad(w.source, 6))}`);
  }
  lines.push("```");
  lines.push(`Auto-recharge (from the connector limits in highwater.yaml): ${autoRechargeLine(limits)}`);
  lines.push(`Connector limits in highwater.yaml last checked: ${limits.reviewedAt ? `${localParts(limits.reviewedAt, config.timeZone).date} (${Math.floor((now.getTime() - limits.reviewedAt.getTime()) / DAY_MS)} days ago)` : "never"}`);
  lines.push(`Unowned keys with spend: ${unowned.length}${unowned.length ? ` (${unowned.slice(0, 5).map((e) => keyLabel(e.watch)).join(", ")})` : ""}`);
  lines.push(`Providers: ${status.map((s) => `${vendorName(s.platform)} ${s.state}${s.consecutiveFailures ? ` (${s.consecutiveFailures} failed runs)` : ""}`).join(", ")}`);
  lines.push(`Run at ${fmtLocal(now, config.timeZone)}`);
  return { text: lines.join("\n") };
}

function autoRechargeLine(limits: LimitsConfig): string {
  const entries = Object.entries(limits.autoRecharge);
  if (!entries.length) return "not recorded";
  return entries
    .map(([p, a]) => `${vendorName(p as Platform)} ${a!.enabled ? `on (floor ${usd(a!.floorUsd)}, adds ${usd(a!.amountUsd)})` : "off"}`)
    .join("; ");
}

/**
 * The runway monitor's sink: one channel of the shared Slack outputs (outputs/sinks.ts SlackOutputs, which
 * logs `slack_post` and retries). A post that did not reach the channel throws its SlackPostError.
 */
export class ChannelSink implements MessageSink {
  private readonly outputs: Outputs;
  private readonly channel: string;
  constructor(outputs: Outputs, channel: string) {
    this.outputs = outputs;
    this.channel = channel;
  }
  async post(message: SlackMessage): Promise<void> {
    const r = await this.outputs.post([this.channel], message.text);
    if (r.failed.length) throw new SlackPostError(r.failed[0].error);
  }
}

/** Collects messages instead of posting. Used by dry runs and tests. */
export class CaptureSink implements MessageSink {
  readonly messages: SlackMessage[] = [];
  async post(message: SlackMessage): Promise<void> {
    this.messages.push(message);
  }
}
