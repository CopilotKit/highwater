/**
 * Pre-deploy gate for services that read the database but must not migrate it (the read-only `web` service).
 * Waits until every migration shipped beside this script (dist/migrations) is applied, then exits 0. Exits 1
 * when they are still pending at the deadline, so the deploy fails instead of starting on an old schema.
 * The collector applies migrations in its own pre-deploy step; this only reads `schema_migrations`.
 *
 *   node dist/schema-check.mjs [--wait-seconds N]     (default 300; 0 checks once)
 *
 * Bundled to dist/schema-check.mjs by scripts/build.mjs. Uses the same config and env as the CLI.
 */
import { ConfigError, configPath, loadConfig } from "../src/config/index.ts";
import { connect, migrationsDir, pendingMigrations } from "../src/db.ts";
import { errorDetail, errorFields } from "../src/errors.ts";

const jsonLog = (m: Record<string, unknown>) => console.log(JSON.stringify(m));
const POLL_MS = 10_000;

function waitSeconds(args: string[]): number {
  const i = args.indexOf("--wait-seconds");
  if (i < 0) return 300;
  const n = Number(args[i + 1]);
  if (!Number.isInteger(n) || n < 0) throw new Error("--wait-seconds needs a whole number >= 0");
  return n;
}

async function main(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const started = Date.now();
  const deadline = started + waitSeconds(args) * 1000;
  const config = await loadConfig(configPath(env));
  const url = env[config.storage.database_url_env]?.trim();
  if (!url) throw new ConfigError([{ path: "storage.database_url_env", message: `env var ${config.storage.database_url_env} is not set` }]);
  const dir = migrationsDir(env, import.meta.url);
  const db = connect(url, jsonLog);
  try {
    for (let attempt = 1; ; attempt++) {
      // Same file rule and table as migrate() in src/db.ts; a fresh database has every migration pending.
      const { shipped, pending } = await pendingMigrations(db, dir);
      if (!pending.length) {
        jsonLog({ event: "schema_checked", current: true, migrations: shipped.length, attempt, ms: Date.now() - started });
        return 0;
      }
      if (Date.now() + POLL_MS > deadline) {
        jsonLog({ event: "schema_checked", current: false, pending, attempt, ms: Date.now() - started });
        return 1;
      }
      jsonLog({ event: "schema_pending", pending, attempt });
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } finally {
    await db.end();
  }
}

main(process.argv.slice(2), process.env).then(
  (code) => process.exit(code),
  (e) => {
    if (e instanceof ConfigError) console.error(e.message);
    else jsonLog({ event: "failed", ...errorFields(e), ...errorDetail(e) });
    process.exit(1);
  },
);
