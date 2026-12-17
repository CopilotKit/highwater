import { errorFields } from "../../errors.ts";
import { addMonths, isoDay, monthStart } from "../../time.ts";
import { derived, fact, FactRows } from "../facts.ts";
import { viaRaw } from "../raw.ts";
import type { CollectContext, CollectOutput, DeriveContext, FactInput, FetchOutput, RawRecord } from "../types.ts";
import { elevenlabsClient, periodMonths, readSubscription, subscriptionRead, type SubscriptionRead } from "./api.ts";

/**
 * ElevenLabs overage spend from GET /v1/user/subscription. The API serves only the subscription as it is now (the
 * per-day usage analytics are in credits, with no price), so each read stores today's snapshot, and derive turns the
 * snapshots into the overage added each day: today's `current_overage` minus the last earlier snapshot of the same
 * billing period (the period is the credit reset time; a new period starts from zero). The plan fee is a card charge,
 * not read here.
 */
export const ELEVENLABS_KINDS = { subscription: "elevenlabs.subscription" } as const;
const OVERAGE = { kind: "sku" as const, id: "overage", name: "Usage-based billing (overage)" };

/** The vendor read: today's subscription snapshot. An API error throws (a failed source), never an empty read. */
export async function fetchElevenLabsSpend(ctx: CollectContext<unknown>): Promise<FetchOutput> {
  const started = Date.now();
  const today = isoDay(ctx.now);
  try {
    const body = await readSubscription(elevenlabsClient({ fetchImpl: ctx.fetchImpl, apiKey: ctx.secrets.api_key_env, log: ctx.log }));
    const s = subscriptionRead(body);
    ctx.log({ event: "elevenlabs_subscription_read", day: today, credits_used: s.creditsUsed, credit_limit: s.creditLimit, overage: s.overage, next_invoice: s.nextInvoice, ms: Date.now() - started });
    // Never complete: one read holds only today's snapshot, and every earlier day's must stay.
    return { records: [{ kind: ELEVENLABS_KINDS.subscription, key: today, day: today, payload: body }], complete: [], unreadable: 0 };
  } catch (e) {
    ctx.log({ event: "elevenlabs_subscription_unreadable", day: today, ...errorFields(e), ms: Date.now() - started });
    throw e;
  }
}

interface Snapshot {
  day: string;
  read: SubscriptionRead;
  /** The billing period, by its reset time (ms); null when the API sends none. */
  period: number | null;
}

/** The day a snapshot's billing period began: its reset time less one refresh period. null when it has no reset time. */
function periodStart(s: Snapshot): string | null {
  return s.read.resetAt ? addMonths(isoDay(s.read.resetAt), -periodMonths(s.read.refreshPeriod)) : null;
}

/**
 * Snapshots -> the overage (and credits) added each day in the window. A day's first snapshot of a period that began
 * on or after the first stored day (the 1st of the window's month: what the core loads) counts its whole overage. A
 * snapshot whose earlier days of the same period cannot be seen is counted unreadable: no fact, and nothing stored is
 * zeroed, so it is never a lump of the whole period. A counter that went down within a period is unreadable too.
 */
export function toElevenLabsFacts(records: RawRecord[], service: string, window: { from: string; to: string }): { facts: FactInput[]; unreadable: number } {
  const snaps: Snapshot[] = [];
  const rows = new FactRows(window);
  for (const r of records) {
    if (r.kind !== ELEVENLABS_KINDS.subscription || !r.day) continue;
    try {
      const read = subscriptionRead(r.payload);
      snaps.push({ day: r.day, read, period: read.resetAt?.getTime() ?? null });
    } catch {
      if (r.day >= window.from && r.day <= window.to) rows.unreadable();
    }
  }
  snaps.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const loadedFrom = monthStart(window.from);
  rows.each(snaps.map((s, i) => ({ s, prev: i > 0 ? snaps[i - 1] : null })), (x) => x.s.day, ({ s, prev }, date) => {
    const overage = rows.money.read(s.read.overage);
    if (overage == null) return;
    let usd: number;
    let credits: number;
    if (prev && prev.period === s.period) {
      usd = overage - (prev.read.overage ?? 0);
      credits = s.read.creditsUsed - prev.read.creditsUsed;
      if (usd < -1e-9) return rows.unreadable();
    } else {
      const start = periodStart(s);
      // A new period (the snapshot before it is another period), or the first of one that began where we can see.
      if (!prev && (start == null || start < loadedFrom)) return rows.unreadable();
      usd = overage;
      credits = s.read.creditsUsed;
    }
    if (Math.abs(usd) <= 1e-9) return;
    rows.push(fact({ service, date, path: [OVERAGE], net: usd, currency: s.read.currency, quantity: credits, unit: "Credits" }));
  });
  return rows.result();
}

/** Stored snapshots -> overage facts. No vendor call. */
export function deriveElevenLabsSpend(records: RawRecord[], ctx: DeriveContext<{ service: string }>): CollectOutput {
  const r = toElevenLabsFacts(records, ctx.options.service, ctx.window);
  return derived(ctx, "elevenlabs_derived", r, { snapshots: records.filter((x) => x.kind === ELEVENLABS_KINDS.subscription).length });
}

/** Spend facts for the window (fetch, then derive). Read-only and safe to re-run. */
export const collectElevenLabsSpend = viaRaw(fetchElevenLabsSpend, deriveElevenLabsSpend);
