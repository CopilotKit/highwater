import type { SpendConfig } from "../config/index.ts";
import { addDays } from "../time.ts";
import { Level, type LevelValue } from "../types.ts";

/** Small numbers the dashboard (v2/) shares. Pure: no I/O. */

/** Closed alerts and payment events this far back are listed. */
export const RECENT_DAYS = 30;

/** Monday of the ISO week that holds `day`. */
export function weekStart(day: string): string {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(day, -((dow + 6) % 7));
}

/** Contributor kinds from the outside in, as the schema lists them. */
const KIND_ORDER = ["org", "account", "project", "repo", "sku", "key", "seat", "card", "other"];
export const kindOrder = (k: string) => {
  const i = KIND_ORDER.indexOf(k);
  return i < 0 ? KIND_ORDER.length : i;
};

/** A card's level from the share of its limit used, as the card limit check grades it. */
export function cardLevel(config: SpendConfig, used: number | null): LevelValue {
  const k = config.checks.card_limit;
  return used == null || used < k.warn_at ? Level.OK : used >= k.urgent_at ? Level.URGENT : Level.WARN;
}
