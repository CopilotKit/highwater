import { resolveOwner } from "../../ai-config.ts";
import { hourIso, nextReset, startOfUtcMonth, startOfUtcWeek } from "../../forecast.ts";
import { DAY_MS, HOUR_MS } from "../../time.ts";
import type { Watch } from "../../types.ts";
import type { MonitorContext, MonitorResult } from "../types.ts";
import { ownerFields, watch } from "../watch.ts";
import { listKeys, openrouterClient, readCredits, type OpenRouterKey } from "./api.ts";

export const OPENROUTER_KEYS_URL = "https://openrouter.ai/settings/keys";
export const OPENROUTER_CREDITS_URL = "https://openrouter.ai/settings/credits";

/** What the OpenRouter runway read uses of the monitor context. */
export type OpenRouterMonitorContext = Pick<MonitorContext, "fetchImpl" | "apiKey" | "now" | "owners" | "state" | "log" | "sleep">;

/**
 * 7 day spend estimate. `usage_weekly` is week to date (Monday 00:00 UTC) and `usage_monthly` month to
 * date; the week is scaled to 7 days once it holds a full day, else the month is. Early on Monday the
 * week holds only hours, and scaling hours up to a week makes a steady key look like a spike.
 * null when neither holds a full day (the first hours of a month that starts on a Monday).
 * If `usage_weekly` is really a rolling 7 days, this over-states burn: the safe side.
 */
export function estimate7d(k: Pick<OpenRouterKey, "usage_weekly" | "usage_monthly">, now: Date): number | null {
  const daysIn = (start: Date) => (now.getTime() - start.getTime()) / DAY_MS;
  const week = daysIn(startOfUtcWeek(now));
  if (week >= 1) return (k.usage_weekly / week) * 7;
  const month = daysIn(startOfUtcMonth(now));
  if (month >= 1) return (k.usage_monthly / month) * 7;
  return null;
}

/** Per-key limits and 24 h / 7 day spend, and the credit balance. */
export async function collectOpenRouter(ctx: OpenRouterMonitorContext): Promise<MonitorResult> {
  const started = Date.now();
  const { now, owners, state } = ctx;
  const client = openrouterClient(ctx);
  const credits = await readCredits(client);
  const keys = await listKeys(client);

  const watches: Watch[] = [];
  const snapshots: MonitorResult["snapshots"] = [];
  const nowHour = hourIso(now);
  const dayAgoHour = hourIso(new Date(now.getTime() - 24 * HOUR_MS));
  let total24h = 0;
  let total7d = 0;
  let fallbacks = 0;

  for (const k of keys) {
    const id = `openrouter#key#${k.hash}`;
    // `label` is a redacted form of the key itself, so it is not used as a name or owner.
    const name = k.name || k.hash.slice(0, 8);
    // True rolling 24 h from our own hourly snapshot of the cumulative `usage` counter.
    // Fallback: `usage_daily` (UTC day so far), which under-states early in the UTC day.
    const prior = await state.getSnapshot(id, dayAgoHour);
    const fromSnapshot = prior != null && k.usage >= prior.usageUsd;
    const spend24h = fromSnapshot ? k.usage - prior.usageUsd : k.usage_daily;
    const fallback = prior == null ? "no snapshot from 24 h ago yet" : fromSnapshot ? null : "the usage counter went down since the snapshot (key reset)";
    if (fallback) fallbacks++;
    // No full day in the week or month yet: assume the last 24 h is a normal day (no spike signal).
    const spend7d = Math.max(estimate7d(k, now) ?? spend24h * 7, spend24h);
    snapshots.push({ watchId: id, hourIso: nowHour, snap: { usageUsd: k.usage, at: now.toISOString() } });
    total24h += spend24h;
    total7d += spend7d;

    const hasLimit = k.limit != null && k.limit > 0;
    watches.push(watch({
      id,
      platform: "openrouter",
      kind: "key",
      name,
      ref: k.hash,
      ...ownerFields(resolveOwner(owners, "openrouter", k.hash, name)),
      limitUsd: hasLimit ? k.limit : null,
      remainingUsd: hasLimit ? k.limit_remaining : null,
      spend24hUsd: spend24h,
      spend7dUsd: spend7d,
      resetAt: hasLimit && k.limit_reset ? nextReset(k.limit_reset, now) : null,
      resetLabel: hasLimit ? k.limit_reset ?? "never" : null,
      disabled: k.disabled,
      source: "api",
      consoleUrl: OPENROUTER_KEYS_URL,
      notes: fallback ? [`24 h spend from usage_daily (${fallback})`] : [],
    }));
  }

  watches.push(watch({
    id: "openrouter#balance#account",
    platform: "openrouter",
    kind: "balance",
    name: "OpenRouter credit balance",
    ref: "account",
    remainingUsd: credits.totalCredits - credits.totalUsage,
    spend24hUsd: total24h,
    spend7dUsd: total7d,
    source: "api",
    consoleUrl: OPENROUTER_CREDITS_URL,
  }));
  ctx.log?.({ event: "openrouter_read", keys: keys.length, watches: watches.length, usage_daily_fallbacks: fallbacks, ms: Date.now() - started });
  return { watches, snapshots };
}
