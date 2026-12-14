import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { experimentalNotices, heartbeatUrl, pingHeartbeat, runRunway, runStart } from "./app.ts";
import { createWebAuth } from "./auth/index.ts";
import { checkEnv, checkWebEnv, ConfigError, configPath, isLive, loadConfig, printable, pushConnectors, pushEnvProblem, pushSecrets, webAuthSecrets, type SpendConfig } from "./config/index.ts";
import { connect, migrate, migrationsDir, type Db } from "./db.ts";
import { errorDetail } from "./errors.ts";
import { defaultFetch } from "./http.ts";
import { PRODUCT } from "./name.ts";
import { NotionHttp } from "./notion-http.ts";
import { makeOutputs } from "./outputs/sinks.ts";
import { recordAction } from "./spend/alert-store.ts";
import type { AlertState } from "./spend/alerts.ts";
import { backtestReport } from "./spend/backtest.ts";
import { factTotals, rederive } from "./spend/derive.ts";
import { collectOnce } from "./spend/run.ts";
import { pgKv } from "./state.ts";
import { localParts } from "./time.ts";
import { pushDisabled, pushEndpoint } from "./receive.ts";
import { startWeb } from "./web.ts";

export const jsonLog = (m: Record<string, unknown>) => console.log(JSON.stringify(m));

const USAGE = `${PRODUCT} <command>

  config check [--no-env]   validate the config (and that every named env var is set)
  config print              show the resolved config with defaults; env var names only, never values
  migrate                   apply database migrations
  collect [--only a,b] [--force] [--backfill-from YYYY-MM-DD] [--refetch-from YYYY-MM-DD]
                            one collector run: read due sources (only days that can still change), store what
                            they return in the raw store, derive facts, run checks, alert, digest, Notion.
                            --backfill-from also reads the days from then that the raw store lacks (never twice);
                            --refetch-from re-reads stored days again, and needs --only (one source, on purpose)
  rederive [--source id] [--from YYYY-MM-DD]
                            rebuild facts and classifications from the raw store with the current rules; no vendor calls
  runway                    one run of the AI key runway monitor (keys, balances, budgets)
  backtest --scope <key> [--from YYYY-MM-DD] [--to YYYY-MM-DD]
                            replay the checks on stored data and print every flagged day
  alert <id> <acknowledged|re-baselined|closed> [--by name]
                            record a person's decision on an alert
  web                       GET /livez (database reachable) and /healthz (data is fresh) on $PORT; every other
                            route needs a login (web.auth). Without web.auth: 127.0.0.1 only, health routes only.
                            Push sources (e.g. claude-code: POST /otlp/v1/metrics) take their ingest key instead

Environment: HIGHWATER_CONFIG (default ./config/highwater.yaml), the database URL variable the config
names (default DATABASE_URL), HIGHWATER_LIVE=true / HIGHWATER_DRY_RUN=true, and the secrets the config names.`;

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
    const web = config.web.auth ? `web login: ${config.web.auth.provider} for ${config.web.auth.allowed_domains.join(", ")} at ${config.web.public_url}` : "web login: none (web serves health checks on 127.0.0.1 only)";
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
    const only = flag(args, "--only");
    // Only for the connectors this collect reads: `--only` leaves the others out.
    for (const n of experimentalNotices(config, only ? only.split(",") : undefined)) jsonLog(n);
    return withDb(config, env, async (db) => {
      await migrateLogged(db, env);
      const notionToken = env[config.outputs.notion.token_env]?.trim();
      const refetchFrom = flag(args, "--refetch-from") ?? undefined;
      // Re-reading closed history costs vendor calls (Cost Explorer bills each one): only for sources named on purpose.
      if (refetchFrom && !only) throw new Error("collect --refetch-from needs --only <connector ids>: closed history is re-read only for named sources");
      const summary = await collectOnce({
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
      });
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
  if (cmd === "web") {
    const url = env[config.storage.database_url_env]?.trim();
    if (!url) throw new Error(`env var ${config.storage.database_url_env} is not set`);
    // Fail closed: a configured login with a missing secret stops here, before anything listens.
    const issues = checkWebEnv(config, env);
    if (issues.length) throw new ConfigError(issues);
    const auth = config.web.auth ? createWebAuth({ web: config.web, secrets: webAuthSecrets(config, env), log: jsonLog }) : null;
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
    const reviewDb = reviewUrl && auth ? connect(reviewUrl, jsonLog) : null;
    startWeb({ config, db: connect(url, jsonLog), port: Number(env.PORT ?? 8080), log: jsonLog, auth, pushes, reviewDb });
    return new Promise<number>(() => undefined);
  }
  console.error(USAGE);
  return 2;
}

// Run when executed directly (node src/cli.ts, or the dist/highwater.mjs bundle).
const entry = process.argv[1] ? resolve(process.argv[1]) : "";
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
