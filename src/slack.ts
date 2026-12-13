import type { Config, LimitsConfig, OwnersConfig } from "./ai-config.ts";
import { fmtHours } from "./levels.ts";
import { vendorName } from "./connectors/registry.ts";
import { DAY_MS, fmtLocal, localParts, reachedLocal } from "./time.ts";
import { SlackPostError, type Outputs } from "./outputs/sinks.ts";
import { Level, LEVEL_NAMES, type Evaluation, type LevelValue, type MessageSink, type Platform, type SlackMessage } from "./types.ts";


export function usd(n: number | null): string {
  if (n == null) return "?";
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function mention(owners: OwnersConfig, personId: string): string {
  const p = owners.people[personId];
  if (!p) return personId;
  return p.slackId ? `<@${p.slackId}>` : `@${p.name}`;
}

/**
 * Who to mention:
 * WARN: key owner. URGENT: key owner + `alerts.mentions.urgent`. CRITICAL: `alerts.mentions.critical`.
 */
export function mentionsFor(owners: OwnersConfig, level: LevelValue, owner: { slackId: string | null; name: string | null }): string[] {
  const out: string[] = [];
  const ownerTag = owner.slackId ? `<@${owner.slackId}>` : null;
  if ((level === Level.WARN || level === Level.URGENT) && ownerTag) out.push(ownerTag);
  if (level === Level.URGENT) out.push(...owners.mentions.urgent.map((id) => mention(owners, id)));
  if (level === Level.CRITICAL) out.push(...owners.mentions.critical.map((id) => mention(owners, id)));
  return [...new Set(out)];
}

function headline(e: Evaluation): string {
  const w = e.watch;
  // Account-wide names already say the platform ("OpenAI org monthly limit").
  const what = w.kind === "key" ? `${vendorName(w.platform)} key "${w.name}"` : w.kind === "project_limit" ? `${vendorName(w.platform)} ${w.name}` : w.name;
  if (e.hoursLeft === 0) return `${what} is used up`;
  if (e.hoursLeft != null && !e.resetBeforeEmpty) return `${what} runs dry in about ${fmtHours(e.hoursLeft)}`;
  return `${what} needs a look`;
}

export function formatAlert(e: Evaluation, owners: OwnersConfig, timeZone: string): SlackMessage {
  const w = e.watch;
  const remaining =
    w.limitUsd != null ? `${usd(w.remainingUsd)} of ${usd(w.limitUsd)} ${w.enforced ? "limit" : "alert-only limit"}` : usd(w.remainingUsd);
  const lines = [
    `*${LEVEL_NAMES[e.level]}*: ${headline(e)}`,
    `${w.kind === "key" ? `Owner: ${w.owner ?? "unowned"}${w.team ? ` (${w.team})` : ""}` : "Scope: account-wide"} | Spend 24 h: ${usd(w.spend24hUsd)} | 7 d: ${usd(w.spend7dUsd)}`,
    `Remaining: ${remaining} | Hours left: ${e.hoursLeft == null ? "no forecast" : e.hoursLeft.toFixed(1)}${
      w.resetAt ? ` | Resets: ${w.resetLabel}, ${fmtLocal(w.resetAt, timeZone)}` : ""
    }`,
    `Why: ${e.reasons.map((r) => r.text).join("; ")}`,
    `Fix: ${w.consoleUrl}`,
  ];
  const m = mentionsFor(owners, e.level, { slackId: w.ownerSlackId, name: w.owner });
  if (m.length) lines.push(`cc ${m.join(" ")}`);
  return { text: lines.join("\n") };
}

export function formatFailure(platform: Platform, count: number, error: string): SlackMessage {
  return {
    text: [
      `*WARN*: ${vendorName(platform)} check failed ${count} runs in a row`,
      `Last error: ${error}`,
      `Spend for ${vendorName(platform)} is not being watched until this is fixed. Check its key (the env var the config names) and the collector logs.`,
    ].join("\n"),
  };
}


/** Leaderboard goes out on the first good run at or after the digest time on the weekly digest day. */
export function leaderboardDue(now: Date, alreadySent: boolean, timeZone: string, digestAt: string, weeklyOn = "monday"): boolean {
  const p = localParts(now, timeZone);
  return !alreadySent && p.weekday.toLowerCase() === weeklyOn.slice(0, 3) && reachedLocal(now, timeZone, digestAt);
}

export interface OwnerTotal {
  owner: string;
  team: string | null;
  spend7dUsd: number;
  keys: number;
  topKey: string;
  topKeyUsd: number;
}

/** Sum last-7-day spend of every key by owner. Unowned keys are grouped as "unowned". */
export function ownerTotals(evals: Evaluation[]): OwnerTotal[] {
  const by = new Map<string, OwnerTotal>();
  for (const e of evals) {
    const w = e.watch;
    if (w.kind !== "key") continue;
    const spend = w.spend7dUsd ?? 0;
    const owner = w.owner ?? "unowned";
    const t = by.get(owner) ?? { owner, team: w.team, spend7dUsd: 0, keys: 0, topKey: w.name, topKeyUsd: -1 };
    t.spend7dUsd += spend;
    t.keys += 1;
    if (spend > t.topKeyUsd) {
      t.topKey = w.name;
      t.topKeyUsd = spend;
    }
    by.set(owner, t);
  }
  return [...by.values()].sort((a, b) => b.spend7dUsd - a.spend7dUsd);
}

export function formatLeaderboard(evals: Evaluation[], now: Date, timeZone: string, top = 10): SlackMessage {
  const totals = ownerTotals(evals);
  const all = totals.reduce((s, t) => s + t.spend7dUsd, 0);
  const lines = [`*AI spend leaderboard*: last 7 days, by owner (week of ${localParts(now, timeZone).date})`, "```"];
  lines.push(`${"#".padStart(2)} ${pad("Owner", 16)} ${pad("Team", 10)} ${"7 d".padStart(11)} ${"Share".padStart(6)} ${"Keys".padStart(4)}  Top key`);
  totals.slice(0, top).forEach((t, i) => {
    const share = all > 0 ? `${Math.round((t.spend7dUsd / all) * 100)}%` : "-";
    lines.push(
      `${String(i + 1).padStart(2)} ${pad(t.owner, 16)} ${pad(t.team ?? "-", 10)} ${usd(t.spend7dUsd).padStart(11)} ${share.padStart(6)} ${String(t.keys).padStart(4)}  ${t.topKey}`,
    );
  });
  lines.push("```", `Total: ${usd(all)} across ${totals.reduce((s, t) => s + t.keys, 0)} keys. For a monitoring view only: talk to the top owners if a number looks wrong.`);
  return { text: lines.join("\n") };
}

/** Send the digest on the first good run at or after the configured local time each day. */
export function digestDue(now: Date, alreadySent: boolean, timeZone: string, digestAt: string): boolean {
  return !alreadySent && reachedLocal(now, timeZone, digestAt);
}

function pad(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}~` : s.padEnd(n);
}

export interface ProviderStatus {
  platform: Platform;
  state: "ok" | "failed" | "not configured" | "stub";
  consecutiveFailures: number;
}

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
    lines.push(`${pad(vendorName(w.platform), 11)} ${pad(w.name, 34)} ${pad(w.owner ?? "unowned", 14)} ${usd(w.spend24hUsd).padStart(10)} ${usd(w.spend7dUsd).padStart(10)}`);
  }
  lines.push("```", "", "*Limits and balances, soonest to run dry first*", "```");
  lines.push(`${pad("Level", 9)} ${pad("What", 44)} ${"Remaining".padStart(11)} ${"Hours left".padStart(11)} ${pad("Src", 6)}`);
  for (const e of limited) {
    const w = e.watch;
    const hl = e.hoursLeft == null ? "-" : e.hoursLeft.toFixed(0);
    lines.push(`${pad(LEVEL_NAMES[e.level], 9)} ${pad(`${vendorName(w.platform)}: ${w.name}`, 44)} ${usd(w.remainingUsd).padStart(11)} ${hl.padStart(11)} ${pad(w.source, 6)}`);
  }
  lines.push("```");
  lines.push(`Auto-recharge (from the connector limits in highwater.yaml): ${autoRechargeLine(limits)}`);
  lines.push(`Connector limits in highwater.yaml last checked: ${limits.reviewedAt ? `${localParts(limits.reviewedAt, config.timeZone).date} (${Math.floor((now.getTime() - limits.reviewedAt.getTime()) / DAY_MS)} days ago)` : "never"}`);
  lines.push(`Unowned keys with spend: ${unowned.length}${unowned.length ? ` (${unowned.slice(0, 5).map((e) => e.watch.name).join(", ")})` : ""}`);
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
