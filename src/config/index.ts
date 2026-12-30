import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { connectorFor, connectorTypes } from "../connectors/registry.ts";
import type { Connector } from "../connectors/types.ts";
import { normalizeEmail } from "../email.ts";
import { PRODUCT } from "../name.ts";
import { BUILTIN_CATEGORIES, CATEGORY_GROUPS, CONTRIBUTOR_KINDS, COST_TYPES, UNCATEGORIZED, type Category } from "../taxonomy.ts";
import {
  ConfigError,
  ID,
  TIME,
  boolean,
  envName,
  isoDate,
  list,
  number,
  object,
  optional,
  record,
  string,
  type Issue,
  type Schema,
} from "./schema.ts";

export const DEFAULT_CONFIG_PATH = "./config/highwater.yaml";

/** Every threshold in spec section 8. A config only lists what it changes. */
const checksSchema = object({
  // Which scopes the trend checks (spike, week over week, month pace) run on.
  scopes: list(string({ enum: ["company", "category", "service", "contributor"] }), { default: ["service", "contributor"] }),
  // Contributor checks run on the top N contributors of each kind per service, by the last 28 days.
  top_contributors: number({ default: 10, min: 1 }),
  close_after_days_in_range: number({ default: 3, min: 1 }),
  spike: object({
    factor: number({ default: 2.5, min: 1 }),
    urgent_factor: number({ default: 5, min: 1 }),
    critical_factor: number({ default: 10, min: 1 }),
    critical_over: number({ default: 2000, min: 0 }),
    // A ratio alone makes a spike URGENT or CRITICAL only when the day is at least this many dollars over its
    // baseline; under it the level drops to the highest one whose floor it meets (WARN at least, past `floor_*`).
    urgent_floor: number({ default: 250, min: 0 }),
    critical_floor: number({ default: 500, min: 0 }),
    floor_service: number({ default: 250, min: 0 }),
    floor_contributor: number({ default: 100, min: 0 }),
    baseline_days: number({ default: 28, min: 3 }),
    min_history_days: number({ default: 14, min: 1 }),
    lookback_days: number({ default: 120, min: 7 }),
    compare: string({ default: "list_price", enum: ["list_price", "net"] }),
  }),
  month_pace: object({
    over_budget_factor: number({ default: 1.25, min: 1 }),
    critical_factor: number({ default: 2, min: 1 }),
    floor: number({ default: 500, min: 0 }),
  }),
  new_spender: object({
    daily_floor: number({ default: 50, min: 0 }),
    warmup_days: number({ default: 7, min: 0 }),
    within_days: number({ default: 30, min: 1 }),
  }),
  week_over_week: object({
    factor: number({ default: 1.5, min: 1 }),
    floor: number({ default: 500, min: 0 }),
  }),
  budget: object({ warn_at: number({ default: 0.8, min: 0, max: 1 }) }),
  card_limit: object({ warn_at: number({ default: 0.8, min: 0, max: 1 }), urgent_at: number({ default: 0.95, min: 0, max: 1 }) }),
  stale_source: object({ lag_factor: number({ default: 2, min: 1 }), critical_hours: number({ default: 24, min: 1 }) }),
  // A card decline is WARN under decline_critical_at (the amount the merchant tried, USD) unless the same merchant and
  // card have kept declining for more than decline_repeat_days; CRITICAL otherwise. Failed and past-due are CRITICAL.
  payment: object({ enabled: boolean(true), decline_critical_at: number({ default: 100, min: 0 }), decline_repeat_days: number({ default: 7, min: 1 }) }),
  // A card paying a connected vendor's account that highwater cannot read (spend/unseen.ts).
  unseen_account: object({ enabled: boolean(true) }),
  // The AI key monitor's runway levels (hours left on a key, balance or budget).
  runway: object({
    warn_used: number({ default: 0.5, min: 0, max: 1 }),
    urgent_used: number({ default: 0.95, min: 0, max: 1 }),
    warn_hours: number({ default: 168, min: 1 }),
    urgent_hours: number({ default: 48, min: 1 }),
    critical_hours: number({ default: 12, min: 1 }),
    warn_spike_factor: number({ default: 2, min: 1 }),
    urgent_spike_factor: number({ default: 3, min: 1 }),
    // A ratio spike (WARN or URGENT) also needs 24 h spend at least this many USD over the 7 day daily average.
    spike_floor_usd: number({ default: 25, min: 0 }),
    urgent_spike_usd: number({ default: 300, min: 0 }),
    // A prepaid balance under this many USD is WARN, only when it has no spend to forecast from. With spend known, its
    // level comes from the hours left (warn/urgent/critical_hours). The name is kept so existing configs still load.
    critical_balance_usd: number({ default: 150, min: 0 }),
    repeat_hours: number({ default: 24, min: 1 }),
  }),
});

/** One Slack user id: U or W, then 8 or more capitals and digits. No list, no channel. */
export const SLACK_USER_ID = /^[UW][A-Z0-9]{8,}$/;

const personSchema = object({
  name: string(),
  email: optional(string()),
  emails: list(string()),
  slack_id: optional(string()),
  team: optional(string()),
});

const tagsSchema = record(string());

const serviceSchema = object({
  name: optional(string()),
  vendor: optional(string()),
  category: string({ default: UNCATEGORIZED }),
  cost_type: string({ default: "metered", enum: COST_TYPES }),
  owner: optional(string()),
  tags: tagsSchema,
  // The spend source: the connector whose facts make this service's total. Facts from other connectors (a card
  // charge paying a vendor read directly) are its payment, kept for reconciliation and never added.
  primary_connector: optional(string()),
  // Contributor kinds checked on their own, besides the service total.
  check_kinds: list(string({ enum: CONTRIBUTOR_KINDS })),
});

const matchSchema = object({
  connector: optional(string()),
  service: optional(string()),
  kind: optional(string({ enum: CONTRIBUTOR_KINDS })),
  name: optional(string()),
  id: optional(string()),
});

const contributorRuleSchema = object({
  match: matchSchema,
  set: object({ owner: optional(string()), team: optional(string()), slack_id: optional(string()) }),
});

const budgetSchema = object({
  scope: object({
    total: boolean(false),
    category: optional(string()),
    service: optional(string()),
    connector: optional(string()),
    kind: optional(string({ enum: CONTRIBUTOR_KINDS })),
    name: optional(string()),
  }),
  monthly: number({ min: 0 }),
  daily_warn: optional(number({ min: 0 })),
});

const LEVELS = ["warn", "urgent", "critical"] as const;

const alertsSchema = object({
  // DRY-RUN until true (or env HIGHWATER_LIVE=true): nothing is posted to Slack or Notion; messages go to the log.
  // The database is still written (facts, alert state), so a dry run shows what live would do.
  live: boolean(false),
  // A newly found alert posts only if its newest flagged day is this recent. Older ones are recorded quietly.
  notify_window_days: number({ default: 2, min: 0 }),
  default_route: optional(string()),
  routes: list(
    object({
      match: object({
        level: optional(string({ enum: LEVELS })),
        category: optional(string()),
        service: optional(string()),
        check: optional(string()),
      }),
      to: list(string()),
      mention: list(string()),
    }),
  ),
  // People mentioned by level when no route says otherwise.
  mentions: object({ warn: list(string()), urgent: list(string()), critical: list(string()) }),
});

const outputsSchema = object({
  slack: object({
    // A bot token for the digest chart (outputs.digest.chart): files:write to upload, channels:read and groups:read to find
    // each channel by its name here. Webhooks cannot upload files. The bot must be a member of the channel.
    bot_token_env: optional(envName()),
    channels: record(object({ webhook_env: envName() }), { keyPattern: ID }),
  }),
  notion: object({
    token_env: envName("NOTION_TOKEN"),
    spend_page_id: optional(string()),
    alerts_database_id: optional(string()),
    // Service id -> page id of its row in the service registry, for the computed properties.
    service_pages: record(string()),
    // The AI key monitor's daily history database.
    history_database_id: optional(string()),
  }),
  // weekly_on: the day of the weekly AI spend leaderboard, which is no longer posted. Accepted and unused, so a config
  // that sets it still loads.
  digest: object({ time: string({ default: "08:00", pattern: TIME, hint: "HH:MM" }), weekly_on: string({ default: "monday", enum: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] }),
    // Post the digest as the dashboard's daily spend chart (a PNG uploaded with the bot token), not text. Without the
    // bot token's value at run time the digest falls back to text.
    chart: boolean(false),
  }),
  heartbeat: object({ url_env: optional(envName()) }),
  // The finance reviewers' private digest of personal-looking card charges (personal-review.ts): each morning, a Slack
  // DM to each reviewer (by email: people.<id>.slack_id when a person lists that email, else users.lookupByEmail) with
  // "Looks fine" and "Follow up" buttons. Needs the bot token (chat:write, im:write, users:read.email). The buttons
  // post to <web.public_url>/slack/actions, signed with the app's signing secret. Empty: no digest, no endpoint.
  personal_review: object({
    reviewers: list(string()),
    signing_secret_env: envName("SLACK_SIGNING_SECRET"),
  }),
  // The dashboard base URL for links in alerts (<url>/alerts). Empty = web.public_url; neither = no link.
  dashboard_url: optional(string()),
});

/** Lowercase host names only: no "@", no wildcard, no scheme. */
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
/** Hosts where a plain-http public URL is allowed (a developer's machine). */
/** An email address, after normalizeEmail: one @, a dotted domain, no spaces. */
const EMAIL = /^[^\s@]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Shortest session secret the web command accepts (HMAC key for the session cookie). */
export const MIN_SESSION_SECRET_LENGTH = 32;

/**
 * Who may sign in to the web UI. Today: an OpenID Connect provider plus the Workspace domains it vouches for.
 * Later restrictions (allowed_emails, groups) are new keys here and new rules in auth/policy.ts.
 */
const webAuthSchema = object({
  provider: string({ default: "google", enum: ["google"] }),
  // Required, non-empty: the provider's hosted-domain claim must be one of these (the email suffix alone is not trusted).
  allowed_domains: list(string({ pattern: DOMAIN, hint: "a lowercase domain such as example.com" })),
  client_id_env: envName("OIDC_CLIENT_ID"),
  client_secret_env: envName("OIDC_CLIENT_SECRET"),
  // HMAC key for the session cookie, at least 32 characters. Changing it signs everyone out.
  session_secret_env: envName("WEB_SESSION_SECRET"),
  session_hours: number({ default: 12, min: 1, max: 24 * 7 }),
  // Google account emails, matched exactly after trimming and lowercasing (auth/policy.ts). SSO authenticates;
  // authorized_users authorizes: nobody else gets in, admins included. authorized_admins: those of the authorized
  // users who also see the admin-only parts (personal-looking charges and their cardholders, the Excluded row).
  authorized_users: list(string()),
  authorized_admins: list(string()),
  cookie: object({
    // __Host- makes the browser keep the cookie on this exact host, over HTTPS, for every path.
    name: string({ default: `__Host-${PRODUCT}_session`, pattern: /^[A-Za-z0-9_-]+$/, hint: "letters, digits, _ and -" }),
    secure: boolean(true),
  }),
});

const webSchema = object({
  // Where people reach the web UI, e.g. https://spend.example.com. The login callback is <public_url>/auth/callback.
  public_url: optional(string()),
  // No auth block: the web command binds 127.0.0.1 and serves /livez and /healthz only.
  auth: optional(webAuthSchema),
  // The env var with the review login's database URL: with it, admins can mark a personal-looking charge as company
  // (the dashboard's [X]). That login may only write charge_review and reclassify held_charge (docs/deploy.md). Unset,
  // or its env var empty: no [X] and no review endpoint; the web keeps its read-only login for everything else.
  review_database_url_env: optional(envName()),
  // The MCP endpoint (/mcp) and its OAuth server. Off by default. Enabled, it needs web.auth (a grant is a signed-in
  // person's) and the env var MCP_DATABASE_URL (the highwater_mcp login, docs/deploy.md).
  mcp: object({
    enabled: boolean(false),
    // Access token lifetime.
    token_minutes: number({ default: 60, min: 1, max: 24 * 60 }),
    // Refresh token lifetime; each use rotates it; never past the grant's end.
    refresh_days: number({ default: 7, min: 1, max: 90 }),
    // Absolute grant lifetime from consent; then sign in again.
    grant_max_days: number({ default: 7, min: 1, max: 90 }),
    // A grant unused this long expires.
    idle_grant_days: number({ default: 3, min: 1, max: 90 }),
    // Requests with a valid token only.
    global_requests_per_minute: number({ default: 600, min: 1 }),
    // Failed authentications per client address (no, malformed or bad token); over it, the address gets 429 before any
    // token lookup. A valid token never counts.
    ip_auth_failures_per_minute: number({ default: 60, min: 1 }),
    // Per grant.
    requests_per_minute: number({ default: 60, min: 1 }),
    // Per tool result.
    max_rows: number({ default: 500, min: 1, max: 10_000 }),
    // When true, a current admin can grant highwater:admin and highwater:operate.
    admin_scope_grantable: boolean(false),
    // HTTPS hosts a client may redirect to besides loopback (http://127.0.0.1:*, http://localhost:*), e.g. claude.ai.
    redirect_hosts: list(string({ pattern: DOMAIN, hint: "a lowercase host name such as claude.ai" })),
  }),
});

/** The env var with the MCP login's database URL (highwater_mcp). Required when web.mcp.enabled. */
export const MCP_DATABASE_URL_ENV = "MCP_DATABASE_URL";

/** collect.backfill_from: a real date (YYYY-MM-DD), or `max`. */
const dateOrMax: Schema<string> = (v, path, issues) => (v === "max" ? "max" : isoDate()(v, path, issues));

const rootSchema = object({
  version: number({ min: 1, max: 1 }),
  org: object({
    name: string(),
    time_zone: string({ default: "UTC" }),
    currency: string({ default: "USD", pattern: /^[A-Z]{3}$/, hint: "an ISO 4217 code such as USD" }),
  }),
  storage: object({ database_url_env: envName("DATABASE_URL") }),
  // First vendor day to read on a fresh database (per connector, the first time it is read): backfill_from a date, or
  // max (each connector's declared history limit, ConnectorDescription.history), or backfill_days ago. Neither set:
  // max. Later runs re-read a trailing window only.
  // exclude_accounts: case-insensitive substrings of a line-item name (an account, a key, a repo); see spend/exclusions.ts.
  collect: object({ backfill_from: optional(dateOrMax), backfill_days: optional(number({ min: 1 })), exclude_accounts: list(string()) }),
  connectors: record((v) => v as Record<string, unknown>, { keyPattern: ID }),
  services: record(serviceSchema, { keyPattern: ID }),
  taxonomy: object({
    // A built-in category can be renamed or moved to another group; a new one needs both.
    categories: record(object({ name: string(), group: optional(string({ enum: CATEGORY_GROUPS })) }), { keyPattern: ID }),
  }),
  people: record(personSchema, { keyPattern: ID }),
  contributors: list(contributorRuleSchema),
  budgets: list(budgetSchema),
  checks: checksSchema,
  alerts: alertsSchema,
  outputs: outputsSchema,
  web: webSchema,
});

type Root = ReturnType<typeof rootSchema>;

/** The checks block with every default filled in. */
export function defaultChecks(): ChecksConfig {
  return checksSchema({}, "checks", []);
}
export type ChecksConfig = Root["checks"];
export type ServiceConfig = ReturnType<typeof serviceSchema> & { id: string };
export type PersonConfig = ReturnType<typeof personSchema> & { id: string };
export type ContributorRule = ReturnType<typeof contributorRuleSchema>;
export type BudgetConfig = ReturnType<typeof budgetSchema>;
export type AlertsConfig = Root["alerts"];
export type OutputsConfig = Root["outputs"];
export type WebAuthConfig = ReturnType<typeof webAuthSchema>;
/** The web block after validation: public_url has no trailing slash, and is set whenever auth is. */
export interface WebConfig {
  public_url: string | null;
  auth: WebAuthConfig | null;
  /** The env var with the review login ("Mark as company"), or null: no reviews. */
  review_database_url_env: string | null;
  /** The MCP endpoint and its OAuth server (web.mcp), every default filled in. */
  mcp: WebMcpConfig;
}
export type WebMcpConfig = Root["web"]["mcp"];

/** A connector entry after validation. `options` is the connector's own block. */
export interface ConnectorConfig {
  id: string;
  type: string;
  enabled: boolean;
  everyHours: number;
  settleDays: number;
  /** closed_before: from this day on, reads ask for and replace no day before it (spend/windows.ts closedFloor). */
  closedBefore: string | null;
  options: unknown;
  /** auth option key -> env var name. */
  auth: Record<string, string>;
  connector: Connector;
}

export interface SpendConfig {
  version: number;
  org: Root["org"];
  storage: Root["storage"];
  collect: Root["collect"];
  connectors: ConnectorConfig[];
  services: ServiceConfig[];
  categories: Category[];
  people: Record<string, PersonConfig>;
  contributors: ContributorRule[];
  budgets: BudgetConfig[];
  checks: ChecksConfig;
  alerts: AlertsConfig;
  outputs: OutputsConfig;
  web: WebConfig;
}

const COMMON_CONNECTOR_KEYS = new Set(["type", "enabled", "every_hours", "settle_days", "closed_before"]);

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Values that look like a credential pasted into the file instead of an env var name. */
const SECRET_SHAPES = [
  /^gh[pousr]_[A-Za-z0-9]{20,}$/,
  /^github_pat_/,
  /^xox[abprs]-/,
  /^https:\/\/hooks\.slack\.com\//,
  /^sk-[A-Za-z0-9_-]{16,}/,
  /^(sk|rk)_(live|test)_/,
  /^AKIA[0-9A-Z]{16}$/,
  /^(secret_|ntn_)[A-Za-z0-9]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^https:\/\/uptime\.betterstack\.com\/api\/v1\/heartbeat\//,
];

export function rawSecrets(v: unknown, path: string): Issue[] {
  if (typeof v === "string") return SECRET_SHAPES.some((re) => re.test(v.trim())) ? [{ path, message: "looks like a secret; put it in an env var and name the variable here" }] : [];
  if (Array.isArray(v)) return v.flatMap((x, i) => rawSecrets(x, `${path}[${i}]`));
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => rawSecrets(x, path ? `${path}.${k}` : k));
  return [];
}

/** Parse and validate config text. Throws ConfigError with every issue. Does not read the environment. */
export function parseConfig(text: string): SpendConfig {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    throw new ConfigError([{ path: "(file)", message: `is not valid YAML: ${e instanceof Error ? e.message.split("\n")[0] : "parse error"}` }]);
  }
  const issues: Issue[] = [];
  issues.push(...rawSecrets(raw, ""));
  const root = rootSchema(raw, "", issues);

  if (!validTimeZone(root.org.time_zone)) issues.push({ path: "org.time_zone", message: `is not an IANA time zone: "${root.org.time_zone}"` });

  // Categories: built-ins, renamed or extended by config.
  const categories = new Map<string, Category>(BUILTIN_CATEGORIES.map((c) => [c.id, { ...c }]));
  for (const [id, c] of Object.entries(root.taxonomy.categories)) {
    const b = categories.get(id);
    const group = c.group as Category["group"] | null;
    if (b) categories.set(id, { ...b, name: c.name, group: group ?? b.group });
    else if (!group) issues.push({ path: `taxonomy.categories.${id}.group`, message: `is required for a new category (one of ${CATEGORY_GROUPS.join(", ")})` });
    else categories.set(id, { id, name: c.name, group, builtin: false });
  }

  // Connectors: common keys here, the rest by the connector's own schema.
  const connectors: ConnectorConfig[] = [];
  const serviceRefs: { path: string; id: string; connector: string; builtIn: boolean }[] = [];
  for (const [id, block] of Object.entries(root.connectors)) {
    const path = `connectors.${id}`;
    if (block == null || typeof block !== "object" || Array.isArray(block)) {
      issues.push({ path, message: "must be a map" });
      continue;
    }
    const type = string()(block.type, `${path}.type`, issues);
    const connector = connectorFor(type);
    if (!connector) {
      if (type) issues.push({ path: `${path}.type`, message: `unknown connector type "${type}" (known: ${connectorTypes().join(", ")})` });
      continue;
    }
    const rest = Object.fromEntries(Object.entries(block).filter(([k]) => !COMMON_CONNECTOR_KEYS.has(k)));
    const options = connector.options(rest, path, issues) as { auth?: Record<string, string | null> };
    const auth: Record<string, string> = {};
    for (const cred of connector.describe.credentials) {
      const name = options.auth?.[cred.option];
      if (name) auth[cred.option] = name;
    }
    issues.push(...credentialSetIssues(connector, auth, `${path}.auth`));
    for (const r of connector.serviceRefs?.(options) ?? []) serviceRefs.push({ path: `${path}.${r.path}`, id: r.id, connector: id, builtIn: r.builtIn === true });
    if (block.closed_before != null && !connector.describe.readsByDay) {
      const can = connectorTypes().filter((t) => connectorFor(t)?.describe.readsByDay);
      issues.push({ path: `${path}.closed_before`, message: `not available for "${type}": it does not read and store its spend day by day (available for: ${can.join(", ")})` });
    }
    connectors.push({
      id,
      type,
      enabled: boolean(true)(block.enabled, `${path}.enabled`, issues),
      everyHours: number({ default: connector.describe.everyHours, min: 1 })(block.every_hours, `${path}.every_hours`, issues),
      settleDays: number({ default: connector.describe.settleDays, min: 0 })(block.settle_days, `${path}.settle_days`, issues),
      closedBefore: optional(isoDate())(block.closed_before, `${path}.closed_before`, issues),
      options,
      auth,
      connector,
    });
  }
  if (connectors.length === 0) issues.push({ path: "connectors", message: "needs at least one connector" });
  // One enabled connector per org-wide type (the AI providers): their key and console limits are global.
  const enabledByType = new Map<string, string>();
  for (const k of connectors) {
    if (!k.enabled || !k.connector.describe.onePerType) continue;
    const first = enabledByType.get(k.type);
    if (first) issues.push({ path: `connectors.${k.id}`, message: `only one enabled ${k.type} connector is allowed ("${first}" is already enabled); disable or remove one` });
    else enabledByType.set(k.type, k.id);
  }

  const people: Record<string, PersonConfig> = {};
  for (const [id, p] of Object.entries(root.people)) people[id] = { ...p, id, emails: [...p.emails, ...(p.email ? [p.email] : [])].map((e) => e.toLowerCase()) };
  const personRef = (id: string | null | undefined, path: string) => {
    if (id && !people[id]) issues.push({ path, message: `"${id}" is not listed under people` });
  };

  const connectorIds = new Set(connectors.map((c) => c.id));
  const connectorTypeSet = new Set(connectors.map((c) => c.type));
  const services: ServiceConfig[] = Object.entries(root.services).map(([id, s]) => ({ ...s, id }));
  for (const s of services) {
    if (!categories.has(s.category)) issues.push({ path: `services.${s.id}.category`, message: `unknown category "${s.category}"` });
    if (s.primary_connector && !connectorIds.has(s.primary_connector)) issues.push({ path: `services.${s.id}.primary_connector`, message: `no connector "${s.primary_connector}"` });
    personRef(s.owner, `services.${s.id}.owner`);
  }
  const serviceIds = new Set(services.map((s) => s.id));
  const serviceRef = (id: string | null | undefined, path: string) => {
    if (id && !serviceIds.has(id)) issues.push({ path, message: `no service "${id}" under services` });
  };
  const connectorRef = (c: string | null | undefined, path: string) => {
    if (c && !connectorIds.has(c) && !connectorTypeSet.has(c)) issues.push({ path, message: `no connector or connector type "${c}"` });
  };
for (const r of serviceRefs) if (!r.builtIn) serviceRef(r.id, r.path);
// A service two connectors feed has one spend source (primary_connector), or both would be added up. With none named,
// it is the one enabled vendor connector that books the service (its totals: invoices, billed meters); a card or payment
// ledger feeding the same service is then its payment, never added. Only two vendor connectors need it named.
const feeders = new Map<string, Set<string>>();
for (const r of serviceRefs) feeders.set(r.id, (feeders.get(r.id) ?? new Set()).add(r.connector));
const byId = new Map(connectors.map((k) => [k.id, k]));
for (const s of services) {
  const from = feeders.get(s.id);
  if (!from || from.size < 2 || s.primary_connector) continue;
  const on = [...from].map((id) => byId.get(id)!).filter((k) => k.enabled);
  const vendors = on.filter((k) => k.connector.describe.costType !== "card");
  const implied = vendors.length === 1 ? vendors[0] : vendors.length === 0 && on.length === 1 ? on[0] : null;
  if (implied) s.primary_connector = implied.id;
  else issues.push({ path: `services.${s.id}.primary_connector`, message: `is required: connectors ${[...from].join(", ")} all feed this service; name the one whose facts are its spend (the others are its payment)` });
}
  root.contributors.forEach((r, i) => {
    personRef(r.set.owner, `contributors[${i}].set.owner`);
    connectorRef(r.match.connector, `contributors[${i}].match.connector`);
    serviceRef(r.match.service, `contributors[${i}].match.service`);
  });
  for (const lvl of ["warn", "urgent", "critical"] as const) root.alerts.mentions[lvl].forEach((p, i) => personRef(p, `alerts.mentions.${lvl}[${i}]`));
  const channels = new Set(Object.keys(root.outputs.slack.channels));
  const channelRef = (ch: string, path: string) => {
    if (!channels.has(ch)) issues.push({ path, message: `no Slack channel "${ch}" under outputs.slack.channels` });
  };
  if (root.alerts.default_route) channelRef(root.alerts.default_route, "alerts.default_route");
  if (root.outputs.digest.chart) {
    // The digest goes to the default route; the chart is uploaded there with the bot token, to the channel of that name.
    if (!root.outputs.slack.bot_token_env) issues.push({ path: "outputs.slack.bot_token_env", message: "is required when outputs.digest.chart is true" });
  }
  root.alerts.routes.forEach((r, i) => {
    r.to.forEach((ch, j) => channelRef(ch, `alerts.routes[${i}].to[${j}]`));
    r.mention.forEach((p, j) => personRef(p, `alerts.routes[${i}].mention[${j}]`));
  });
  root.budgets.forEach((b, i) => {
    const s = b.scope;
    const n = [s.total, s.category != null, s.service != null, s.connector != null].filter(Boolean).length;
    if (n !== 1) issues.push({ path: `budgets[${i}].scope`, message: "needs exactly one of total, category, service, connector" });
    if (s.category && !categories.has(s.category)) issues.push({ path: `budgets[${i}].scope.category`, message: `unknown category "${s.category}"` });
    serviceRef(s.service, `budgets[${i}].scope.service`);
    connectorRef(s.connector, `budgets[${i}].scope.connector`);
    // kind and name pick contributors, so they only go with a service or connector scope.
    if ((s.kind || s.name) && !s.service && !s.connector) issues.push({ path: `budgets[${i}].scope`, message: "kind and name apply only with service or connector (a contributor budget)" });
  });

  const web = webIssues(root.web, issues);
  root.outputs.personal_review.reviewers = reviewerIssues(root.outputs, web, issues);
  // A reviewer's slack_id gets card details in a DM: it must be one Slack user ("U1,U2" would open a group DM).
  for (const [id, p] of Object.entries(root.people)) {
    const own = [p.email, ...p.emails].filter((e): e is string => !!e).map(normalizeEmail);
    if (p.slack_id && own.some((e) => root.outputs.personal_review.reviewers.includes(e)) && !SLACK_USER_ID.test(p.slack_id)) {
      issues.push({ path: `people.${id}.slack_id`, message: "must be one Slack user id (U or W, then letters and digits), as this person is a personal_review reviewer" });
    }
  }

  if (issues.length) throw new ConfigError(issues);
  return {
    version: root.version,
    org: root.org,
    storage: root.storage,
    collect: root.collect,
    connectors,
    services,
    categories: [...categories.values()],
    people,
    contributors: root.contributors,
    budgets: root.budgets,
    checks: root.checks,
    alerts: root.alerts,
    outputs: root.outputs,
    web,
  };
}

/** Cross-field rules for the web block. Records issues and returns the normalized block. */
function webIssues(w: Root["web"], issues: Issue[]): WebConfig {
  let publicUrl: string | null = null;
  if (w.public_url) {
    let u: URL | null = null;
    try {
      u = new URL(w.public_url);
    } catch {
      issues.push({ path: "web.public_url", message: `must be an absolute URL such as https://spend.example.com; got "${w.public_url}"` });
    }
    if (u) {
      if (u.protocol !== "https:" && !(u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname))) issues.push({ path: "web.public_url", message: "must use https (http only for localhost)" });
      if (u.pathname !== "/" || u.search || u.hash || u.username || u.password) issues.push({ path: "web.public_url", message: "must be an origin only, without a path, query or login" });
      publicUrl = u.origin;
    }
  }
  const a = w.auth;
  if (a) {
    if (!w.public_url) issues.push({ path: "web.public_url", message: "is required when web.auth is set" });
    if (a.allowed_domains.length === 0) issues.push({ path: "web.auth.allowed_domains", message: "needs at least one domain" });
    for (const key of ["authorized_users", "authorized_admins"] as const) a[key].forEach((e, i) => EMAIL.test(normalizeEmail(e)) || issues.push({ path: `web.auth.${key}[${i}]`, message: `must be an email address such as name@example.com; got "${e}"` }));
    if (!a.cookie.secure && /^__(Host|Secure)-/.test(a.cookie.name)) issues.push({ path: "web.auth.cookie", message: `secure: false cannot go with a cookie name starting __Host- or __Secure- ("${a.cookie.name}")` });
  }
  // The lists as matched: trimmed, lowercased, each email once.
  const emails = (l: string[]) => [...new Set(l.map(normalizeEmail))];
  if (w.review_database_url_env && !a) issues.push({ path: "web.review_database_url_env", message: "needs web.auth (a review is an admin's, signed in)" });
  if (w.mcp.enabled && !a) issues.push({ path: "web.mcp.enabled", message: "needs web.auth (an MCP grant is a signed-in person's)" });
  return { public_url: publicUrl, auth: a ? { ...a, authorized_users: emails(a.authorized_users), authorized_admins: emails(a.authorized_admins) } : null, review_database_url_env: w.review_database_url_env ?? null, mcp: w.mcp };
}

/**
 * The personal-charge reviewers, normalized (trimmed, lowercased, each once). Each must be an email; the digest needs
 * the bot token; with a dashboard login, each must be one of its admins (they see what the admin-only parts show).
 */
function reviewerIssues(o: Root["outputs"], web: WebConfig, issues: Issue[]): string[] {
  const reviewers = [...new Set(o.personal_review.reviewers.map(normalizeEmail))];
  reviewers.forEach((e, i) => EMAIL.test(e) || issues.push({ path: `outputs.personal_review.reviewers[${i}]`, message: `must be an email address such as name@example.com; got "${e}"` }));
  if (reviewers.length && !o.slack.bot_token_env) issues.push({ path: "outputs.slack.bot_token_env", message: "is required when outputs.personal_review.reviewers is set (the digest is a DM from the bot)" });
  const admins = new Set(web.auth?.authorized_admins ?? []);
  if (web.auth) reviewers.forEach((e, i) => admins.has(e) || issues.push({ path: `outputs.personal_review.reviewers[${i}]`, message: `"${e}" must also be in web.auth.authorized_admins` }));
  return reviewers;
}

/** Issues for a connector's credential sets (see ConnectorDescription.credentialSets): one set named in full, none in part. */
function credentialSetIssues(connector: Connector, auth: Record<string, string>, path: string): Issue[] {
  const sets = connector.describe.credentialSets;
  if (!sets) return [];
  const out: Issue[] = [];
  for (const set of sets) {
    const missing = set.filter((o) => !auth[o]);
    if (missing.length > 0 && missing.length < set.length) out.push({ path, message: `names ${set.filter((o) => auth[o]).join(", ")} but not ${missing.join(", ")}; they go together` });
  }
  if (!sets.some((set) => set.every((o) => auth[o]))) out.push({ path, message: `needs ${describeSets(sets)}` });
  return out;
}

const describeSets = (sets: string[][]) => sets.filter((s) => s.length).map((s) => s.join(" and ")).join(", or ");

/** Env issues for a connector's credential sets: one named set fully set, and no named set half set. */
function credentialSetEnvIssues(k: ConnectorConfig, env: Record<string, string | undefined>): Issue[] {
  const sets = k.connector.describe.credentialSets;
  if (!sets) return [];
  const isSet = (o: string) => Boolean(env[k.auth[o]]?.trim());
  const named = sets.filter((set) => set.every((o) => k.auth[o]));
  const path = `connectors.${k.id}.auth`;
  const out: Issue[] = [];
  for (const set of named) {
    const unset = set.filter((o) => !isSet(o));
    if (unset.length > 0 && unset.length < set.length) out.push({ path, message: `env vars ${unset.map((o) => k.auth[o]).join(", ")} are not set (${set.filter(isSet).map((o) => k.auth[o]).join(", ")} is)` });
  }
  if (!named.some((set) => set.every(isSet))) {
    out.push({ path, message: `env vars not set: set ${named.filter((s) => s.length).map((s) => s.map((o) => k.auth[o]).join(" and ")).join(", or ")}` });
  }
  return out;
}

/** Env var names an enabled connector or output needs, with where they are named. Live follows isLive (config or env). */
export function requiredEnv(c: SpendConfig, env: Record<string, string | undefined>): { name: string; path: string; required: boolean }[] {
  const out: { name: string; path: string; required: boolean }[] = [{ name: c.storage.database_url_env, path: "storage.database_url_env", required: true }];
  for (const k of c.connectors) {
    if (!k.enabled) continue;
    for (const cred of k.connector.describe.credentials) {
      const name = k.auth[cred.option];
      if (name) out.push({ name, path: `connectors.${k.id}.auth.${cred.option}`, required: cred.required });
    }
  }
  if (isLive(c, env)) {
    for (const [ch, v] of Object.entries(c.outputs.slack.channels)) out.push({ name: v.webhook_env, path: `outputs.slack.channels.${ch}.webhook_env`, required: true });
    if (usesNotion(c)) out.push({ name: c.outputs.notion.token_env, path: "outputs.notion.token_env", required: true });
    if (c.outputs.heartbeat.url_env) out.push({ name: c.outputs.heartbeat.url_env, path: "outputs.heartbeat.url_env", required: true });
    // Optional: without it the digest is posted as text.
    if (c.outputs.digest.chart && c.outputs.slack.bot_token_env) out.push({ name: c.outputs.slack.bot_token_env, path: "outputs.slack.bot_token_env", required: false });
    // Optional for the run: without it the reviewers' digest is not sent, and the run says so (flag_digest_failed).
    else if (c.outputs.personal_review.reviewers.length && c.outputs.slack.bot_token_env) out.push({ name: c.outputs.slack.bot_token_env, path: "outputs.slack.bot_token_env", required: false });
  }
  return out;
}

/** Issues for env vars that are named but not set. Values are never returned. */
export function checkEnv(c: SpendConfig, env: Record<string, string | undefined>): Issue[] {
  const missing = requiredEnv(c, env)
    .filter((r) => r.required && !env[r.name]?.trim())
    .map((r) => ({ path: r.path, message: `env var ${r.name} is not set` }));
  return [...missing, ...c.connectors.filter((k) => k.enabled).flatMap((k) => credentialSetEnvIssues(k, env))];
}

/** The web.auth keys that name env vars. */
const WEB_AUTH_ENV_KEYS = ["client_id_env", "client_secret_env", "session_secret_env"] as const;

/** "NAME (set)" or "NAME (not set)": an env var name with its status, never its value. */
const envStatus = (name: string, env: Record<string, string | undefined>) => `${name} (${env[name] ? "set" : "not set"})`;

/** Issues for the web command's login: its env vars set, and the session secret long enough. Values are never returned. */
export function checkWebEnv(c: SpendConfig, env: Record<string, string | undefined>): Issue[] {
  const a = c.web.auth;
  const out: Issue[] = [];
  if (c.web.mcp.enabled) {
    if (!a) out.push({ path: "web.mcp.enabled", message: "needs web.auth (an MCP grant is a signed-in person's)" });
    if (!env[MCP_DATABASE_URL_ENV]?.trim()) out.push({ path: "web.mcp.enabled", message: `env var ${MCP_DATABASE_URL_ENV} is not set` });
  }
  if (!a) return out;
  for (const key of WEB_AUTH_ENV_KEYS) {
    if (!env[a[key]]?.trim()) out.push({ path: `web.auth.${key}`, message: `env var ${a[key]} is not set` });
  }
  const secret = env[a.session_secret_env]?.trim();
  if (secret && secret.length < MIN_SESSION_SECRET_LENGTH) out.push({ path: "web.auth.session_secret_env", message: `env var ${a.session_secret_env} must be at least ${MIN_SESSION_SECRET_LENGTH} characters` });
  return out;
}

/** Shortest push ingest key the web command accepts. */
export const MIN_PUSH_KEY_LENGTH = 32;

/** The enabled push sources (Connector.receive): the web service takes their pushes. */
export const pushConnectors = (c: SpendConfig): ConnectorConfig[] => c.connectors.filter((k) => k.enabled && k.connector.receive);

/**
 * Why a push source cannot take pushes on this web service (its ingest key, at least 32 characters, or its database
 * login is not set), or null when it can. Never a refusal to start: the web serves everything else and answers the
 * source's path 503 (receive.ts pushDisabled). Values are never returned.
 */
export function pushEnvProblem(k: ConnectorConfig, env: Record<string, string | undefined>): string | null {
  const rx = k.connector.receive;
  if (!rx) return "not a push source";
  const unset = [rx.keyOption, rx.databaseOption].map((o) => k.auth[o] ?? o).filter((name) => !env[name]?.trim());
  if (unset.length) return `env vars not set: ${unset.join(", ")}`;
  const name = k.auth[rx.keyOption] ?? rx.keyOption;
  if ((env[name]?.trim() ?? "").length < MIN_PUSH_KEY_LENGTH) return `env var ${name} must be at least ${MIN_PUSH_KEY_LENGTH} characters`;
  return null;
}

/** A push source's ingest key and database login, read from the env vars its auth block names. Call pushEnvProblem first. */
export function pushSecrets(k: ConnectorConfig, env: Record<string, string | undefined>): { key: string; databaseUrl: string } {
  const rx = k.connector.receive;
  if (!rx) throw new Error(`connector ${k.id} does not receive pushes`);
  return { key: env[k.auth[rx.keyOption] ?? ""]?.trim() ?? "", databaseUrl: env[k.auth[rx.databaseOption] ?? ""]?.trim() ?? "" };
}

/** The web login's secret values, read from the env vars web.auth names. Call checkWebEnv first. */
export function webAuthSecrets(c: SpendConfig, env: Record<string, string | undefined>): { clientId: string; clientSecret: string; sessionSecret: string } {
  const a = c.web.auth;
  if (!a) throw new Error("web.auth is not configured");
  const v = (name: string) => env[name]?.trim() ?? "";
  return { clientId: v(a.client_id_env), clientSecret: v(a.client_secret_env), sessionSecret: v(a.session_secret_env) };
}

/** true when any Notion output is configured (the spend page, alerts database, service pages or the runway history). */
export function usesNotion(c: SpendConfig): boolean {
  const n = c.outputs.notion;
  return Boolean(n.spend_page_id || n.alerts_database_id || n.history_database_id || Object.keys(n.service_pages).length);
}

/** Credential values for one connector, by auth option key. Missing ones are left out. */
export function connectorSecrets(k: ConnectorConfig, env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [opt, name] of Object.entries(k.auth)) {
    const v = env[name]?.trim();
    if (v) out[opt] = v;
  }
  return out;
}

export function configPath(env: Record<string, string | undefined>): string {
  return env.HIGHWATER_CONFIG?.trim() || DEFAULT_CONFIG_PATH;
}

export async function loadConfig(path: string): Promise<SpendConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    throw new ConfigError([{ path: "(file)", message: `cannot read ${path}${typeof code === "string" ? ` (${code})` : ""}` }]);
  }
  return parseConfig(text);
}

/** DRY-RUN unless the config or env says live. */
export function isLive(c: SpendConfig, env: Record<string, string | undefined>): boolean {
  if (env.HIGHWATER_DRY_RUN === "true") return false;
  return c.alerts.live || env.HIGHWATER_LIVE === "true";
}

/** The resolved config with defaults filled in, for `config print`. Holds env var names only, never values. */
export function printable(c: SpendConfig, env: Record<string, string | undefined>): Record<string, unknown> {
  return {
    version: c.version,
    org: c.org,
    storage: { ...c.storage, set: Boolean(env[c.storage.database_url_env]) },
    collect: c.collect,
    connectors: Object.fromEntries(
      c.connectors.map((k) => [
        k.id,
        {
          type: k.type,
          enabled: k.enabled,
          every_hours: k.everyHours,
          settle_days: k.settleDays,
          closed_before: k.closedBefore,
          ...(k.options as object),
          auth: Object.fromEntries(Object.entries(k.auth).map(([o, name]) => [o, envStatus(name, env)])),
        },
      ]),
    ),
    services: Object.fromEntries(c.services.map(({ id, ...s }) => [id, s])),
    categories: Object.fromEntries(c.categories.map((x) => [x.id, { name: x.name, group: x.group, builtin: x.builtin }])),
    people: Object.fromEntries(Object.entries(c.people).map(([id, p]) => [id, { name: p.name, team: p.team, slack_id: p.slack_id ? "(set)" : null }])),
    contributors: c.contributors,
    budgets: c.budgets,
    checks: c.checks,
    alerts: { ...c.alerts, live: isLive(c, env) },
    outputs: c.outputs,
    web: {
      public_url: c.web.public_url,
      auth: c.web.auth && {
        ...c.web.auth,
        ...Object.fromEntries(WEB_AUTH_ENV_KEYS.map((k) => [k, envStatus(c.web.auth?.[k] ?? "", env)])),
      },
      review_database_url_env: c.web.review_database_url_env && envStatus(c.web.review_database_url_env, env),
      mcp: { ...c.web.mcp, database_url_env: envStatus(MCP_DATABASE_URL_ENV, env) },
    },
  };
}

export { ConfigError, type Issue, type Schema };
