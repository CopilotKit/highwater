<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/brand/lockup-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="site/brand/lockup-light.svg">
    <img alt="highwater" src="site/brand/lockup-light.svg" width="308">
  </picture>
</h1>

**Catch a runaway bill the day it starts.**

highwater reads what your team spends at every engineering vendor (each hour, or every 6 hours for slower sources), rolls it up to the services you pay for (down to the API key, account, repo and SKU), and tells you in Slack when something starts to climb. Not when the invoice lands.

Website: [highwater.copilotkit.dev](https://highwater.copilotkit.dev)

Using an AI agent? Point it at [AGENTS.md](AGENTS.md).

![highwater](docs/images/hero.png)

## What it does

- **Hourly collection.** `collect` runs each hour and reads each source when it is due: every hour for GitHub, Depot, OpenAI, Anthropic, OpenRouter, xAI, the card ledgers (Brex, Ramp, Mercury) and billing mail; every 6 hours for AWS, GCP, Azure, Datadog, Vercel, Neon, Railway, Cloudflare, Expo, PostHog, LangSmith, ElevenLabs and Plaid (`every_hours` on a connector changes it). Each source is read into Postgres at the lowest level the vendor reports, with list price, discount and net kept apart.
- **A raw store.** Every vendor response is stored as it was read. All rules (service mapping, card rules, exclusions, pricing) run over the stored responses, so a rule change is `npm run highwater -- rederive`, not a re-read from the vendor.
- **Accrued and cash.** Accrued is what was used, on the day it was used. Cash is what was paid, on the day the charge or invoice posted. The dashboard shows both on one scale; they differ mostly by billing lag and prepaid credits.
- **Checks and alerts.** Spike, week over week, month running over, budget, new spender, payment problem, card near limit, stale source, and paying an account you cannot see (below). Slack posts when an alert opens and when its level rises; a new or raised CRITICAL alert mentions people. A morning digest, one message: open alerts, source health, what opened on the slower checks (week over week, new spender) and what closed since the last digest, and the AI keys at WARN or above; with `outputs.digest.chart` on, that text is the comment of the daily spend chart. An optional Notion tracker and a heartbeat URL.
- **Dashboard.** `npm run highwater -- web` serves a services-first dashboard behind OpenID Connect sign-in, with an allow-list of users and a separate admin list.
- **Month-end for finance.** The Month-end page (`/month-end`) lists each service's unbilled accrual for a closed month: usage in the month, minus the card charges and invoices that pay it so far (including those charged after month-end), biggest first, with each row's basis (provider-reported, estimate, or card charges). A service page's "Reconcile with another figure" walks from highwater's number to a figure from the books, line by line, to the cent or to an unexplained remainder. The overview, service and month-end tables download as .xlsx (or CSV), exactly as shown. Every signed-in user can use them. An export never carries a person or a card for a non-admin: the server cuts it (`src/dashboard/export.ts`).
- **Card ledgers.** Card charges become line items of the services they pay for, are excluded with a reason (rent, travel, meals), or are held for review. Charges that look personal are listed for admins only.

![dashboard](docs/images/dashboard.png)

![alerts](docs/images/alerts.png)

## Sources

| Type | Reads |
|---|---|
| `aws-cost-explorer` | AWS Cost Explorer, by account and SKU |
| `gcp-billing` | Google Cloud billing export in BigQuery, by project, service and SKU |
| `azure-cost` | Azure Cost Management, by resource group, service and meter |
| `github` | GitHub billing usage (Actions minutes, storage and more), by repo and runner type |
| `depot` | Depot builds, cache and plan, priced at your plan's rates |
| `datadog` | Datadog estimated and historical cost, by product |
| `vercel` | Vercel billing charges, by project and product |
| `neon` | Neon consumption, by project and metric, priced at your plan's list price |
| `railway` | Railway usage by project, service and environment, plus invoices |
| `cloudflare` | Cloudflare billable usage, subscriptions and billing history, by zone and service |
| `expo` | Expo (EAS) builds and plan, by project |
| `posthog` | PostHog billed spend, by project and product |
| `langsmith` | LangSmith spend from its billed dollar meters, split by workspace and project by trace and deployment counts |
| `openai` | OpenAI costs, by project, API key and model |
| `anthropic` | Anthropic Admin API cost, by API key and model |
| `openrouter` | OpenRouter credit spend, by API key and model |
| `xai` | xAI API spend, by API key and usage line (model and token type), from the Management API |
| `elevenlabs` | ElevenLabs overage (usage-based billing) added each day, from daily snapshots of the subscription; the plan fee stays a card charge |
| `claude-code` | Claude Code usage pushed over OpenTelemetry (OTLP/HTTP metrics) to `POST /otlp/v1/metrics`, by person and model; reported usage, never added to totals |
| `brex` | Brex card charges, cards, limits and declines (a card ledger) |
| `plaid` | **Experimental, needs testers.** Card charges and cards from linked accounts through the Plaid Transactions API (a card ledger; no MCC, cardholders or declines). See [docs/connectors.md](docs/connectors.md#experimental-needs-testers) |
| `ramp` | **Experimental, needs testers.** Ramp card charges, refunds, cards, cardholders and declines (a card ledger). See [docs/connectors.md](docs/connectors.md#experimental-needs-testers) |
| `mercury` | **Experimental, needs testers.** Mercury debit and credit card charges, cards and cardholders through the Mercury API (a card ledger; no declines). See [docs/connectors.md](docs/connectors.md#mercury-mercury) |
| `billing-mail` | Billing notices in a Gmail mailbox (invoices, failed payments, past due) |

Seat plans that no vendor API reports, such as a Claude Team plan (the Anthropic Admin API covers API spend only), come from the card ledger: map the merchant to its own subscription service, so seats and extra usage never hide inside the API bill.

Every connector is read-only. The credentials each one needs and their minimum scope are in [docs/reference.md](docs/reference.md#credentials-and-minimum-scopes).

## Claude Code usage

Each member's Claude Code can push its own usage (cost and tokens, by person and model) to highwater over OpenTelemetry. The Claude Team service page then shows it by person and model (per-person rows for admins only), next to the billed Team extra usage. It is reported usage and never adds to spend totals. You need a hosted install that members can reach, an ingest key, a push database login, and five Claude Code env vars on each machine (or in managed settings). Setup for the server and each client: [docs/claude-code.md](docs/claude-code.md).

## Use highwater from your agent

With `web.mcp.enabled`, highwater serves an MCP server at `<public_url>/mcp` (OAuth 2.1, [docs/reference.md](docs/reference.md#mcp)). The skill in [skills/highwater/SKILL.md](skills/highwater/SKILL.md) tells an agent how to connect to it, which tool answers what, and how to read the dollars. It works with any deployment: set `HIGHWATER_MCP_URL` to your server's `/mcp` URL.

- Claude Code: `/plugin marketplace add CopilotKit/highwater`, then `/plugin install highwater@highwater`.
- Codex or another agent that reads `SKILL.md` skills: copy `skills/highwater/` into its skills folder.

## Adding a source: Connector and SpendSource

Every source is one `Connector` (`src/connectors/types.ts`), registered in `src/connectors/registry.ts`. A connector supplies:

- `describe`: vendor, category, cost type, contributor kinds, credentials with their minimum scope, how often to read, and how long the vendor keeps changing its data;
- `options`: the schema of its config block;
- `fetch(ctx)`: the vendor read for a window, returned as raw records, with no rules applied;
- `derive(records, ctx)`: raw records to spend facts. Pure, no vendor calls; every rule lives here;
- `collect: viaRaw(fetch, derive)`.

The core owns the rest: read windows, backfill, look-back and month-close restatement, retries and paging (`vendorClient`), the raw store and `rederive`, credentials from the environment, run bookkeeping and logs.

A card or payment ledger is a `SpendSource` (`src/connectors/spend-source/`). The adapter implements only `fetch` and a pure `normalize` that maps raw records onto normalized charges, cards, cardholders and declines. Merchant rules, exclusions, reviewed charges, personal-looking charges, card limits and declines come from the abstraction. `brex` is the worked example. `plaid`, `ramp` and `mercury` are experimental ones (need testers).

A push source (the vendor sends to highwater, like `claude-code`) implements `receive` instead of `fetch`.

The step-by-step guide, shared helpers, test rules and worked examples: [docs/connectors.md](docs/connectors.md).

## Alerts

| Check | Fires when |
|---|---|
| Spike | A day is over 2.5x the median of the last 28 unflagged days and at least $250 above it ($100 for a single contributor). URGENT (5x) and CRITICAL (10x) also need $250 and $500 over that median |
| Week over week | The last 7 days are over 1.5x the 7 before and $500 higher |
| Month running over | Month to date plus the 7-day pace passes 1.25x the budget, or last month, by $500 |
| Budget | Month to date reaches 80% or 100% of a budget, with an optional daily line |
| New spender | A repo, runner type, account or card first seen at least 7 days after history began passes $50 in a day within 30 days |
| Payment problem | A failed, declined or past-due billing notice |
| Card near limit | A card at 80% or 95% of its limit |
| Stale source | No good read for twice a source's normal interval, or a source that booked every day answers but brings no new day |
| Paying an account we can't see | A card charge to a vendor that highwater reads matches no purchase or bill in that vendor account |

The last check catches credits bought for an account you do not monitor. When highwater reads a vendor account that shows its own payments (prepaid credits, such as OpenRouter, or a monthly bill, such as Datadog), it matches your card charges to that vendor against those payments, allowing for the vendor's fee and rounding. A charge that matches nothing means your card is funding another account of that vendor, one highwater has no access to. You get one alert per vendor and card, updated as charges arrive. Turn it off with `checks.unseen_account.enabled: false`.

Every threshold is a default under `checks:` in the config. Alerts stay in dry-run (logged, not posted) until you set `alerts.live: true` or `HIGHWATER_LIVE=true`. The first live run posts one summary instead of one message per alert already open. When each alert closes, and how people acknowledge, re-baseline or close one, is in [docs/reference.md](docs/reference.md).

## Access control

`npm run highwater -- web` fails closed. With no `web.auth` block it listens on 127.0.0.1 only and serves only `/livez`, `/healthz` and the push endpoint of an enabled push source (`claude-code`), which checks its own ingest key, never the sign-in.

With `web.auth`, every other route is behind one login gate:

- **Sign-in:** OpenID Connect (authorization code with PKCE). Provider today: Google. The ID token is verified, `email_verified` must be true, and the hosted domain must be in `allowed_domains`.
- **Authorized users:** `web.auth.authorized_users` decides who gets in. A signed-in account that is not on the list gets a 403 page. The list is checked on every request, so removing someone ends their session at their next request.
- **Admins:** `web.auth.authorized_admins` (each also an authorized user) see the admin-only parts: the Excluded row, personal-looking charges, charge review, and each card-paid service's By person card (cardholder, card, line item). Everyone else never sees them. Admin does not imply access.
- **Session:** an encrypted, HttpOnly, Secure, host-only cookie, 12 hours by default.

**Local mode** (`HIGHWATER_LOCAL=1`, exactly `1`) replaces the sign-in for one person on their own machine: every request is `local@localhost`, an admin, and every page says so in a banner. It serves only requests whose socket peer is loopback, whose `Host` names this machine and that carry no proxy header (`src/auth/local.ts`), binds 127.0.0.1, and refuses to start under `NODE_ENV=production`, on a hosting platform, or with a `web.public_url` that is not localhost. Docker Compose uses it by default ("Run with Docker Compose" below).

**Behind Cloudflare** (`HIGHWATER_CLOUDFLARE`, off by default). A host such as Railway also answers anyone who connects to it directly, so the web service can refuse every request that did not come through Cloudflare. Cloudflare adds the header `X-Origin-Auth: <secret>` to each request it forwards (a request header transform rule), and the web service checks it in constant time (`src/cloudflare.ts`):

| `HIGHWATER_CLOUDFLARE` | What the web service does |
|---|---|
| unset, empty or `0` | Nothing: exactly as without it. `CF-Connecting-IP` is never read |
| `1` | A request without the right `X-Origin-Auth` gets 403 `forbidden` |
| `log` | Watch only: such a request is served as usual and logged as it would be refused (`would_block`). Use it to check the Cloudflare setup before `1` |

- `HIGHWATER_CLOUDFLARE_SECRET` holds the secret. With `1` or `log` and no secret (or any other value of the flag), `web` refuses to start: it never runs unprotected by mistake. Generate it with `openssl rand -hex 32`.
- `/livez` and `/healthz` need no header: the host's health checks do not pass through Cloudflare.
- Each refused request is logged as `web_origin_refused` with `mode`, `reason` (`no_header` or `wrong_header`), method, path, client address and user agent. The secret and the header sent are never logged.
- `CF-Connecting-IP` is the client address in the logs only on a request that carried the right header; on any other request it is ignored (anyone can send it) and the socket peer is logged. With the flag on, a refused push (`push_request` with a 4xx status) logs that address too. The push rate limit is one bucket for all senders, not per address, so the address changes no limit.
- Cloudflare config, not code: the Claude Code push path (`/otlp/v1/metrics`, under `/otlp/*`) is sent by machines, which cannot answer a bot challenge, so their usage never arrives if Cloudflare challenges them. On a Pro or higher zone, use Super Bot Fight Mode and add a WAF custom rule with the Skip action that skips Super Bot Fight Mode for `starts_with(http.request.uri.path, "/otlp/")`. On a Free zone, Bot Fight Mode cannot be skipped or bypassed by any WAF custom rule: turn Bot Fight Mode off, or the pushes are challenged.
- Local mode does not read `HIGHWATER_CLOUDFLARE`: it serves this machine only.

## Quick start

### Run with Docker Compose

One command runs Postgres, the migrations, the hourly collector and the dashboard. You need Docker with Compose v2.

```sh
git clone https://github.com/CopilotKit/highwater && cd highwater
cp .env.example .env
cp config/highwater.example.yaml config/highwater.yaml
docker compose up -d
```

Then open http://localhost:8080. It runs as is, with no edits. To read your spend, enable your connectors in `config/highwater.yaml`, put their credentials in `.env`, and run `docker compose up -d` again.

The dashboard runs in **local mode**: no sign-in, for you on this machine only. Every page shows a "Local mode: no sign-in" banner. You are `local@localhost`, an admin, so you see the `[admin]` parts too (personal-looking charges, the Excluded row). Local mode is safe by construction:

- It is on only when `HIGHWATER_LOCAL` is exactly `1`. `compose.yaml` sets it; any other value, or none, uses the config's sign-in (`web.auth`).
- It serves only requests whose network peer is this machine and whose `Host` is `localhost`, `127.0.0.1` or `[::1]`, so a web page cannot reach it by pointing its own name at 127.0.0.1 (DNS rebinding). It refuses every request with a proxy header (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `Via`): do not put it behind nginx, Caddy, a tunnel or `tailscale serve`. Inside the container, the host's requests arrive from the container's default gateway, so compose publishes the port on the host's `127.0.0.1` only and sets `HIGHWATER_LOCAL_PUBLISHED_ON_LOOPBACK=1` to say so. Local mode then serves loopback and that one gateway address (read from `/proc/net/route` at start; none found, and it refuses to start), never another container or a LAN address. Do not change the `ports:` line of `web` to another address. On Docker Desktop and rootless Docker, traffic from your LAN to a port published beyond `127.0.0.1` also arrives from the gateway, so only the `Host` check stands between your LAN and the admin dashboard. A forwarder that adds no proxy header, such as `ssh -R` or `socat`, exposes it the same way: treat running one as deliberately exposing the dashboard.
- It refuses to start under `NODE_ENV=production`, on a hosting platform (Railway, Kubernetes, Fly, Render, Heroku, Cloud Run, ECS, Lambda, Vercel, Azure App Service and Container Apps, Nomad, Koyeb), or with a `web.public_url` that is not `localhost`. It logs `web_local_mode` with a warning when it starts.
- "Mark as company" (charge reviews) is off in local mode: a review records who decided.

| Service | What it does |
|---|---|
| `postgres` | Postgres 18, data in the `pgdata` volume. Not published on the host |
| `migrate` | `migrate` once, then exits. The collector and the dashboard start after it succeeds |
| `collector` | `collect` every hour (`HIGHWATER_COLLECT_INTERVAL` seconds). A failed run is logged and tried again at the next interval |
| `web` | The dashboard, `/livez` and `/healthz`, on `127.0.0.1:8080` only (`HIGHWATER_PORT`) |

- Not included: the AI key runway monitor. Run it once with `docker compose run --rm --no-deps web runway`, and schedule that line with cron if you use it.
- Compose points `DATABASE_URL` at its own Postgres; the `DATABASE_URL` in `.env` is not used. To change the local database password, set `POSTGRES_PASSWORD` in `.env` before the first start. It goes into a URL, so use only letters, digits and `- . _ ~` (`openssl rand -hex 24`).
- The image is `ghcr.io/copilotkit/highwater:0.12.5`, the release this checkout belongs to (`HIGHWATER_VERSION` picks another tag; local mode needs 0.9.2 or later). To build it from your checkout: `docker compose -f compose.yaml -f compose.build.yaml up -d --build`.
- `/healthz` answers 503 until each enabled source has had a good read. The container health check uses `/livez`.
- Logs: `docker compose logs -f collector web`. Run any other command in the image: `docker compose run --rm --no-deps web config check`.
- Stop: `docker compose down`. Stop and delete the database: `docker compose down -v`.

#### For a shared or hosted install: Google sign-in

To sign in with Google instead, set `HIGHWATER_LOCAL=0` in `.env`, and add a `web` block to the config (the example config has one, commented out, at the end):

```yaml
web:
  public_url: http://localhost:8080
  auth:
    provider: google
    allowed_domains: [example.com]               # your Google Workspace domain
    authorized_users: [you@example.com]          # who may sign in
    authorized_admins: [you@example.com]         # who also sees the admin-only parts
    cookie: { name: highwater_session, secure: false }   # plain http on localhost
```

Create a Google OAuth client (type "Web application") with the redirect URI `<public_url>/auth/callback`, and put its id and secret in `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` in `.env`. Set `WEB_SESSION_SECRET` to at least 32 random characters (`openssl rand -base64 48`). On a real host, use its https address as `public_url`, drop the `cookie` line, and follow [docs/deploy.md](docs/deploy.md): one database login per role, backups, going live.

### Run from a clone

You need Node.js 22.18 or later and Postgres 16 or later.

```sh
git clone https://github.com/CopilotKit/highwater && cd highwater
npm ci
cp config/highwater.example.yaml config/highwater.yaml   # then edit it
export DATABASE_URL=postgres://...                      # and each connector's token env vars
npm run highwater -- config check   # validates; reports every problem at once, with its path
npm run highwater -- migrate
npm run highwater -- collect        # one run: read due sources, check, alert, digest
npm run highwater -- web            # the dashboard
```

From a clone, run the CLI with `npm run highwater -- <command>` (or `node src/cli.ts <command>`; after `npm run build`, `node dist/highwater.mjs <command>`). Do not use a bare `npx highwater`: it can fetch an unrelated package with the same name. Use the scoped name below.

### Install from npm

The package `@copilotkit/highwater` holds the same CLI as the Docker image, the migrations, the agent skill (`skills/highwater/SKILL.md`) and the docs it links to. You need Node.js 22.18 or later.

```sh
npx @copilotkit/highwater help
npx @copilotkit/highwater config check   # with HIGHWATER_CONFIG pointing at your highwater.yaml
npx @copilotkit/highwater collect
npx @copilotkit/highwater web
```

Or install it once with `npm install -g @copilotkit/highwater` and run `highwater <command>`. An example config is in the package at `dist/highwater.example.yaml`.

Run `collect` once an hour (cron, a Kubernetes CronJob, a scheduled container). It applies pending migrations first.

With Docker, using the published image (linux/amd64 and linux/arm64; tags `<version>`, `<major>.<minor>`, `latest`, and `main` for the tip of main):

```sh
docker run --rm --env-file .env -v "$PWD/config:/config:ro" -e HIGHWATER_CONFIG=/config/highwater.yaml ghcr.io/copilotkit/highwater:latest config check
docker run --rm --env-file .env -v "$PWD/config:/config:ro" -e HIGHWATER_CONFIG=/config/highwater.yaml ghcr.io/copilotkit/highwater:latest collect
```

In production, pin a release by digest (`ghcr.io/copilotkit/highwater:<version>@sha256:...`). To build the image yourself: `docker build -t highwater .`. Releases and their notes: [CHANGELOG.md](CHANGELOG.md).

Other commands: `npm run highwater -- rederive [--source id] [--from YYYY-MM-DD]` (re-apply rules to the raw store), `npm run highwater -- runway` (the AI key runway monitor), `npm run highwater -- alert <id> acknowledged|re-baselined|closed --by <name>`, `npm run highwater -- backtest --scope service:<id>`, `npm run highwater -- config print`, `npm run highwater -- notion scrub-alerts [--apply]` (one time: rewrite Notion alert rows written before card redaction; without `--apply` it only counts them).

## Configuration

One YAML file, `config/highwater.yaml` by default, or the path in `HIGHWATER_CONFIG`. It holds only the **names** of environment variables, never secret values. [`config/highwater.example.yaml`](config/highwater.example.yaml) is a complete example with invented values: start from it.

| Key | What |
|---|---|
| `version` | Required, must be `1` |
| `org` | Name, time zone, currency |
| `storage` | The env var that holds the Postgres URL |
| `collect` | How far back a first read goes: `backfill_from` (a date, or `max`: each connector's history limit, the default) or `backfill_days`; accounts to exclude by name |
| `connectors` | One block per source: `type`, `enabled`, `auth` (env var names) and the source's own options. Any block also takes `every_hours` and `settle_days`; `aws-cost-explorer` also takes `closed_before` (a date: from that day on, UTC, no read asks for a day before it, so closed months keep the amounts already read; a rebuild from the raw store, `rederive` or after an upgrade, uses those same amounts) |
| `services` | What you pay for: name, vendor, category, cost type, owner, primary connector, which contributor kinds to check |
| `taxonomy` | Extra service categories and their groups |
| `people`, `contributors` | Owners, for attribution. A person's Slack id is how `alerts.mentions` and routes mention them; a contributor rule's `slack_id` mentions nobody |
| `budgets` | Monthly budgets and daily warn lines, by service or category |
| `checks` | Thresholds for every check, and `unseen_account.enabled` |
| `alerts` | `live`, the default route, who a new or raised CRITICAL alert mentions (`mentions`), how recent a found alert must be to post (`notify_window_days`) |
| `outputs` | Slack channels (webhook env vars) and a bot token for the digest chart (`bot_token_env`: `files:write`, `channels:read`, `groups:read`), Notion, digest time and `chart`, heartbeat |
| `web` | Public URL and sign-in: provider, allowed domains, `authorized_users`, `authorized_admins` |

`npm run highwater -- config print` shows the resolved config. The full reference, every command and every log event: [docs/reference.md](docs/reference.md).

## Deploy

highwater is one image with two roles: `collect` (a job that runs once an hour and exits) and `web` (a long-running service with `/livez` and `/healthz` for health checks). Both need the same config and `DATABASE_URL`.

- Keep your config outside the image: mount it and set `HIGHWATER_CONFIG`, or build your own image `FROM` this one with your config added.
- Give each role its own database login: the collector writes, the web service reads, and the push-ingest endpoint (if you use one) is kept to its own connector's rows by row-level security.
- Start in dry-run, watch the logged alerts for a few days, then set `HIGHWATER_LIVE=true`.
- Turn on database backups: the raw store is your history.

The full guide (database logins, sign-in setup, going live, monitoring, minimum credential scopes, and Railway as one worked example): [docs/deploy.md](docs/deploy.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md).

## License

highwater is source-available under the [Elastic License 2.0 (ELv2)](LICENSE) with an **Additional Use Grant** and an **Additional Limitation**.

**You can:** use it, modify it, self-host it, run it on your company's own spend, and contribute to it, all free.

**One restriction:** you can't use highwater in a paid SaaS, hosted or managed product, on its own or inside a larger one. Running it for a paying client, as a consultant or MSP, counts as paid.

See [LICENSING.md](LICENSING.md) for plain-English details.
