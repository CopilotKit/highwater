/** Connector type of an AI provider, e.g. "openai". Names come from the connector registry. */
export type Platform = string;

export type WatchKind = "key" | "balance" | "project_limit" | "org_limit";

/** One thing that can run dry: a key, a prepaid balance, a project budget or an org limit. */
export interface Watch {
  /** Stable id used for alert dedupe, e.g. `openrouter#key#<hash>`. Never a key value. */
  id: string;
  platform: Platform;
  kind: WatchKind;
  name: string;
  /** Key hash / key id / project id / "org". Never a key value. */
  ref: string;
  owner: string | null;
  /** Person id from the config's `people`. */
  ownerPersonId: string | null;
  /** Slack member id of the owner, for mentions. */
  ownerSlackId: string | null;
  /** OpenAI project / Anthropic workspace name. null when none. */
  project: string | null;
  team: string | null;
  /** Spend limit in USD. null = no limit. For a balance: null. */
  limitUsd: number | null;
  /** USD left before the limit or balance is used up. null = unknown. */
  remainingUsd: number | null;
  /** Spend in the last 24 h, USD. null = unknown. */
  spend24hUsd: number | null;
  /** Spend in the last 7 days (total), USD. null = unknown. */
  spend7dUsd: number | null;
  /** When the limit resets. null = never (balance) or unknown. */
  resetAt: Date | null;
  resetLabel: string | null;
  /** false = alert-only limit: passing it does not stop requests. */
  enforced: boolean;
  disabled: boolean;
  /**
   * When the key became disabled. A monitor sets it from the provider's own time (an expiry), with `disabledAtFrom:
   * "provider"`; else the runner sets when highwater first saw the key disabled (`"first_seen"`, disabled-keys.ts).
   * Absent: unknown, and the disabled-key rule never alerts on an unknown time (levels.ts spendSinceDisabled).
   */
  disabledAt?: Date;
  disabledAtFrom?: "provider" | "first_seen";
  /** Spend by hour (bucket start, epoch ms; USD) in the 7 day window, from a provider that reports hourly cost by key. */
  hourlySpend?: { startMs: number; usd: number }[];
  /** A cumulative usage counter in USD (OpenRouter `usage`), for a provider with no hourly cost. */
  usageUsd?: number;
  /** `usageUsd` when highwater first saw the key disabled. Set by the runner (disabled-keys.ts). */
  usageAtDisabledUsd?: number;
  /** When the provider made the key. null = unknown (counts as an old key). A key under 48 h old gets no spike ratio (levels.ts). */
  createdAt: Date | null;
  source: "api" | "config";
  consoleUrl: string;
  notes: string[];
  /**
   * What `limitUsd`, `remainingUsd` and the spend fields count. Absent: US dollars. `credits`: a vendor credit quota with no
   * dollar price in its API (ElevenLabs); alerts show credits, and the Notion history leaves the USD columns empty.
   */
  unit?: "credits";
}

/** Level numbers. Higher is worse. */
export const Level = {
  OK: 0,
  WARN: 1,
  URGENT: 2,
  CRITICAL: 3,
} as const;
export type LevelValue = (typeof Level)[keyof typeof Level];

export const LEVEL_NAMES: Record<LevelValue, string> = {
  0: "OK",
  1: "WARN",
  2: "URGENT",
  3: "CRITICAL",
};

export interface Reason {
  level: LevelValue;
  text: string;
}

export interface Evaluation {
  watch: Watch;
  level: LevelValue;
  reasons: Reason[];
  burnPerDayUsd: number | null;
  hoursLeft: number | null;
  pctUsed: number | null;
  resetBeforeEmpty: boolean;
}

/** Hourly snapshot of a cumulative usage counter, used for a true rolling 24 h spend. */
export interface UsageSnapshot {
  usageUsd: number;
  at: string;
}

/** When highwater first saw a key disabled, and its cumulative usage counter then (null when it has none). */
export interface DisabledSince {
  at: string;
  usageUsd: number | null;
}

export interface AlertState {
  level: LevelValue;
  sentLevel: LevelValue;
  sentAt: string | null;
}

export interface StateStore {
  getAlert(watchId: string): Promise<AlertState | null>;
  putAlert(watchId: string, state: AlertState): Promise<void>;
  /** Consecutive failures per source: a provider or "notion". */
  getFailures(source: string): Promise<number>;
  putFailures(source: string, count: number): Promise<void>;
  getSnapshot(watchId: string, hourIso: string): Promise<UsageSnapshot | null>;
  putSnapshot(watchId: string, hourIso: string, snap: UsageSnapshot): Promise<void>;
  /** When highwater first saw a key disabled. null = not stored (never seen disabled, or turned back on since). */
  getDisabledSince(watchId: string): Promise<DisabledSince | null>;
  putDisabledSince(watchId: string, s: DisabledSince | null): Promise<void>;
  /** Once-only markers, e.g. `digest#2026-12-09`, `leaderboard#2026-12-14`, `history#2026-12-09`. */
  getMarker(name: string): Promise<boolean>;
  putMarker(name: string): Promise<void>;
}

export interface SlackMessage {
  text: string;
}

export interface MessageSink {
  post(message: SlackMessage): Promise<void>;
}

/** Structured log line: one JSON object, `event` first. Never secret values. */
export type LogFn = (m: Record<string, unknown>) => void;

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; method?: string; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  /** The body as text, for responses that are not one JSON document (JSONL). */
  text?(): Promise<string>;
}>;
