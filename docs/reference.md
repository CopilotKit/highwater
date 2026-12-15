# highwater

Hourly spend collection for the vendors an engineering org pays, with anomaly checks that catch a runaway bill the day it starts, Slack alerts, a morning digest and an optional Notion summary.

It reads each vendor's spend into Postgres at the lowest level the vendor reports (for GitHub: repo by runner type by day), keeps list price, discount and net apart, and replays its checks over that history every hour.

## Checks

| Check | Fires when | Compares |
|---|---|---|
| Spike | A day (or today so far) is over 2.5x its baseline and at least $250 above it ($100 for a contributor). The baseline is the median of the last 28 unflagged days and freezes while the alert is open | List price |
| Week over week | The last 7 days are over 1.5x the 7 before and $500 higher | List price |
| Month running over | Month to date plus the 7-day pace passes 1.25x the budget (or last month) by $500 | Net |
| Budget | Month to date reaches 80% or 100% of a budget; optional daily line | Net |
| New spender | A repo, runner type, account or card first seen at least 7 days after history began passes $50 in a day within 30 days of first being seen. Only for the contributor kinds a service lists in `check_kinds` | List price |
| Payment problem | A failed, declined or past-due billing notice. Failed and past due are critical. A card decline shows the amount the merchant tried to charge (not the $0 billed), why it was declined, and the card; it is a warning under $100 and critical at $100 or more, or when the same merchant and card have kept declining for more than 7 days (`checks.payment.decline_critical_at`, `decline_repeat_days`). A decline is never spend | Cash |
| Card near limit | A card at 80% or 95% of its limit | Cash |
| Stale source | No good read for twice a source's normal interval | |
| Paying an account we can't see | A card charge to a vendor whose account highwater reads (and that shows its own payments: prepaid credits such as `openrouter`, or a monthly bill such as `datadog`) matches no purchase or bill in that account, allowing for the vendor's fee and rounding: the card is funding another account of that vendor. One alert per vendor and card. Off with `checks.unseen_account.enabled: false` | Cash |

Every number is a default under `checks:` in the config. An alert posts when it opens, again when its level rises, daily while critical (unless acknowledged), and once when it closes if it was ever posted. An alert found in history whose newest flagged day is older than `alerts.notify_window_days` (default 2) is recorded quietly and not posted. The first live run posts one go-live summary instead of a notice for each alert already open (found by dry runs or history), and those alerts stay quiet after it.

When an alert closes depends on the check:

- Spike, week over week, daily budget line: after three complete days back in range (`close_after_days_in_range`).
- Month running over, budget: at the end of the month.
- New spender: when it is no longer new, `within_days` (30) after it was first seen.
- Payment problem, card near limit, stale source, paying an account we can't see: when the condition clears.

Any alert also closes when the vendor corrects the data so that it no longer flags, or when a person sets it to Closed or Re-baselined (in Notion or with `npm run highwater -- alert`).

## Connectors

Twenty-two connectors, all read-only, each in `src/connectors/<type>/`: `aws-cost-explorer`, `gcp-billing` (BigQuery billing export), `azure-cost`, `github` (billing usage API), `depot`, `datadog`, `vercel`, `neon`, `railway`, `cloudflare`, `expo`, `posthog`, `langsmith`, `openai`, `anthropic` and `openrouter` (cost per API key, with the model inside each key), `brex`, `ramp`, `plaid` and `mercury` (card ledgers on `spend-source/`; `ramp`, `plaid` and `mercury` are experimental, need testers), `billing-mail` (Gmail, read-only) and `claude-code` (a push source: Claude Code sends OTLP/HTTP metrics to `POST /otlp/v1/metrics` on the web service). The `collect` command reads every enabled connector except push sources into Postgres. The `runway` command (the AI key runway monitor) also reads `openai` and `openrouter` keys and balances (its `anthropic` runway read is still a stub). How to write one: [connectors.md](connectors.md).

## Credentials and minimum scopes

Each connector lists its credentials in `describe.credentials` (`src/connectors/<type>/index.ts`). Each option below goes under the connector's `auth:` block (for example `connectors.<id>.auth.token_env`) and names the env var that holds the value; the value stays in your secret store. No connector ever writes to a vendor: the collecting connectors only read. The one exception to read-only access is `claude-code`, a push source: its database login writes that connector's own rows. Where the vendor has no read-only credential, the table says so: guard and rotate those keys.

| Connector | Credentials (option under `auth:`) | Minimum scope |
|---|---|---|
| `aws-cost-explorer` | `access_key_id_env`, `secret_access_key_env`, `session_token_env` (all optional: with none, the AWS SDK default chain, such as a role) | `ce:GetCostAndUsage` only, in the payer account |
| `gcp-billing` | `service_account_json_env` | BigQuery Data Viewer on the export dataset, BigQuery Job User on the query project |
| `azure-cost` | `tenant_id_env` (not a secret), `client_id_env`, `client_secret_env` | Cost Management Reader on each subscription |
| `github` | `app_id_env` and `private_key_env` (a GitHub App), or `token_env` (fallback: a fine-grained token of a bot account) | Organization > Administration (read) |
| `depot` | `token_env` | Organization API token. Depot has no read-only scope |
| `datadog` | `api_key_env`, `app_key_env` | Any API key (Datadog has no read-only API key); an application key with `usage_read` and `billing_read` only |
| `vercel` | `token_env` | Team token for the one team, All Projects. Vercel has no read-only token |
| `neon` | `api_key_env` | Organization API key. Neon has no read-only key |
| `railway` | `token_env` | Workspace token for the one workspace. Railway has no read-only token |
| `cloudflare` | `token_env` | Account-owned token: Account > Billing Read, Account > Account Analytics Read, Zone (all zones) > Analytics Read |
| `expo` | `token_env` | Access token of a robot user with the Viewer role in the one organization |
| `posthog` | `api_key_env` | Personal API key scoped to the one organization, `billing:read` only |
| `langsmith` | `api_key_env` | Service key or PAT of an org member with read access to every workspace. LangSmith has no read-only key role |
| `openai` | `admin_key_env` | Read-only admin key (`api.usage.read`, organization read) |
| `anthropic` | `admin_key_env` | Admin API key: usage and cost analytics and the API key list. The key is not read-only; the connector only reads |
| `openrouter` | `management_key_env` | Management key, read only: API keys, credits, activity and analytics |
| `brex` | `token_env` | User token with `cards.readonly`, `transactions.card.readonly`, `expenses.card.readonly` (declines), `users.readonly` (cardholder names) |
| `ramp` (experimental) | `client_id_env`, `client_secret_env`, `base_url_env` (optional, not a secret) | Developer app (client credentials) with `transactions:read`, `cards:read`, `users:read` |
| `plaid` (experimental) | `client_id_env`, `secret_env`, `environment_env` (not a secret), `access_tokens_env` | The Transactions product; one access token per linked Item |
| `mercury` (experimental) | `token_env` | Read Only API token (with its `secret-token:` prefix) |
| `billing-mail` | `client_id_env`, `client_secret_env`, `refresh_token_env` | `gmail.readonly` on the billing mailbox |
| `claude-code` (push) | `key_env`, `database_url_env` (both optional, read by the web service only) | An ingest key that can only push OTLP metrics; a database login that can only read and write this connector's push rows (`raw_record`, `push_state`, `reported_usage`; grants and row-level security in [deploy.md](deploy.md#database-logins)). Server and client setup: [claude-code.md](claude-code.md) |

To list them from the code, with each credential's `readOnly` and scope:

```sh
node --input-type=module -e 'import { connectorTypes, connectorFor } from "./src/connectors/registry.ts"; for (const t of connectorTypes()) for (const c of connectorFor(t).describe.credentials) console.log([t, "auth." + c.option, c.readOnly ? "read-only" : "NOT read-only", c.scope].join("\t"))'
```

## Use

```sh
npm ci
cp config/highwater.example.yaml config/highwater.yaml   # edit it
npm run highwater -- config check                 # validates; every problem at once, with its path
npm run highwater -- config print                 # resolved config, env var names only
npm run highwater -- migrate
npm run highwater -- collect                      # one run: read due sources, check, alert, digest
npm run highwater -- runway                       # one run of the AI key runway monitor (keys, balances, budgets)
npm run highwater -- alert 42 acknowledged --by alex   # record a person's decision: acknowledged, re-baselined or closed
npm run highwater -- backtest --scope service:github-actions
npm run highwater -- web                          # GET /livez and /healthz; every other route behind the login
```

### Web login

`npm run highwater -- web` fails closed. With no `web.auth` block it listens on 127.0.0.1 only and answers `/livez`, `/healthz` and the push endpoint of an enabled push source (`claude-code`: `POST /otlp/v1/metrics`); every other path is 404. With `web.auth`, `/livez` and `/healthz` stay open for health checks, push endpoints stay outside the login (each checks its own ingest key, `Authorization: Bearer`, in `src/receive.ts`), and every other route goes through one login gate (`src/auth/`):

- OpenID Connect authorization code flow with PKCE (S256), `state` and `nonce` (`/auth/login`, `/auth/callback`, `/auth/logout`). Provider today: `google`.
- The ID token is verified with the provider's published keys (cached): signature, `iss`, `aud`, `exp`, `nonce`. Then `email_verified` must be `true` and the hosted-domain claim (`hd`) must be in `allowed_domains`. The email suffix alone is never trusted, so a personal account with an address at an allowed domain is refused.
- SSO authenticates; `web.auth.authorized_users` authorizes. A signed-in account not on it gets no session and a bare 403 page (its email, nothing else) on every route; the lists are checked on every request, so removing someone ends their session at their next request. `web.auth.authorized_admins` (each also in `authorized_users`) see the admin-only parts; to anyone else those render nothing, and an admin-only route is the same 404 as an unknown path.
- The session is an encrypted cookie (key from `session_secret_env`, at least 32 characters), HttpOnly, Secure, SameSite=Lax, host-only (`__Host-` prefix), expiring after `session_hours` (default 12). The domain rule is checked again on every request.
- Redirect URI to register with the provider: `<web.public_url>/auth/callback`.
- Logs: `auth_login_start`, `auth_login_ok` (email, hd), `auth_denied` (reason: `bad_state`, `bad_nonce`, `invalid_id_token`, `unverified_email`, `wrong_domain`, `token_exchange_failed`, `provider_error`), `auth_logout`, `auth_required`, `auth_session_rejected`. Tokens, codes and secrets are never logged.
- If `web.auth` is set and its env vars are missing, `web` exits with a config error before it listens.

### Marking a charge as company

With `web.review_database_url_env` set (and its env var holding the review login, [deploy.md](deploy.md)), each row of the overview's personal-looking charges has an [X] ("Mark as company"). An admin's click sends `POST /api/charges/<transaction id>/review` with `{"verdict":"business"}`. The review is stored in `charge_review` (who and when) and the held charge is reclassified at once, so the row leaves the list. Every later `collect` and `rederive` applies stored reviews with the config's `reviewed_charges`, so the answer stays.

- Precedence: the config wins. A charge the config's `reviewed_charges` names (any verdict) is decided there; a click on it is refused (409). Stored reviews apply only to charges the config does not name.
- Only admins: anyone else gets the same 404 as an unknown path; no session gets 401.
- Cross-site requests are refused: the `Origin` header must be `web.public_url`'s (403), the body must be `application/json` (415), and the session cookie is SameSite=Lax.
- Logs: `charge_reviewed` (id, verdict, reason, admin), `charge_review_refused` (status, reason), `charge_review_failed`.

Until `alerts.live: true` (or `HIGHWATER_LIVE=true`), the run is a DRY-RUN: nothing is posted to Slack or written to Notion, and messages go to the log. A dry-run `collect` still stores spend data and alert state in Postgres. A dry-run `runway` reads its state from Postgres and writes none back. Both apply pending migrations first. Secrets come from the environment only; the config holds their names (see `.env.example`).

Docker: `docker build -t highwater .` then run it with `HIGHWATER_CONFIG` pointing at a mounted config. The collector runs once and exits; schedule it hourly.

## Develop

```sh
npm run verify      # typecheck, leak check, tests, build, smoke
TEST_DATABASE_URL=postgres://... npm test   # also runs the end-to-end tests on a real Postgres
```

Fixtures are synthetic. `npm run leak-check` fails on anything shaped like a real Slack id, cloud account number, Notion id, token or email address.
