import type { ResolvedOwner } from "../ai-config.ts";
import type { Watch } from "../types.ts";

/** What every watch must say; the rest default to "unknown / none" (see `watch`). */
export type WatchSpec = Pick<Watch, "id" | "platform" | "kind" | "name" | "ref" | "source" | "consoleUrl"> & Partial<Watch>;

/**
 * One runway watch (a key, a project budget, an org limit, a balance) with the defaults: no owner, project or team, no
 * limit, nothing known about spend or reset, enforced, not disabled, creation time unknown, no notes. Fields keep the Watch order.
 */
export function watch(s: WatchSpec): Watch {
  return {
    id: s.id,
    platform: s.platform,
    kind: s.kind,
    name: s.name,
    ref: s.ref,
    owner: s.owner ?? null,
    ownerPersonId: s.ownerPersonId ?? null,
    ownerSlackId: s.ownerSlackId ?? null,
    project: s.project ?? null,
    team: s.team ?? null,
    limitUsd: s.limitUsd ?? null,
    remainingUsd: s.remainingUsd ?? null,
    spend24hUsd: s.spend24hUsd ?? null,
    spend7dUsd: s.spend7dUsd ?? null,
    resetAt: s.resetAt ?? null,
    resetLabel: s.resetLabel ?? null,
    enforced: s.enforced ?? true,
    disabled: s.disabled ?? false,
    createdAt: s.createdAt ?? null,
    source: s.source,
    consoleUrl: s.consoleUrl,
    notes: s.notes ?? [],
    ...(s.unit ? { unit: s.unit } : {}),
    // Only what the provider gave: absent stays absent (an unknown disabled time never alerts).
    ...(s.disabledAt ? { disabledAt: s.disabledAt, disabledAtFrom: s.disabledAtFrom ?? "provider" } : {}),
    ...(s.hourlySpend ? { hourlySpend: s.hourlySpend } : {}),
    ...(s.usageUsd != null ? { usageUsd: s.usageUsd } : {}),
  };
}

/** A provider timestamp (epoch ms) as `Watch.createdAt`: null when it is missing or does not parse (an old key). */
export function createdAtFrom(ms: number): Date | null {
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** A resolved owner (ai-config resolveOwner) as watch fields. */
export function ownerFields(o: ResolvedOwner): Pick<Watch, "owner" | "ownerPersonId" | "ownerSlackId" | "team"> {
  return { owner: o.owner, ownerPersonId: o.person?.id ?? null, ownerSlackId: o.slackId, team: o.team };
}
