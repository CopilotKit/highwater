import { resolveOwner, type OwnersConfig, type ResolvedOwner } from "../../ai-config.ts";
import { errorDetail, safeError } from "../../errors.ts";
import { hourIso, nextReset, startOfUtcMonth, startOfUtcWeek } from "../../forecast.ts";
import { DAY_MS, HOUR_MS } from "../../time.ts";
import type { Watch } from "../../types.ts";
import type { MonitorContext, MonitorResult } from "../types.ts";
import { ownerFields, watch } from "../watch.ts";
import type { VendorClient } from "../client.ts";
import { listKeys, listMembers, openrouterClient, readCredits, type OpenRouterKey, type OpenRouterMember } from "./api.ts";

export const OPENROUTER_KEYS_URL = "https://openrouter.ai/settings/keys";
export const OPENROUTER_CREDITS_URL = "https://openrouter.ai/settings/credits";
/** How much of a key hash a log names: the same short id the alert shows. */
const KEY_REF_CHARS = 12;

/**
 * A key younger than this has no history for a spike ratio. Its 7 day figure is the week to date scaled up (estimate7d),
 * so a key made today with real spend would show spend before the last 24 h that never happened.
 */
const NEW_KEY_MS = 48 * HOUR_MS;
/** A created_at at most this far in the future is clock skew (a new key); further ahead it is bad data (an old key). */
const CREATED_SKEW_MS = 5 * 60 * 1000;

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

/** A key's creator id as the members list keys it: a string, or a number as a string; null when there is none. */
function creatorId(k: OpenRouterKey): string | null {
  const c: unknown = k.creator_user_id;
  return (typeof c === "string" && c) || typeof c === "number" ? String(c) : null;
}

/**
 * A key or member name as the alert and digest show it: Slack control syntax (`<!channel>`, `<@U…>`, links) loses its
 * angle brackets so it can never mention anyone, and line breaks and other control characters become one space so a
 * name stays on its line. null for a name that is not text or ends up empty.
 */
function plainName(x: unknown): string | null {
  if (typeof x !== "string") return null;
  const s = x.replace(/[<>]/g, "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  return s || null;
}

/**
 * The organization members by user id, to name who created each key. Read only when a key carries `creator_user_id`.
 * A failed read (not an organization, or a key without member access) is logged and leaves no creator to name: those
 * keys still get a config rule or a person named by the key name (resolveOwner), else stay unowned. Owner names are
 * not worth failing the runway read for. null when the read failed.
 */
async function membersById(client: VendorClient, keys: OpenRouterKey[], log: OpenRouterMonitorContext["log"]): Promise<Map<string, OpenRouterMember> | null> {
  const out = new Map<string, OpenRouterMember>();
  if (!keys.some((k) => creatorId(k))) return out;
  try {
    for (const m of await listMembers(client, log)) out.set(m.id, m);
  } catch (e) {
    log?.({ event: "openrouter_members_unavailable", error: safeError(e), ...errorDetail(e) });
    return null;
  }
  return out;
}

/**
 * Who owns a key: a config rule or a configured person (resolveOwner) first, else the org member who created it,
 * by name, else by email. No config is needed: the creator comes from the API.
 */
function keyOwner(owners: OwnersConfig, k: OpenRouterKey, name: string, member: OpenRouterMember | undefined): ResolvedOwner {
  const email = member?.email || null;
  const o = resolveOwner(owners, "openrouter", k.hash, name, { email });
  if (!member || (o.owner != null && o.owner !== email?.toLowerCase())) return o;
  const full = plainName([member.first_name, member.last_name].map((x) => x?.trim()).filter(Boolean).join(" "));
  return { ...o, owner: full || plainName(email) };
}

/** Per-key limits and 24 h / 7 day spend, and the credit balance. */
export async function collectOpenRouter(ctx: OpenRouterMonitorContext): Promise<MonitorResult> {
  const started = Date.now();
  const { now, owners, state } = ctx;
  const client = openrouterClient(ctx);
  const credits = await readCredits(client);
  const keys = await listKeys(client);
  const members = await membersById(client, keys, ctx.log);

  const watches: Watch[] = [];
  const snapshots: MonitorResult["snapshots"] = [];
  const nowHour = hourIso(now);
  const dayAgoHour = hourIso(new Date(now.getTime() - 24 * HOUR_MS));
  let total24h = 0;
  let total7d = 0;
  let fallbacks = 0;
  // Keys with a creator that could not be named and no other owner: logged once per read, so "Owner: none found" has a why.
  const unresolved: string[] = [];

  for (const k of keys) {
    const id = `openrouter#key#${k.hash}`;
    // `label` is a redacted form of the key itself, so it is not used as a name or owner.
    const name = plainName(k.name) || k.hash.slice(0, 8);
    // True rolling 24 h from our own hourly snapshot of the cumulative `usage` counter.
    // Fallback: `usage_daily` (UTC day so far), which under-states early in the UTC day.
    const prior = await state.getSnapshot(id, dayAgoHour);
    const fromSnapshot = prior != null && k.usage >= prior.usageUsd;
    const spend24h = fromSnapshot ? k.usage - prior.usageUsd : k.usage_daily;
    const fallback = prior == null ? "no snapshot from 24 h ago yet" : fromSnapshot ? null : "the usage counter went down since the snapshot (key reset)";
    if (fallback) fallbacks++;
    // No full day in the week or month yet: assume the last 24 h is a normal day (no spike signal).
    const spend7d = Math.max(estimate7d(k, now) ?? spend24h * 7, spend24h);
    // A key under 48 h old (created_at) has under a day of real history: no spike ratio (levels.ts). Its 7 day spend
    // stays as read, for the disabled-key, runway and balance rules. A created_at that does not parse, or is more than
    // a few minutes in the future, is treated as an old key.
    const age = now.getTime() - Date.parse(k.created_at);
    const isNew = age >= -CREATED_SKEW_MS && age < NEW_KEY_MS;
    snapshots.push({ watchId: id, hourIso: nowHour, snap: { usageUsd: k.usage, at: now.toISOString() } });
    total24h += spend24h;
    total7d += spend7d;

    const creator = creatorId(k);
    const owner = keyOwner(owners, k, name, creator ? members?.get(creator) : undefined);
    if (creator && owner.owner == null && !members?.has(creator)) unresolved.push(k.hash.slice(0, KEY_REF_CHARS));
    const hasLimit = k.limit != null && k.limit > 0;
    watches.push(watch({
      id,
      platform: "openrouter",
      kind: "key",
      name,
      ref: k.hash,
      ...ownerFields(owner),
      limitUsd: hasLimit ? k.limit : null,
      remainingUsd: hasLimit ? k.limit_remaining : null,
      spend24hUsd: spend24h,
      spend7dUsd: spend7d,
      resetAt: hasLimit && k.limit_reset ? nextReset(k.limit_reset, now) : null,
      resetLabel: hasLimit ? k.limit_reset ?? "never" : null,
      disabled: k.disabled,
      noSpikeRatio: isNew,
      source: "api",
      consoleUrl: OPENROUTER_KEYS_URL,
      notes: [...(fallback ? [`24 h spend from usage_daily (${fallback})`] : []), ...(isNew ? ["key is under 48 h old: no spike ratio"] : [])],
    }));
  }

  if (unresolved.length) ctx.log?.({ event: "openrouter_key_owner_unresolved", keys: unresolved.length, reason: members ? "creator not in the member list" : "member list unavailable", refs: unresolved });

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
