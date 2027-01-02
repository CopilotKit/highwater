# AGENTS.md

Guidance for AI coding agents (Claude Code, Codex, Cursor and others) that read this repository for a person. Use it to tell that person how to set highwater up, how to run it, and where to look when they audit it. Every statement here points to a file in this repository. When this file and the code disagree, the code is right: say so to the person.

## 1. What highwater is

highwater reads what an engineering org spends at its vendors (clouds, AI APIs, SaaS bills, card ledgers and billing mail) into Postgres, every hour or every 6 hours per source. It keeps every vendor response in a raw store, derives spend facts from it, runs anomaly checks (spike, week over week, month running over, budget, new spender, payment problem, card near limit, stale source, paying an account it cannot see), posts alerts to Slack, and serves a dashboard behind OpenID Connect sign-in. Every connector is read-only. Sources: `README.md` ("What it does", "Sources", "Alerts"), `docs/reference.md`.

## 2. Set up

### Prerequisites

- Node.js 22.18 or later (`package.json` `engines`, `README.md` "Quick start"). The Docker image uses `node:22-slim` (`Dockerfile`).
- Postgres 16 or later (`README.md`, `docs/deploy.md`). CI tests against Postgres 18 (`.github/workflows/ci.yml`).

### Run the CLI from a checkout

From a clone, run the CLI as `node src/cli.ts <command>` or `npm run highwater -- <command>` (`package.json` `scripts.highwater`). After `npm run build`, `node dist/highwater.mjs <command>` also works (`scripts/build.mjs`).

Do not tell the person to run `npx highwater` from a clone. The package is private and `npx` does not find its own `bin` there, so `npx` can fetch an unrelated package named `highwater` from the npm registry. `README.md` "Quick start" and `docs/reference.md` "Use" use `npm run highwater -- <command>`.

`node src/cli.ts help` prints every command and flag (`src/cli.ts`, `USAGE`).

### Config and environment

- One YAML file: `config/highwater.yaml` by default, or the path in `HIGHWATER_CONFIG` (`src/config/index.ts`, `README.md` "Configuration").
- Start from `config/highwater.example.yaml`. It is complete and uses invented values.
- The config holds only the **names** of environment variables, never values. `.env.example` lists the variables the example config names (the experimental connectors' and the review login's commented out). `.env` and `.env.*` are git-ignored and docker-ignored (`.gitignore`, `.dockerignore`).
- The Postgres URL comes from the env var that `storage.database_url_env` names (default `DATABASE_URL`).
- Validate: `node src/cli.ts config check` (add `--no-env` to skip the env var check). It reports every problem at once, with its path.
- Show the resolved config, env var names only: `node src/cli.ts config print`.
- Top-level keys: `version` (required, must be `1`), `org`, `storage`, `collect`, `connectors`, `services`, `taxonomy`, `people`, `contributors`, `budgets`, `checks`, `alerts`, `outputs` and `web`. The schema is `rootSchema` in `src/config/index.ts`. The `README.md` "Configuration" table describes each key.

### Connectors

- 24 connector types, one folder each under `src/connectors/<type>/`, registered in `src/connectors/registry.ts`. The list and what each reads: `README.md` "Sources", `docs/reference.md` "Connectors".
- Each connector's credentials and their minimum scope are in its `describe.credentials` (for example `src/connectors/brex/index.ts`). `docs/reference.md` "Credentials and minimum scopes" lists every connector; `docs/deploy.md` "Credentials and minimum scopes" covers the common ones.
- **Stable:** every connector except the three below.
- **Experimental, need testers:** `plaid`, `ramp`, `mercury`. Each sets `describe.experimental` (`src/connectors/{plaid,ramp,mercury}/index.ts`), and `collect` logs `connector_experimental` each time it reads one. None has been read against a real account, sandbox or production. Read `docs/connectors.md` "Experimental: needs testers" before you recommend one, and tell the person it is untested.
- How to write a connector: `docs/connectors.md`.

### Backfill and history

- The first read of a connector (nothing of it stored yet) starts at `collect.backfill_from`: a `YYYY-MM-DD` date, or `max`, which reads back to that connector's history limit (`describe.history`). With `collect.backfill_days` and no `backfill_from`, it starts that many days ago. With neither set, the default is `max` (`src/config/index.ts`, `src/spend/run.ts`, `src/spend/windows.ts` `initialFrom`). Later runs stay incremental.
- A long read goes in chunks of 3 calendar months, oldest first (`chunkRanges`). Each chunk is stored as it is read. If the read fails, the chunks already stored are derived (`source_read_partial`), and the next run reads on from their high-water mark: it does not start again. Raw records and facts are upserts by key, so a re-run adds no rows.
- A connector may report gaps: parts of a read that failed while the rest was read (`FetchOutput.gaps`, today only `railway`: one project's period, or a day or a day's measurement of it, after the connector split the failed period to find the part that fails). The read stays good and its records are stored, but from the first gap's day on no day is marked read, so the next run reads those days again. Each gap is logged by the connector (`railway_usage_gap`) and by the run (`source_read_gaps`), kept on the run row (`collector_run.gaps`), and shown in the digest's Sources line and the dashboard's source health (`src/spend/run.ts`).
- `collect --backfill-from YYYY-MM-DD` later fills only the days from that date that no read has covered (`src/cli.ts`).
- `closed_before: YYYY-MM-DD` on an `aws-cost-explorer` block closes the days before that date, from that date on (the UTC day; `src/spend/windows.ts` `closedFloor`). Until then reads work as if it were not set. From then on no read of that source asks for an earlier day: regular reads, month re-reads, gap retries, a first read and `--backfill-from` all start at the date (`fetch_closed_clipped`). Stored days still count. A rebuild from the raw store (`rederive`, or the one after a new `deriveVersion`) still covers them, with the amounts already read and no vendor call. Only `--refetch-from` with an earlier day reads and replaces them (`refetch_before_closed`). Only a source that reads and stores day by day takes it (`describe.readsByDay`); any other refuses it when the config loads.
- Every connector declares `describe.history` (`src/connectors/types.ts`), with the vendor doc it rests on in a comment. `vendor`: the API serves no older days, so every read is clipped to it, an explicit date too, and logged as `fetch_history_clipped`: `aws-cost-explorer` 420 days, `datadog` 420, `azure-cost` 390, `openai` 364, `anthropic` 364, `neon` 365, `expo` 365, `plaid` 730. `cap`: no documented limit, so `max` reads `HISTORY_CAP_DAYS` (730 days, `src/connectors/history.ts`) and an explicit date may go further: `brex`, `mercury`, `ramp`, `cloudflare`, `depot`, `gcp-billing`, `github`, `langsmith`, `openrouter`, `posthog`, `railway`, `vercel`, `xai`. `billing-mail` is capped at 30 days (its mail query decides what is read) `elevenlabs` at 0 (its API serves only the current subscription) and `claude-code` at 0 (a push source).

### Deploy

A deployment has three parts: one image that runs two roles, and a database (`README.md` "Deploy", `docs/deploy.md`):

| Part | Command | How it runs |
|---|---|---|
| Collector | `collect` | Once an hour, exits. Applies migrations first |
| Web | `web` | Long-running; `/livez` and `/healthz` |
| Database | | Postgres 16 or later |

- Optional: the AI key runway monitor, `runway`, run once per schedule as its own job from the same image (like `collect`, it applies migrations first and exits). `docs/deploy.md` gives no fixed schedule for it.

- Docker: published image `ghcr.io/copilotkit/highwater` (tags `<version>`, `<major>.<minor>`, `latest`, `main`). Mount the config and set `HIGHWATER_CONFIG`, or build an image `FROM` it with the config inside (`docs/deploy.md` "Your config, outside the image"). Pin a release by digest in production. Build locally with `docker build -t highwater .`.
- Railway: one worked example, with config-as-code for both services (`docs/deploy.md` "Railway").
- Database logins: one per role. The collector owns the schema, the web service reads only, and the optional push-ingest and review logins are narrowed by grants and row-level security. The SQL is in `docs/deploy.md` "Database logins".
- Back up the database: the raw store is the history (`docs/deploy.md` "Backups").

### Slack alerts

- Add one incoming webhook per channel under `outputs.slack.channels.<name>.webhook_env` (`config/highwater.example.yaml`, `src/config/index.ts`).
- Route alerts with `alerts.default_route` and `alerts.routes` (match on level, category, service or check). Set mentions with `alerts.mentions` and Slack ids under `people`.
- The morning digest time is `outputs.digest.time` (default `08:00`).
- Alerts stay in dry run until `alerts.live: true` or `HIGHWATER_LIVE=true`. In dry run, messages go to the log as `message_not_sent`. `HIGHWATER_DRY_RUN=true` forces dry run. The first live run posts one summary of the alerts already open (`docs/deploy.md` "Going live").
- Optional: Notion output (`outputs.notion`, `NOTION_TOKEN`) and a heartbeat URL (`outputs.heartbeat.url_env`).

### Sign-in, users and admins

- `web` fails closed. Without `web.auth`, it listens on 127.0.0.1 only and serves only `/livez`, `/healthz` and the push endpoints of any enabled push source; every other path is 404 (`src/web.ts`, `README.md` "Access control"). The exception is local mode, `HIGHWATER_LOCAL=1`: the dashboard with no sign-in, for loopback peers only (section 4, "Local mode: the sign-in bypass").
- Push endpoints (today only `claude-code`: `POST /otlp/v1/metrics`) never use `web.auth`, with or without it. Each is authenticated by its own ingest key: the sender sends `Authorization: Bearer <key>`, compared in constant time, else 401 (`src/receive.ts`). The key comes from the env var that `connectors.<id>.auth.key_env` names (default `HIGHWATER_OTLP_KEY`, at least 32 characters). A push source whose key or database login env var is not set answers 503 (`push_disabled`). Requests are rate-limited (`requests_per_minute`, default 600) and the body size is capped.
- `web.auth`: Google OpenID Connect with PKCE. The ID token is verified (issuer, audience, signature against Google's JWKS) in `src/auth/oidc.ts`. The access rules are in `src/auth/policy.ts` (`denialFor`): `email_verified` must be true and the `hd` claim must be in `allowed_domains`. See `docs/reference.md` "Web login".
- `web.auth.authorized_users` decides who gets in. `web.auth.authorized_admins` decides who also sees the admin-only parts. An admin must also be an authorized user (`src/auth/policy.ts`).
- Behind Cloudflare: `HIGHWATER_CLOUDFLARE=1` answers 403 to every request but `/livez` and `/healthz` that lacks the right `X-Origin-Auth` (the secret in `HIGHWATER_CLOUDFLARE_SECRET`, compared in constant time); `log` serves it and logs `web_origin_refused` with `would_block`; unset, empty or `0` is off. On without a secret, or any other value, `web` refuses to start. `CF-Connecting-IP` is trusted only on a request that passed (`src/cloudflare.ts`, `src/web.ts`; tests `test/cloudflare.test.ts`, `test/cloudflare-origin.test.ts`; `README.md` "Access control"). The `/otlp/*` push path must not be bot-challenged (Cloudflare config, not code): Pro or higher, a custom rule that skips Super Bot Fight Mode for `/otlp/`; Free, Bot Fight Mode off, since no rule can skip it.
- Register `<web.public_url>/auth/callback` as the redirect URI. Set the client id, client secret and session secret (at least 32 characters) env vars that `web.auth` names.

## 3. Run

### One command: Docker Compose

`compose.yaml` runs Postgres, the migrations, the collector and the dashboard on one machine (`README.md` "Run with Docker Compose"). It does not run the AI key runway monitor: run it with `docker compose run --rm --no-deps web runway`, on a host cron schedule if the person wants one.

1. `cp .env.example .env`
2. `cp config/highwater.example.yaml config/highwater.yaml`
3. `docker compose up -d`, then open `http://localhost:8080`. The dashboard is in local mode (below): no sign-in. These three steps need no edits: `.env.example` names `./config/highwater.yaml`, and the example config's `web:` block is commented out (local mode refuses a `web.public_url` that is not localhost).
4. To read spend: enable the connectors in `config/highwater.yaml`, put their credentials in `.env`, and run `docker compose up -d` again.
5. For a shared or hosted install: `HIGHWATER_LOCAL=0` in `.env`, a `web.auth` block, and a Google OAuth client with redirect URI `<public_url>/auth/callback` (`README.md` "For a shared or hosted install", `docs/deploy.md`).

| Service | What it runs |
|---|---|
| `postgres` | `postgres:18`, volume `pgdata`, not published on the host |
| `migrate` | `migrate` once; `collector` and `web` wait until it exits 0 (`service_completed_successfully`) |
| `collector` | `collect` in a loop, every `HIGHWATER_COLLECT_INTERVAL` seconds (default 3600) |
| `web` | `web` on `127.0.0.1:${HIGHWATER_PORT:-8080}`; its container health check is `/livez` |

- Compose sets `DATABASE_URL` to its own Postgres (`POSTGRES_PASSWORD`, default `highwater`, URL-safe characters only); the `.env` value is ignored. `./config` is mounted read-only at `/app/config`, so the relative `HIGHWATER_CONFIG` resolves the same inside the container.
- Image: `ghcr.io/copilotkit/highwater:${HIGHWATER_VERSION:-0.12.5}`: pinned to the current release, and each release pull request moves it (`CONTRIBUTING.md` "Releasing"); local mode needs 0.9.2 or later. Build from the checkout instead: `docker compose -f compose.yaml -f compose.build.yaml up -d --build`.
- `web` runs in local mode: `HIGHWATER_LOCAL: ${HIGHWATER_LOCAL:-1}`, `HIGHWATER_LOCAL_PUBLISHED_ON_LOOPBACK: "1"` (true because `ports:` publishes on `127.0.0.1` only) and `NODE_ENV: development` (the image sets `production`, which local mode refuses). See "Local mode" in section 4.
- `/healthz` is 503 until each enabled source has a good read. One database login serves every role; for a shared deployment use `docs/deploy.md` "Database logins".
- Stop: `docker compose down`. Delete the database too: `docker compose down -v`.

### Commands

| Task | Command (`src/cli.ts`) |
|---|---|
| Apply migrations | `node src/cli.ts migrate` (`collect`, `rederive` and `runway` also apply them first) |
| One collector run | `node src/cli.ts collect [--only a,b] [--force] [--backfill-from YYYY-MM-DD] [--refetch-from YYYY-MM-DD]` |
| Re-apply rules to stored data | `node src/cli.ts rederive [--source id] [--from YYYY-MM-DD]` (no vendor calls) |
| Re-read stored days from the vendor | `collect --refetch-from YYYY-MM-DD --only <id>` (needs `--only`; some vendors bill each call) |
| Dashboard | `node src/cli.ts web` (port from `$PORT`, default 8080) |
| AI key runway monitor | `node src/cli.ts runway` |
| Replay checks | `node src/cli.ts backtest --scope service:<id> [--from] [--to]` |
| Record a decision on an alert | `node src/cli.ts alert <id> acknowledged\|re-baselined\|closed --by <name>` |

- **Schedule.** Run `collect` once an hour. Each run reads only the sources that are due: every hour for `github`, `depot`, `openai`, `anthropic`, `openrouter`, `xai`, `brex`, `ramp`, `mercury`, `billing-mail`; every 6 hours for `aws-cost-explorer`, `gcp-billing`, `azure-cost`, `datadog`, `vercel`, `neon`, `railway`, `cloudflare`, `expo`, `posthog`, `langsmith`, `elevenlabs`, `plaid` (`describe.everyHours` in each connector). `every_hours` on a connector block overrides it. The Railway example uses cron `5 * * * *` (`docs/deploy.md`).
- **Exit code.** `collect` exits with `collect_done` `exitCode` (`src/spend/run.ts`): 0 when the run is good, 1 when it is not (`good: false`: a due source failed and is stale, a post (Slack, Notion warning) failed, or no source has ever had a good read). One exception: when the only fault is stale sources that had a good read before (the vendor fails, or answers without new data: `src/freshness.ts` `noDataSince`), the run is not good and the heartbeat is not pinged, but it exits 0, because the stale-source alert reports it. It still exits 1 when a post failed or a notice had no channel (`alerts.unrouted`). A vendor read that fails before the source is stale (`checks.stale_source`: no good read for `lag_factor` times its interval) is logged as `source_failed` and the run stays good; a source that never had a good read is stale at once. A source that fails on highwater's side (an env var not set, a setting the connector refuses, storage, derive) makes the run bad at once. It also exits 1 on a config error or any other error, and 2 on an unknown command (`src/cli.ts`).
- **Health.** `/livez`: process up and database reachable. `/healthz`: 200 only when there is at least one enabled source that collects and each has a good read within its allowed lag and its data has not stopped (`noDataSince`; the source's `problem` says so). Push sources (`claude-code`) do not count, so a config with only push sources enabled gets 503. It is also 503 when the database cannot be read (`src/web.ts`, `src/freshness.ts` `sourceFreshness`). The web pre-deploy step `node dist/schema-check.mjs` waits until every migration in the image is applied.
- **Logs.** One JSON object per line. Search for `"event":"<name>"`. The event table is in `docs/deploy.md` "Logs". Sign-in events are in `docs/reference.md` "Web login".

## 4. Audit: where to look

### What each connector reads, and the access it needs

- Code: `src/connectors/<type>/index.ts` (`fetch` reads the vendor, `derive` is pure). Card ledgers share `src/connectors/spend-source/`.
- Credentials and minimum scope: `describe.credentials` in each connector, with `readOnly` per credential. A credential with `readOnly: false` (for example in `depot`, `datadog`, `vercel`, `neon`, `railway`, `langsmith`, `anthropic`, `claude-code`) is one where no read-only scope fits; read its `scope` text. The connector code still only reads. Tell the person to guard and rotate those keys.
- Vendor HTTP goes through `vendorClient` (`src/connectors/client.ts`): retries, page cap, and errors that carry only source, path and status. OAuth token requests (`oauthToken`, same file) use it too. One connector does not: `aws-cost-explorer` calls Cost Explorer through the AWS SDK (`client.send`). `plaid` wraps `ctx.fetchImpl` before it hands it to `vendorClient`.

### What is stored

- Schema: `migrations/001_init.sql` to `migrations/008_payment_event_attempted.sql`. Tables include `raw_fetch` and `raw_record` (vendor responses as read), `spend_fact` and `spend_fact_revision`, `held_charge`, `card`, `card_charge`, `payment_event`, `charge_review`, `alert`, `reported_usage` and `push_state`.
- Migration runner: `src/db.ts`. Raw store: `src/raw-store.ts`.

### What leaves the system

Every outbound HTTP destination, from the code. The process makes no other network calls besides Postgres.

- Vendor APIs, only for enabled connectors: `api.github.com`; AWS Cost Explorer through the AWS SDK (`ce.us-east-1.amazonaws.com` whatever `region` says; with no keys named, the SDK's default credential chain may also call the instance or container metadata endpoint, STS or SSO); `oauth2.googleapis.com` and `bigquery.googleapis.com` (GCP); `login.microsoftonline.com` and `management.azure.com` (Azure); `api.depot.dev`; `api.<site>` for Datadog (default `datadoghq.com`); `api.vercel.com`; `console.neon.tech`; `backboard.railway.com`; `api.cloudflare.com`; `api.expo.dev`; the PostHog host (default `eu.posthog.com`); the LangSmith host (default `api.smith.langchain.com`); `api.openai.com`; `api.anthropic.com`; `openrouter.ai`; `management-api.x.ai`; `api.elevenlabs.io`; `api.brex.com`; `sandbox.plaid.com` or `production.plaid.com`; `api.ramp.com` or `demo-api.ramp.com`; `api.mercury.com` or `api-sandbox.mercury.com`; `gmail.googleapis.com` and `oauth2.googleapis.com` (billing mail).
- Sign-in (`web` only, with `web.auth`; `src/auth/oidc.ts`): `accounts.google.com/.well-known/openid-configuration` (discovery, `requestJson`), the token endpoint that discovery names (`oauth2.googleapis.com`, `requestJson`), and the JWKS URI that discovery names (`www.googleapis.com`), fetched by jose's `createRemoteJWKSet` with the global `fetch`, outside `vendorClient`.
- Outputs, outside `vendorClient`: the Slack webhook URLs (`src/outputs/sinks.ts`, `fetchWithRetry`), `api.notion.com` (`src/notion-http.ts`, `fetchWithRetry`), and the heartbeat URL (`src/app.ts` `pingHeartbeat`, a plain `fetchImpl` call). The webhook and heartbeat URLs come from env vars, so they are not in the code.
- Inbound push: `POST /otlp/v1/metrics` for `claude-code`, with its own key and database login (`src/receive.ts`, `docs/deploy.md`).
- The finance reviewers' digest (`outputs.personal_review`, `src/personal-review.ts`): `slack.com/api` (`users.lookupByEmail`, `conversations.open`, `chat.postMessage`, through `src/outputs/slack-api.ts`) with the bot token, and each button click's `response_url` (only `https://hooks.slack.com/...`). Inbound: `POST /slack/actions`, verified with the Slack signing secret; decisions go through the review login. Names and cards go to the reviewers' DMs only.

### Secrets handling

- Secrets come from the environment only. The config names them (`src/config/index.ts`, `CONTRIBUTING.md` "Rules for every change").
- Logs never carry a secret, token, webhook URL or request body (`src/connectors/client.ts`, `src/outputs/sinks.ts`, `docs/deploy.md` "Logs").
- `npm run leak-check` (`scripts/leak-check.ts`) fails on shapes of real ids and secrets: Slack ids, 12-digit account numbers, Notion ids, Brex and Gmail ids, Plaid, Ramp and Mercury tokens, other token formats, real email domains. Known fakes go in `scripts/leak-allow.txt`. Pass `--deny <file>` to add an org's own literal deny-list from outside the repository.
- It scans every file under the repository root except `node_modules`, `dist`, `.git`, `package-lock.json` and images. That includes git-ignored files: a local `.env` and a real `config/highwater.yaml` are scanned, so on a real checkout it reports their secrets and ids as findings. Each finding prints only the file, line, shape name and the first 4 characters of the match (`sk-F…`), never the whole value. To audit the tracked files only, run it in a fresh clone or worktree.
- CI also runs a secret scan (`.github/workflows/sentinel.yml`).

### Local mode: the sign-in bypass

Audit this first: it is the one way into the dashboard without `web.auth`. Code: `src/auth/local.ts`, wired in `src/cli.ts` (`webLogin`) and enforced in `src/web.ts`. Tests: `test/local-mode.test.ts`.

- On only when `HIGHWATER_LOCAL` is exactly `1` (`localModeOn`). `true`, `yes`, `0` and unset leave the configured login as it is.
- It refuses to start (`localModeProblems`, a config error before anything listens) under `NODE_ENV=production`, when any hosting platform variable in `PRODUCTION_MARKERS` is set (Railway, Kubernetes, Fly, Render, Heroku, Cloud Run, ECS, Lambda, Vercel, Azure App Service and Container Apps, Nomad, Koyeb), when `web.public_url` is not localhost, and when `HIGHWATER_LOCAL_PUBLISHED_ON_LOOPBACK=1` is set outside a container.
- Bind: 127.0.0.1. `startWeb` refuses any other address (`localBindProblem`), except 0.0.0.0 in a container with `HIGHWATER_LOCAL_PUBLISHED_ON_LOOPBACK=1`, which states that the host publishes the port on its 127.0.0.1 only (`compose.yaml` does).
- Peer: every request, `/livez` and `/healthz` included, is answered 403 unless its socket peer address is loopback, or, in that container case, exactly the container's default gateway, read from `/proc/net/route` at start (`defaultGateway`; none found, and local mode refuses to start). Host-published traffic arrives from the gateway; other containers, LAN hosts and load balancers do not. It is also 403 unless `Host` is `localhost`, `127.0.0.1` or `[::1]` with an optional port (DNS rebinding), and whenever `X-Forwarded-For`, `Forwarded`, `X-Real-IP` or `Via` is present, so a reverse proxy or tunnel on the same machine cannot pass requests through (`localRequestRefusal`; `web_local_refused` with `reason` peer, host or proxy_header in the log). The peer is the socket address; no header can change it. Residual risk: publishing the port beyond `127.0.0.1` exposes the admin dashboard to the LAN on Docker Desktop and rootless Docker, where LAN traffic arrives from the same gateway, so only the `Host` check stands in the way. A forwarder that adds no proxy header (`ssh -R`, `socat`) to the port is deliberate exposure in the same way. Tell the person never to do either.
- The user: `local@localhost`, an admin through the same `isAdmin` check as a signed-in user (local mode's access lists name it in both). Without local mode no login lists it. Reviews ("Mark as company") are off in local mode.
- Visible: the startup log `web_local_mode` carries a warning, `web_listening` says `"auth":"local"`, and every page has a "Local mode: no sign-in" banner in place of "Sign out".
- Tell the person: never use it on a shared host or behind a proxy, and never change `web`'s `ports:` line in `compose.yaml` to anything but `127.0.0.1`.

### Admin-only data

- Admin-only parts: the Excluded row, the personal-looking charges (overview and `/personal`), the per-person Claude Code column, the By person card on a card-paid service's page (cardholder, card and line item, from `card_charge`; read for admins only, `src/dashboard/v2/card-people.ts`), and the card columns on `/alerts`. Each carries an `[admin]` tag (`src/dashboard/v2/html.ts` `adminTag`, `CHANGELOG.md` 0.9.0).
- A non-admin never gets the admin-only data. The parts are left out, except the card columns on `/alerts`, which show "shown to admins" in place of the card (`src/dashboard/v2/views.ts`).
- An admin-only route (`/personal`) answers a non-admin 404, the same as an unknown path. `adminOnly` and `mayOpen` are in `src/dashboard/serve.ts`, `/personal` is marked in `src/dashboard/v2/index.ts`, and `src/web.ts` enforces it. The review endpoint answers a non-admin 404 too (`src/dashboard/review.ts`). Tests: `test/admin-group.test.ts`.

### Personal-charge review and privacy

- `personal` rules in a card ledger's config mark a charge "personal-looking": it is excluded from spend and listed for admins only (`src/connectors/spend-source/classify.ts`).
- "Mark as company" stores a review in `charge_review` through its own login (`web.review_database_url_env`). Only admins can do it, and the config's `reviewed_charges` win (`src/dashboard/review.ts`, `docs/reference.md` "Marking a charge as company").
- Push logs never name a person (`docs/deploy.md` `push_request`).

### Tests that pin behavior

- Sign-in and access: `test/web-auth.test.ts`, `test/admin-group.test.ts`, `test/local-mode.test.ts`.
- Personal charges and review: `test/personal-charges.test.ts`, `test/charge-review.test.ts`.
- Connectors: `test/connectors.test.ts`, `test/spend-source.test.ts`, one file per vendor group (for example `test/plaid.test.ts`, `test/ramp.test.ts`, `test/mercury.test.ts`), `test/experimental-notice.test.ts`.
- Alerts and delivery: `test/alerts.test.ts`, `test/alert-lifecycle.test.ts`, `test/delivery.test.ts`.
- Raw store and backfill windows: `test/raw-store.test.ts`, `test/windows.test.ts`. End to end: `test/e2e.test.ts`.

### Audit checklist

Run these from the repository root. None of them needs a credential, and none prints a secret value.

1. `npm ci && npm run leak-check`: no real ids or secrets in the tree. On a checkout with a `.env` or a real config it reports those files too (masked); run it in a fresh clone to check the tracked files only.
2. `grep -rhoE 'https://[a-zA-Z0-9.-]+' src | sort -u`: every hard-coded URL host, including some that are not called (OAuth scope names, links shown on the dashboard, `example.com`). Compare with the list above. Hosts that come from config, env vars or OIDC discovery are not in it.
3. `grep -rnE 'vendorClient\(|fetchWithRetry\(|requestJson(Lines)?\(|fetchImpl\(|[^.a-zA-Z]fetch\(|\.send\(new |createRemoteJWKSet\(' src`: every outbound call site, the AWS SDK and jose included. `src/dashboard/v2/client.ts` is browser code that calls the dashboard itself, and `src/connectors/raw.ts` and `spend-source/index.ts` match the connector method named `fetch`, not HTTP.
4. `node --input-type=module -e 'import { connectorTypes, connectorFor } from "./src/connectors/registry.ts"; for (const t of connectorTypes()) for (const c of connectorFor(t).describe.credentials) console.log([t, "auth." + c.option, c.readOnly ? "read-only" : "NOT read-only", c.scope].join("\t"))'`: every connector's credentials, from `describe.credentials`, with `readOnly` and scope. The same list is in `docs/reference.md` "Credentials and minimum scopes".
5. Read `migrations/*.sql` in order: what is stored.
6. `HIGHWATER_CONFIG=<their config> node src/cli.ts config print`: what is enabled, live or dry run, and which env vars are named.
7. `npm run typecheck` and `npm test` (with `TEST_DATABASE_URL` for the Postgres suites).
8. Read `docs/deploy.md` "Database logins" and check the deployed roles match.

## 5. Safety notes for agents

- Never print, log, paste or commit a credential, token, webhook URL or `.env` file. Do not read secret values to check them: `config check` reports only whether each named env var is set.
- Recommend the narrowest read-only scope each vendor offers (`describe.credentials`, `docs/reference.md`, `docs/deploy.md`, `SECURITY.md`).
- `config/highwater.yaml` is not git-ignored. It holds no secrets, but it can hold real emails, Slack ids and account names. Do not commit it to a public fork; the leak check exists to catch this.
- Keep alerts in dry run until the person has looked at the logged messages.
- Do not suggest `collect --refetch-from` without `--only`: re-reading history costs vendor calls.
- Tell the person that `plaid`, `ramp` and `mercury` have not been run against real accounts.
- Report bugs as GitHub issues. For experimental connectors, use the titles in `docs/connectors.md` ("Plaid tester report", "Ramp tester report", "Mercury tester report"), and never include tokens, account ids or real transactions. Report vulnerabilities privately, as `SECURITY.md` says, never in a public issue.

## 6. Repository conventions for contributors

- Install: `npm ci`.
- Typecheck: `npm run typecheck`.
- Leak check: `npm run leak-check`.
- Tests: `npm test`. Set `TEST_DATABASE_URL` (the database name must end in `_test`) to run the Postgres suites; without it they are skipped.
- Build and smoke: `npm run build`, `npm run smoke`.
- All of them: `npm run verify` (`package.json`, `CONTRIBUTING.md`).
- Fixtures use invented names, ids, amounts and `example.com` emails. Config holds env var names only. Connectors never write to a vendor. A bug fix comes with a test that fails without it. Logs are one JSON object per line, in the style of the file you edit (`CONTRIBUTING.md`).
- Changelog: follow `CONTRIBUTING.md` "Releasing". A release pull request changes `version` in `package.json` and adds a `## <version> (<date>)` section at the top of `CHANGELOG.md` that says what changed. The release workflow uses that section as the release notes and fails without it (`scripts/release-notes.ts` looks up `## <version>`). Changes merged between releases wait under `## Unreleased` at the top, which the script ignores; the release pull request moves them into its version section.
