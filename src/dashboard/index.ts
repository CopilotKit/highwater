import type { SpendConfig } from "../config/index.ts";
import type { Db } from "../db.ts";
import type { Page } from "./serve.ts";
import { v2Pages } from "./v2/index.ts";

export type { Page } from "./serve.ts";

export interface DashboardOptions {
  config: SpendConfig;
  db: Db;
  log: (m: Record<string, unknown>) => void;
  /** The clock. Tests may pin it. */
  now?: () => Date;
  /** An admin can mark a personal-looking charge as company here (web.ts reviewDb): the overview draws the [X]. */
  reviews?: boolean;
}

/**
 * The dashboard: v2, the approved prototype's layout, at the root (v2/index.ts). Read-only, behind the login (a review
 * is its own endpoint, dashboard/review.ts).
 */
export function dashboardPages(o: DashboardOptions): Record<string, Page> {
  return v2Pages({ config: o.config, db: o.db, log: o.log, clock: o.now ?? (() => new Date()), reviews: o.reviews ?? false });
}

/**
 * Where an old address now lives, or null. v2 was under /v2/ before it moved to the root, so /v2 and
 * /v2/<page> go to that page. Only known pages are
 * targets, so no path (e.g. /v2//host) can redirect off the site.
 */
export function movedPath(path: string, pages: Record<string, Page>): string | null {
  if (path !== "/v2" && !path.startsWith("/v2/")) return null;
  const to = path === "/v2" ? "/" : path.slice("/v2".length);
  return Object.hasOwn(pages, to) ? to : null;
}
