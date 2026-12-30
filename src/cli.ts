import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { aiKeysDigestLines, heartbeatUrl, pingHeartbeat, runRunway, runStart } from "./app.ts";
import { localModeOn, webLogin } from "./auth/local.ts";
import { checkEnv, ConfigError, configPath, isLive, loadConfig, MCP_DATABASE_URL_ENV, printable, pushConnectors, pushEnvProblem, pushSecrets, webAuthSecrets, type SpendConfig } from "./config/index.ts";
import { connect, migrate, migrationsDir, type Db } from "./db.ts";
import { errorDetail } from "./errors.ts";
import { defaultFetch } from "./http.ts";
import { PRODUCT } from "./name.ts";
import { NotionHttp } from "./notion-http.ts";
import { scrubAlertRows } from "./outputs/notion.ts";
import { makeOutputs } from "./outputs/sinks.ts";
import { loadAlerts, recordAction } from "./spend/alert-store.ts";
import type { AlertState } from "./spend/alerts.ts";
import { alertLink, alertSummary, CARD_CHECKS } from "./spend/messages.ts";
import { localDays } from "./local-day.ts";
import { backtestReport } from "./spend/backtest.ts";
import { factTotals, rederive } from "./spend/derive.ts";
import { collectOnce } from "./spend/run.ts";
import { pgKv } from "./state.ts";
import { localParts } from "./time.ts";
import { pushDisabled, pushEndpoint } from "./receive.ts";
import { startWeb } from "./web.ts";
import { slackActionsEndpoint } from "./personal-review.ts";
import { CLOUDFLARE_ENV, cloudflareLock } from "./cloudflare.ts";
import { mcpHousekeeping } from "./mcp/collector.ts";
import { mcpReadPool } from "./mcp/read.ts";
import { toolsFor } from "./mcp/tools/index.ts";
import type { McpWiring } from "./mcp/types.ts";

export const jsonLog = (m: Record<string, unknown>) => console.log(JSON.stringify(m));

const USAGE = `${PRODUCT} <command>

  config check [--no-env]   validate the config (and that every named env var is set)
  config print              show the resolved config with defaults; env var names only, never values
  migrate                   apply database migrations
  collect [--only a,b] [--force] [--backfill-from YYYY-MM-DD] [--refetch-from YYYY-MM-DD]
                            one collector run: read due sources (only days that can still change), store what
                            they return in the raw store, derive facts, run checks, alert, digest, Notion.
                            --backfill-from also reads the days from then that the raw store lacks (never twice);
                            --refetch-from re-reads stored days again, and needs --only (one source, on purpose).
                            Then MCP housekeeping: queued action requests, cleanup of old MCP rows, mcp_daily
  rederive [--source id] [--from YYYY-MM-DD]
                            rebuild facts and classifications from the raw store with the current rules; no vendor calls
  runway                    one run of the AI key runway monitor (keys, balances, budgets)
  backtest --scope <key> [--from YYYY-MM-DD] [--to YYYY-MM-DD]
                            replay the checks on stored data and print every flagged day
  alert <id> <acknowledged|re-baselined|closed> [--by name]
                            record a person's decision on an alert
  notion scrub-alerts [--apply]
                            one time: rewrite the Notion Alerts rows of card alerts (payment, card limit, paying an
                            account we can't see) card-free, for rows written before redaction. Without --apply it
                            only finds and counts the rows (reads Notion, writes nothing)
  web                       GET /livez (database reachable) and /healthz (data is fresh) on $PORT; every other
                            route needs a login (web.auth). Without web.auth: 127.0.0.1 only, health routes only.
                            Push sources (e.g. claude-code: POST /otlp/v1/metrics) take their ingest key instead.
                            web.mcp.enabled: also /mcp and its OAuth server, through the login in MCP_DATABASE_URL

Environment: HIGHWATER_CONFIG (default ./config/highwater.yaml), the database URL variable the config
names (default DATABASE_URL), MCP_DATABASE_URL (web, when web.mcp.enabled), HIGHWATER_LIVE=true /
HIGHWATER_DRY_RUN=true, and the secrets the config names.`;

function flag(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] ?? null : null;
}

async function withDb<T>(config: SpendConfig, env: NodeJS.ProcessEnv, fn: (db: Db) => Promise<T>): Promise<T> {
  const url = env[config.storage.database_url_env]?.trim();
  if (!url) throw new ConfigError([{ path: "storage.database_url_env", message: `env var ${config.storage.database_url_env} is not set` }]);
  const db = connect(url, jsonLog);
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

/** Apply migrations; db.ts logs `migrated {applied, ms}`. */
async function migrateLogged(db: Db, env: NodeJS.ProcessEnv): Promise<void> {
  await migrate(db, migrationsDir(env, import.meta.url), jsonLog);
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Promise<number> {
  const [cmd, sub, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help") {
    console.log(USAGE);
    return cmd ? 0 : 2;
  }
  const args = [sub, ...rest].filter((x): x is string => x != null);
  const config = await loadConfig(configPath(env));

  if (cmd === "config" && sub === "check") {
    const issues = args.includes("--no-env") ? [] : checkEnv(config, env);
    if (issues.length) throw new ConfigError(issues);
    const live = isLive(config, env);
    const web = localModeOn(env) ? "web login: LOCAL MODE (HIGHWATER_LOCAL=1: no sign-in, this machine only)" : config.web.auth ? `web login: ${config.web.auth.provider} for ${config.web.auth.allowed_domains.join(", ")} at ${config.web.public_url}` : "web login: none (web serves health checks on 127.0.0.1 only)";
    console.log(`config ok: ${config.connectors.length} connectors (${config.connectors.filter((c) => c.enabled).map((c) => c.id).join(", ") || "none enabled"}), ${config.services.length} services; ${web}; ${live ? "LIVE" : "DRY-RUN (nothing is posted to Slack or Notion; collect still stores what it reads)"}`);
    return 0;
  }
  if (cmd === "config" && sub === "print") {
    console.log(stringify(printable(config, env)));
    return 0;
  }
  if (cmd === "migrate") {
    await withDb(config, env, (db) => migrateLogged(db, env));
    return 0;
  }
  if (cmd === "collect") {
    const live = isLive(config, env);
    const issues = checkEnv(config, env).filter((i) => !/connectors\./.test(i.path)); // a connector without its env var fails alone, as a stale source
    if (issues.length) throw new ConfigError(issues);
    jsonLog(runStart("collect", config, env, live));
    return withDb(config, env, async (db) => {
      await migrateLogged(db, env);
      const notionToken = env[config.outputs.notion.token_env]?.trim();
      const only = flag(args, "--only");
      const refetchFrom = flag(args, "--refetch-from") ?? undefined;
      // Re-reading closed history costs vendor calls (Cost Explorer bills each one): only for sources named on purpose.
      if (refetchFrom && !only) throw new Error("collect --refetch-from needs --only <connector ids>: closed history is re-read only for named sources");
      const collectOptions = {
        config,
        db,
        env,
        now,
        fetchImpl: defaultFetch,
        log: jsonLog,
        outputs: makeOutputs(config, live, env, defaultFetch, jsonLog),
        notion: live && notionToken ? new NotionHttp(notionToken, defaultFetch, undefined, jsonLog) : null,
        only: only ? only.split(",") : undefined,
        force: args.includes("--force"),
        backfillFrom: flag(args, "--backfill-from") ?? undefined,
        refetchFrom,
        refetch: refetchFrom && only ? only.split(",") : undefined,
        // The AI keys line of the daily digest: the runway monitors, read once when the digest is due.
        digestLines: () => aiKeysDigestLines({ config, env, kv: pgKv(db), now, fetchImpl: defaultFetch, log: jsonLog }),
      };
      const summary = await collectOnce(collectOptions);
      // MCP housekeeping (action requests, cleanup, mcp_daily) after the hourly collect, in the same process so an
      // extra collect never overlaps it. Its failure is logged and never changes the exit code: collect_done reports
      // the hourly collect only.
      // The extra collect for queued requests takes none of this run's --backfill-from / --refetch-from: re-reading
      // closed history is paid, and only for the run a person started on purpose.
      const { backfillFrom: _backfillFrom, refetchFrom: _refetchFrom, refetch: _refetch, ...requestOptions } = collectOptions;
      try {
        // A person asked for this read: any failed source makes it a failed one, also a passing failure.
        const collect = async (only: string[] | undefined) => {
          const s = await collectOnce({ ...requestOptions, only, force: true });
          return { ...s, good: s.good && !s.sources.some((x) => x.state === "failed") };
        };
        await mcpHousekeeping({ config, db, env, now, log: jsonLog, collect });
      } catch (e) {
        jsonLog({ event: "mcp_housekeeping_failed", error: e instanceof Error ? e.message : "unknown error", ...errorDetail(e) });
      }
      const heartbeat = await pingHeartbeat({ url: heartbeatUrl(config, env), good: summary.good, live, fetchImpl: defaultFetch, log: jsonLog });
      jsonLog({ event: "collect_done", live, heartbeat, ...summary });
      return summary.good ? 0 : 1;
    });
  }
  if (cmd === "rederive") {
    return withDb(config, env, async (db) => {
      await migrateLogged(db, env);
      const t0 = Date.now();
      const before = await factTotals(db);
      jsonLog({ event: "rederive_totals", when: "before", totals: before });
      const results = await rederive({ config, db, now, log: jsonLog, source: flag(args, "--source") ?? undefined, from: flag(args, "--from") ?? undefined });
      const after = await factTotals(db);
      const changed = Object.keys({ ...before, ...after }).filter((c) => JSON.stringify(before[c]) !== JSON.stringify(after[c]));
      jsonLog({ event: "rederive_totals", when: "after", totals: after, changed });
      jsonLog({ event: "rederive_done", results, ms: Date.now() - t0 });
      return 0;
    });
  }
  if (cmd === "runway") {
    const live = isLive(config, env);
    return withDb(config, env, async (db) => {
      await migrateLogged(db, env);
      const summary = await runRunway({ config, env, kv: pgKv(db), live, now, log: jsonLog });
      jsonLog({ event: "runway_done", ...summary });
      return summary.good ? 0 : 1;
    });
  }
  if (cmd === "backtest") {
    const scope = flag(args, "--scope");
    if (!scope) throw new Error("backtest needs --scope (e.g. service:<id>)");
    return withDb(config, env, async (db) => {
      console.log(await backtestReport(db, config, { scope, from: flag(args, "--from"), to: flag(args, "--to") ?? localParts(now, config.org.time_zone).date }));
      return 0;
    });
  }
  if (cmd === "alert") {
    const id = Number(sub);
    const state = rest[0] as AlertState;
    if (!Number.isInteger(id) || !["acknowledged", "re-baselined", "closed"].includes(state)) throw new Error("usage: alert <id> <acknowledged|re-baselined|closed>");
    return withDb(config, env, async (db) => {
      const by = flag(rest, "--by") ?? "cli";
      const ok = await recordAction(db, id, state, localParts(now, config.org.time_zone).date, by);
      jsonLog({ event: "alert_action", id, state, by, ok });
      // false: no such alert, or the action does not apply (a closed alert is never reopened; the collector's close stands).
      console.log(ok ? `alert ${id}: ${state}` : `alert ${id}: not changed (no such alert, or it is closed and ${state} does not apply)`);
      return ok ? 0 : 1;
    });
  }
  if (cmd === "notion" && sub === "scrub-alerts") {
    const apply = args.includes("--apply");
    const databaseId = config.outputs.notion.alerts_database_id;
    const token = env[config.outputs.notion.token_env]?.trim();
    if (!databaseId) throw new Error("notion scrub-alerts needs outputs.notion.alerts_database_id");
    if (!token) throw new Error(`notion scrub-alerts needs the Notion token in ${config.outputs.notion.token_env}`);
    return withDb(config, env, async (db) => {
      const rows = (await loadAlerts(db)).filter((a) => CARD_CHECKS.has(a.check)).map((a) => ({ alert: a, summary: alertSummary(a), link: alertLink(config, a) }));
      const shown = localDays(config.org.time_zone, localParts(now, config.org.time_zone).date);
      const res = await scrubAlertRows(new NotionHttp(token, defaultFetch, undefined, jsonLog), databaseId, rows, apply, shown, jsonLog);
      jsonLog({ event: "notion_scrub_done", apply, ...res });
      console.log(apply ? `notion scrub: rewrote ${res.rewritten} rows for ${res.rows} card alerts` : `notion scrub (dry run): found ${res.pages} rows for ${res.rows} card alerts; run with --apply to rewrite them`);
      return 0;
    });
  }
  if (cmd === "web") {
    const url = env[config.storage.database_url_env]?.trim();
    if (!url) throw new Error(`env var ${config.storage.database_url_env} is not set`);
    // Fail closed: a configured login with a missing secret, or local mode (HIGHWATER_LOCAL=1) where it is refused,
    // stops here, before anything listens.
    const { auth, local } = webLogin(config, env, jsonLog);
    // The origin lock (HIGHWATER_CLOUDFLARE): on without its secret, or an unknown value, stops here too. Local mode
    // serves this machine only and never runs behind Cloudflare, so it does not read the flag.
    const cloudflare = local ? null : cloudflareLock(env);
    if (local && env[CLOUDFLARE_ENV]?.trim()) jsonLog({ event: "cloudflare_ignored", reason: "local mode serves this machine only" });
    // Push sources (Connector.receive) write through their own ingest login; the dashboard keeps the read-only one.
    // One without its env vars never stops the web: it is logged once (push_disabled) and its path answers 503.
    const pushes = pushConnectors(config).map((k) => {
      const problem = pushEnvProblem(k, env);
      if (problem) return pushDisabled({ connector: k, reason: problem, log: jsonLog });
      const s = pushSecrets(k, env);
      return pushEndpoint({ connector: k, key: s.key, db: connect(s.databaseUrl, jsonLog), timeZone: config.org.time_zone, log: jsonLog });
    });
    // Reviews ("Mark as company") write through their own login; without it (or without a login gate) there are none.
    const reviewEnv = config.web.review_database_url_env;
    const reviewUrl = reviewEnv ? env[reviewEnv]?.trim() : undefined;
    if (reviewEnv && !reviewUrl) jsonLog({ event: "reviews_disabled", reason: `env var ${reviewEnv} is not set` });
    else if (reviewUrl && !auth) jsonLog({ event: "reviews_disabled", reason: "no web.auth: reviews need a signed-in admin" });
    else if (reviewUrl && local) jsonLog({ event: "reviews_disabled", reason: "local mode: reviews record who decided, and the local user is nobody in particular" });
    const reviewDb = reviewUrl && auth && !local ? connect(reviewUrl, jsonLog) : null;
    const db = connect(url, jsonLog);
    // The finance reviewers' digest buttons (POST /slack/actions): with reviewers configured, outside local mode. The
    // decision is stored through the review login; without it a click is answered and nothing is stored.
    const slackActions = config.outputs.personal_review.reviewers.length && !local ? slackActionsEndpoint({ config, db, reviewDb, env, fetchImpl: defaultFetch, log: jsonLog }) : null;
    // The MCP (/mcp and its OAuth server) writes through its own login (highwater_mcp) and reads through a read-only
    // pool with a statement timeout. Enabled, webLogin has already failed closed without MCP_DATABASE_URL or web.auth.
    // Without a login gate, or in local mode, there is none: startWeb logs mcp_disabled with the reason.
    const mcpUrl = env[MCP_DATABASE_URL_ENV]?.trim();
    const mcp: McpWiring | null =
      config.web.mcp.enabled && auth && !local && mcpUrl
        ? { db: connect(mcpUrl, jsonLog), readDb: mcpReadPool(url, jsonLog), tools: toolsFor(config), sessionSecret: webAuthSecrets(config, env).sessionSecret }
        : null;
    startWeb({ config, db, port: Number(env.PORT ?? 8080), log: jsonLog, auth, pushes, reviewDb, local, cloudflare, slackActions, mcp });
    return new Promise<number>(() => undefined);
  }
  console.error(USAGE);
  return 2;
}

// Run when executed directly (node src/cli.ts, or the dist/highwater.mjs bundle, also through the npm bin symlink).
function entryPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}
const entry = process.argv[1] ? entryPath(process.argv[1]) : "";
if (entry === fileURLToPath(import.meta.url) || /highwater\.mjs$/.test(entry)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      if (e instanceof ConfigError) console.error(e.message);
      // Local log only: the stack helps find a bug. Config errors print as plain text above.
      else jsonLog({ event: "failed", error: e instanceof Error ? e.message : "unknown error", ...(e instanceof Error ? { name: e.name } : {}), ...errorDetail(e) });
      process.exit(1);
    },
  );
}
