import { unexpectedShape } from "../../http.ts";
import type { FetchLike, LogFn } from "../../types.ts";
import { vendorClient, type VendorClient } from "../client.ts";
import { parseAmount } from "../money.ts";

/**
 * The ElevenLabs API: the client and the ONE reader of GET /v1/user/subscription
 * (elevenlabs.io/docs/api-reference/user/subscription/get). Spend (spend.ts) and the runway monitor (monitor.ts) both
 * read through here.
 */
export const SOURCE = "elevenlabs";
const BASE = "https://api.elevenlabs.io";
const PATH = "/v1/user/subscription";

/** The fields of the subscription read that highwater uses (the stored payload is the whole body). */
export interface ElevenLabsSubscription {
  tier?: string;
  character_count: number;
  character_limit: number;
  /** 0: usage-based billing (overage) off; a number: the overage cap in credits; "unlimited": no cap. */
  max_credit_limit_extension?: number | "unlimited" | null;
  can_extend_character_limit?: boolean;
  current_overage?: { amount?: unknown; currency?: string | null } | null;
  status?: string;
  next_character_count_reset_unix?: number | null;
  character_refresh_period?: string | null;
  next_invoice?: { amount_due_cents?: unknown; next_payment_attempt_unix?: number | null } | null;
  currency?: string | null;
}

/** The read of one subscription, in the terms highwater uses. */
export interface SubscriptionRead {
  creditsUsed: number;
  creditLimit: number;
  /** null: overage off (0); "unlimited": overage with no cap; a number: the overage cap in credits. */
  overageCap: number | "unlimited" | null;
  /** Overage this billing period, in the account currency (dollars); null when the API sends none. */
  overage: number | null;
  /** Next invoice amount in dollars; null when there is no next invoice. */
  nextInvoice: number | null;
  currency: string;
  resetAt: Date | null;
  /** The credit refresh period ("monthly_period"), for the reset label and the period's start. */
  refreshPeriod: string | null;
  status: string | null;
}

/** The API client for one key (`xi-api-key`). */
export function elevenlabsClient(o: { fetchImpl: FetchLike; apiKey: string; log?: LogFn; sleep?: (ms: number) => Promise<void> }): VendorClient {
  return vendorClient({ source: SOURCE, base: BASE, headers: { "xi-api-key": o.apiKey }, fetchImpl: o.fetchImpl, log: o.log, sleep: o.sleep });
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * A stored or fresh subscription body in highwater's terms. A body without numeric `character_count` and
 * `character_limit` is a changed API, not "nothing used": it throws.
 */
export function subscriptionRead(body: unknown): SubscriptionRead {
  const b = body as ElevenLabsSubscription | null;
  if (b == null || typeof b !== "object" || !finite(b.character_count) || !finite(b.character_limit)) throw unexpectedShape(SOURCE, PATH);
  const ext = b.max_credit_limit_extension;
  const cents = parseAmount(b.next_invoice?.amount_due_cents);
  const reset = finite(b.next_character_count_reset_unix) ? new Date(b.next_character_count_reset_unix * 1000) : null;
  return {
    creditsUsed: b.character_count,
    creditLimit: b.character_limit,
    overageCap: ext === "unlimited" ? "unlimited" : finite(ext) && ext > 0 ? ext : null,
    overage: parseAmount(b.current_overage?.amount),
    nextInvoice: cents == null ? null : cents / 100,
    currency: (b.current_overage?.currency || b.currency || "usd").toUpperCase(),
    resetAt: reset,
    refreshPeriod: typeof b.character_refresh_period === "string" ? b.character_refresh_period : null,
    status: typeof b.status === "string" ? b.status : null,
  };
}

/** GET /v1/user/subscription: the body as sent (stored raw), checked for the credit counts. */
export async function readSubscription(client: VendorClient): Promise<unknown> {
  const body = await client.get(PATH);
  subscriptionRead(body);
  return body;
}

/** Months in a refresh period ("monthly_period" 1, "3_month_period" 3, "6_month_period" 6, "annual_period" 12). Unknown: 1. */
export function periodMonths(p: string | null): number {
  return p === "annual_period" ? 12 : p === "6_month_period" ? 6 : p === "3_month_period" ? 3 : 1;
}
