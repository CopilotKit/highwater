/**
 * Money parsing for connectors, in one place. Vendors send amounts as numbers, numeric strings or
 * integer cents; a missing or non-numeric amount is never read as $0 without being counted.
 */

/** A finite number, or a non-empty numeric string. Anything else (null, "", "n/a", NaN) is null. */
export function parseAmount(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string" || v.trim() === "") return null;
  const n = Number(v.trim());
  return Number.isFinite(n) ? n : null;
}

/**
 * Strict integer minor units (cents): a safe integer, or a string of digits with an optional "-" (trimmed). null for
 * anything else: missing, "", "1e3", "12.5", 0.4, or beyond 2^53 - 1 (Number.MAX_SAFE_INTEGER, where integers stop
 * being exact; numeric(18,2) holds more, so every value read here fits the database).
 */
export function parseCents(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d+$/.test(v.trim()) ? Number(v.trim()) : null;
  return n != null && Number.isSafeInteger(n) ? n : null;
}

/** Integer minor units (cents) to dollars. null when the amount is missing or not a number. */
export function fromCents(v: unknown): number | null {
  const n = parseAmount(v);
  return n == null ? null : n / 100;
}

/** "$1,234.56", "$1234.56", "US$ 12.50": a comma-grouped amount, or plain digits, with up to 2 decimals. */
const DOLLARS = /(?:US)?\$\s?((?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]{1,2})?)(?![0-9])/;

/** First dollar amount in free text (a mail subject or snippet). null when there is none. */
export function firstAmount(text: string): number | null {
  const m = text.match(DOLLARS);
  return m ? Number(m[1].replace(/,/g, "")) : null;
}

/** Counts amounts that were missing or not numbers during one read, so the connector can log them. */
export class AmountCounter {
  invalid = 0;

  /** The amount, or null (counted) when it is missing or not a number. */
  read(v: unknown): number | null {
    const n = parseAmount(v);
    if (n == null) this.invalid++;
    return n;
  }

  /** The amount, or 0 (counted) when it is missing or not a number. For sums where a row must still exist. */
  orZero(v: unknown): number {
    return this.read(v) ?? 0;
  }
}
