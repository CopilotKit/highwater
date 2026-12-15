import type { HistoryLimit } from "./types.ts";

/**
 * The first-read depth of a connector whose vendor documents no history limit (ConnectorDescription.history, `cap`):
 * two years. It bounds the cost of a first read (requests, rate limits, page caps) and covers a year-over-year view.
 * An explicit collect.backfill_from or --backfill-from date may go further.
 */
export const HISTORY_CAP_DAYS = 730;

/** A `cap` history limit of HISTORY_CAP_DAYS (or `days`), with why no vendor limit applies. */
export const historyCap = (why: string, days = HISTORY_CAP_DAYS): HistoryLimit => ({ by: "cap", days, why });

/** A vendor history limit: the API serves no older days. */
export const vendorHistory = (days: number): HistoryLimit => ({ by: "vendor", days });
