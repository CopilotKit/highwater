import type { ChecksConfig, ConnectorConfig, SpendConfig } from "./config/index.ts";
import type { AiLimits } from "./connectors/ai-limits.ts";
import type { Platform } from "./types.ts";

/**
 * The AI key monitor's view of the config. Built from the one config file (highwater.yaml):
 * console-only limits come from each AI connector's `limits` block, key owners from `contributors`
 * rules with `kind: key`, people and mentions from `people` and `alerts.mentions`.
 */
export interface LimitsConfig {
  reviewedAt: Date | null;
  reviewedBy: string | null;
  balances: { platform: Platform; amountUsd: number; asOf: Date }[];
  orgLimits: { platform: Platform; monthlyUsd: number; enforced: boolean }[];
  projectLimits: { platform: Platform; projectId: string; name: string; monthlyUsd: number; enforced: boolean }[];
  autoRecharge: Partial<Record<Platform, { enabled: boolean; floorUsd: number | null; amountUsd: number | null }>>;
}

/** The limits one AI connector's watches use, resolved from its `limits` block. The collector only reads these. */
export interface PlatformLimits {
  balance: { amountUsd: number; asOf: Date } | null;
  orgLimit: { monthlyUsd: number; enforced: boolean } | null;
  projectLimits: { projectId: string; name: string; monthlyUsd: number; enforced: boolean }[];
}

/** The resolved limits of the enabled connector of one type (config check allows one per AI type). */
export function platformLimits(limits: LimitsConfig, platform: Platform): PlatformLimits {
  const b = limits.balances.find((x) => x.platform === platform);
  const o = limits.orgLimits.find((x) => x.platform === platform);
  return {
    balance: b ? { amountUsd: b.amountUsd, asOf: b.asOf } : null,
    orgLimit: o ? { monthlyUsd: o.monthlyUsd, enforced: o.enforced } : null,
    projectLimits: limits.projectLimits.filter((x) => x.platform === platform).map(({ projectId, name, monthlyUsd, enforced }) => ({ projectId, name, monthlyUsd, enforced })),
  };
}

export interface Person {
  id: string;
  name: string;
  slackId: string | null;
  emails: string[];
  team: string | null;
}

export interface OwnersConfig {
  people: Record<string, Person>;
  keys: { platform: Platform; keyId: string; person: string | null; team: string | null; slackId: string | null }[];
  mentions: { urgent: string[]; critical: string[] };
}

export interface Config {
  limits: LimitsConfig;
  owners: OwnersConfig;
  timeZone: string;
  /** Digest time, local "HH:MM". */
  digestAt: string;
  /** Day of the weekly leaderboard, e.g. "monday" (`outputs.digest.weekly_on`). */
  weeklyOn: string;
  runway: ChecksConfig["runway"];
}

export const AI_PLATFORMS = ["openrouter", "openai", "anthropic"] as const;

function toDate(s: string, what: string): Date {
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new Error(`${what}: not a date: ${s}`);
  return d;
}

/** The enabled AI connectors (openrouter, openai, anthropic). A disabled one adds no limits and no key. */
export function aiConnectors(c: SpendConfig): ConnectorConfig[] {
  return c.connectors.filter((k) => k.enabled && (AI_PLATFORMS as readonly string[]).includes(k.type));
}

/** Build the AI key monitor config from the validated config file. */
export function aiMonitorConfig(c: SpendConfig): Config {
  const limits: LimitsConfig = { reviewedAt: null, reviewedBy: null, balances: [], orgLimits: [], projectLimits: [], autoRecharge: {} };
  for (const k of aiConnectors(c)) {
    const l = (k.options as { limits: AiLimits }).limits;
    const p = k.type;
    if (l.reviewed_at) {
      const d = toDate(l.reviewed_at, `connectors.${k.id}.limits.reviewed_at`);
      // The oldest review date is the honest one.
      if (!limits.reviewedAt || d < limits.reviewedAt) {
        limits.reviewedAt = d;
        limits.reviewedBy = l.reviewed_by;
      }
    }
    if (l.balance) limits.balances.push({ platform: p, amountUsd: l.balance.amount, asOf: toDate(l.balance.as_of, `connectors.${k.id}.limits.balance.as_of`) });
    if (l.org_limit) limits.orgLimits.push({ platform: p, monthlyUsd: l.org_limit.monthly, enforced: l.org_limit.enforced });
    for (const pl of l.project_limits) limits.projectLimits.push({ platform: p, projectId: pl.project_id, name: pl.name ?? pl.project_id, monthlyUsd: pl.monthly, enforced: pl.enforced });
    if (l.auto_recharge) limits.autoRecharge[p] = { enabled: l.auto_recharge.enabled, floorUsd: l.auto_recharge.floor, amountUsd: l.auto_recharge.amount };
  }

  const people: Record<string, Person> = {};
  for (const [id, p] of Object.entries(c.people)) people[id] = { id, name: p.name, slackId: p.slack_id, emails: p.emails, team: p.team };

  const typeOf = (connector: string | null) => c.connectors.find((k) => k.id === connector)?.type ?? connector;
  const keys: OwnersConfig["keys"] = [];
  for (const r of c.contributors) {
    if (r.match.kind !== "key" || !r.match.id || !r.match.connector) continue;
    const platform = typeOf(r.match.connector);
    if (!platform) continue;
    keys.push({ platform, keyId: r.match.id, person: r.set.owner, team: r.set.team, slackId: r.set.slack_id });
  }

  return {
    limits,
    owners: { people, keys, mentions: { urgent: c.alerts.mentions.urgent, critical: c.alerts.mentions.critical } },
    timeZone: c.org.time_zone,
    digestAt: c.outputs.digest.time,
    weeklyOn: c.outputs.digest.weekly_on,
    runway: c.checks.runway,
  };
}

export interface ResolvedOwner {
  owner: string | null;
  team: string | null;
  person: Person | null;
  slackId: string | null;
}

/**
 * Who owns a key. Order: a `contributors` rule for the key, then the provider's owner email matched to
 * a person, then a key name that starts with a person id followed by `-`, `_` or a space (the longest
 * id wins, so ids may contain `-` and `_`), then the raw provider owner, else unowned.
 */
export function resolveOwner(
  owners: OwnersConfig,
  platform: Platform,
  keyId: string,
  keyName: string,
  providerOwner: { email?: string | null; label?: string | null } = {},
): ResolvedOwner {
  const entry = owners.keys.find((k) => k.platform === platform && k.keyId === keyId);
  if (entry) {
    const person = entry.person ? owners.people[entry.person] ?? null : null;
    // A key mapped to a team only is owned by that team, not "unowned".
    const owner = person?.name ?? entry.person ?? (entry.team ? `team ${entry.team}` : null);
    return { owner, team: entry.team ?? person?.team ?? null, person, slackId: entry.slackId ?? person?.slackId ?? null };
  }
  const email = providerOwner.email?.toLowerCase();
  if (email) {
    const person = Object.values(owners.people).find((p) => p.emails.includes(email)) ?? null;
    if (person) return { owner: person.name, team: person.team, person, slackId: person.slackId };
  }
  const person = personByKeyName(owners, keyName);
  if (person) return { owner: person.name, team: person.team, person, slackId: person.slackId };
  if (email) return { owner: email, team: null, person: null, slackId: null };
  if (providerOwner.label) return { owner: providerOwner.label, team: null, person: null, slackId: null };
  return { owner: null, team: null, person: null, slackId: null };
}

/** The person whose id starts the key name, e.g. `mary-jane` for "mary-jane-prod". Longest id wins. */
function personByKeyName(owners: OwnersConfig, keyName: string): Person | null {
  const name = keyName.toLowerCase();
  let best: Person | null = null;
  for (const [id, p] of Object.entries(owners.people)) {
    const sep = name.charAt(id.length);
    if (name.startsWith(id.toLowerCase()) && (sep === "-" || sep === "_" || sep === " ") && (!best || id.length > best.id.length)) best = p;
  }
  return best;
}
