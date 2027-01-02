# highwater

Hourly spend collection for the vendors an engineering org pays, with anomaly checks that catch a runaway bill the day it starts, Slack alerts, a morning digest and an optional Notion summary.

It reads each vendor's spend into Postgres at the lowest level the vendor reports (for GitHub: repo by runner type by day), keeps list price, discount and net apart, and replays its checks over that history every hour.

## Checks

| Check | Fires when | Compares |
|---|---|---|
| Spike | A day (or today so far) is over 2.5x its baseline and at least $250 above it ($100 for a contributor). The baseline is the median of the last 28 unflagged days and freezes while the alert is open. It is URGENT at 5x only when the day is also $250 over the baseline, and CRITICAL at 10x only when it is $500 over (`urgent_floor`, `critical_floor`); $2,000 over is CRITICAL at any ratio (`critical_over`) | List price |
| Week over week | The last 7 days are over 1.5x the 7 before and $500 higher | List price |
| Month running over | Month to date plus the 7-day pace passes 1.25x the budget (or last month) by $500 | Net |
| Budget | Month to date reaches 80% or 100% of a budget; optional daily line | Net |
| New spender | A repo, runner type, account or card first seen at least 7 days after history began passes $50 in a day within 30 days of first being seen. Only for the contributor kinds a service lists in `check_kinds` | List price |
| Payment problem | A failed, declined or past-due billing notice. Failed and past due are critical. A card decline shows the amount the merchant tried to charge (not the $0 billed), why it was declined, and the card; it is a warning under $100 and critical at $100 or more, or when the same merchant and card have kept declining for more than 7 days (`checks.payment.decline_critical_at`, `decline_repeat_days`). A decline is never spend | Cash |
| Card near limit | A card at 80% or 95% of its limit | Cash |
| Stale source | No good read for twice a source's normal interval. Or the source answers, but brings no new day: only for a metered source that booked spend on each of the 60 days before its newest day and has been read for at least 14 days. It fires when the last good read is more days past the newest day than the source's settling days, and at least 2 days more than any good read in those 60 days was. It is critical from `critical_hours` later (`src/freshness.ts` `noDataSince`) | |
| Paying an account we can't see | A card charge to a vendor whose account highwater reads (and that shows its own payments: prepaid credits such as `openrouter`, or a monthly bill such as `datadog`) matches no purchase or bill in that account, allowing for the vendor's fee and rounding: the card is funding another account of that vendor. One alert per vendor and card. Off with `checks.unseen_account.enabled: false` | Cash |

Every number is a default under `checks:` in the config. An alert posts when it opens and again when its level rises. Only a new or raised CRITICAL alert mentions people (`alerts.mentions`). A notice is routed and mentions by the highest level it announces: a rise to a CRITICAL peak reads "(level rose to CRITICAL)" and mentions them. It is not posted again while it stays critical, and its close is not posted: the daily digest carries it (`src/spend/notices.ts`). A close that posts nothing still updates its Notion row. Week over week and new spender alerts are never posted on their own: they are for the digest. An alert found in history whose newest flagged day is older than `alerts.notify_window_days` (default 2) is recorded quietly and not posted. The first live run posts one go-live summary instead of a notice for each alert already open (found by dry runs or history), and those alerts stay quiet after it.

When an alert closes depends on the check:

- Spike, week over week, daily budget line: after three complete days back in range (`close_after_days_in_range`).
- Month running over, budget: at the end of the month.
- New spender: when it is no longer new, `within_days` (30) after it was first seen.
- Card near limit, stale source, paying an account we can't see: when the condition clears.
- Payment problem: one alert per problem (a decline by card and merchant; a failed or past-due payment by vendor and type). It closes as "resolved" when it clears within 7 days, as when a later payment succeeds. With no new attempt for 7 days it closes as "no new attempt for 7 days; not known to be fixed". Another open alert of the same problem closes as "merged into the one alert for this payment problem". An alert an earlier release opened on one payment event can also close as "its payment event is no longer stored" or "a $0.00 card decline is not a failed payment".
- With `checks.payment.enabled: false`, open payment problems and card limit notices close as "payment checks are turned off", never as "resolved".

The aged-out, merged and payment-checks-off closes are quiet: no CLOSED notice and no digest line, even for an alert that was posted.

Any alert also closes when the vendor corrects the data so that it no longer flags, or when a person sets it to Closed or Re-baselined (in Notion or with `npm run highwater -- alert`).

### The daily digest

Once a day, at the first `collect` after `outputs.digest.time`, the digest goes to `alerts.default_route`: the open alert count and the open alerts, source health (with any gaps in a source's last good read), what opened on the digest-only checks ("New since yesterday"), what closed ("Closed since yesterday"), the AI keys line and the dashboard link.

- The opened and closed lines list the alerts whose notice a `collect` run noticed after the previous digest went out (`alert.noticed_at`, migration 009). So each change is listed by one digest, whatever its data day. A digest that failed to post is tried again with the same lines.
- "Closed" lists only alerts that were posted, and no quiet close. A close a person made (in Notion or with `npm run highwater -- alert`) is not listed.
- The AI keys line comes from the runway monitors: the keys at WARN or above, worst first, by label and short id, and owner when known. A provider that could not be read (its key env var not set, or a failed read) is named at the end, for example `; not read: OpenAI`, or `AI keys: not read: OpenAI` when no key was read. The cause goes to the log only (`ai_keys_provider_failed`).
- With `outputs.digest.chart: true` (default false), the digest is one message: the dashboard's daily spend chart as a PNG, with the full digest text as its comment. The chart runs through yesterday; on the 1st it shows the whole month before. It needs `outputs.slack.bot_token_env`: a bot token with `files:write`, and `channels:read` and `groups:read` to find the channel by name. The bot must be a member of the channel.
- If the chart cannot be drawn, or Slack refuses the upload, the same text goes as a plain post. If the upload gets no answer from Slack (a 5xx or a network error), Slack may have posted it, so nothing more goes that day (`digest_post_unsure`). In each of these cases the run counts a failed post: `collect_done` has `good: false` and the heartbeat is not pinged. Without the bot token's value at run time, the digest goes as text and the run stays good.

### Runway alerts

The runway monitor (`runway`) posts its alerts only: no AI spend digest and no leaderboard of its own.

- It posts a key, budget or balance when its level first goes above OK, and again when the level rises. It never posts again while the level stays the same, however long. When the level goes down it posts nothing, so the next rise posts again.
- A key's spend spike is WARN when its last 24 h is over 2x its 7 day daily average, URGENT over 3x (`checks.runway.warn_spike_factor`, `urgent_spike_factor`). The ratio alone is not enough: the 24 h spend must also be at least $25 over the daily average (`checks.runway.spike_floor_usd`), and the key must have spend before the last 24 h. A new or newly active key has no history to compare, so only the limit, runway and $300 in 24 h rules apply to it. A key under 48 h old, from any provider, never gets the ratio. The age comes from the key `created_at` (OpenAI, OpenRouter, Anthropic) or `createTime` (xAI). A key with no creation time keeps only the history check, and a `created_at` more than 5 minutes in the future counts as an old key. A used-up limit is CRITICAL whatever the amount.
- A disabled, inactive or expired key is CRITICAL only when it spends more than $0.01 after it was disabled. Spend from before the disable never counts. The disabled time is the provider's when it gives one: a past `expires_at` (Anthropic) or `expireTime` (xAI). The APIs give no time a key was turned off, so otherwise it is the time highwater first saw the key disabled. That time is kept in the `kv` table (`disabled#<watch id>`, kept for 365 days) and cleared when the key is seen enabled again. Spend after it comes from the hourly cost buckets (Anthropic, xAI; the bucket the disable falls in is left out), from the rise of OpenRouter's cumulative `usage` counter since the first sighting, or, for a source with only 24 h and 7 day totals, from the 24 h spend once the key has been disabled for 24 h. With none of these, there is no alert. The first run that sees a key disabled never alerts on it. A dry run, and the digest's AI keys line, keep no state, so they never raise this alert.
- A prepaid balance (OpenAI, OpenRouter, xAI) is judged by days left, not by its dollar amount. With spend known, its level follows the runway hour thresholds: WARN under `checks.runway.warn_hours` (168), URGENT under `urgent_hours` (48), CRITICAL under `critical_hours` (12). A small balance with a tiny burn and years left is OK. Only a balance with no spend to forecast from (unknown, or none in the last 7 days) uses the dollar floor `checks.runway.critical_balance_usd` (default $150), and then it is WARN, never higher. A balance at or below $0 is CRITICAL.
- Only a CRITICAL runway alert mentions people: `alerts.mentions.critical`. Nobody is mentioned at WARN or URGENT, and a key's owner is never mentioned.
- `checks.runway.repeat_hours` is not used. The config still accepts it, so a config that sets it still loads.
- OpenRouter: every page of keys and of organization members is read (members up to the API's `total_count`). Key and member names lose `<`, `>` and control characters. When the member list cannot be read, a key still gets its owner from a config rule or a person named by the key name, else it stays unowned (`openrouter_members_unavailable`, `openrouter_key_owner_unresolved`).

### Card data and Slack text

Slack and Notion never get a card's number or last four, its name or its holder: those stay on the dashboard, for admins.

- A card alert's words (payment problem, card near limit, paying an account we can't see) are rebuilt from its stored evidence each time, never read from stored text. A vendor name or decline reason loses each word with four or more digits or with `••`; when nothing is left, it says "a vendor".
- Runway alerts and the AI keys line escape names from outside (keys, owners, teams, errors). Every Slack message (and every dry-run message) has `<!channel>`, `<!here>`, `<!everyone>` and `<!subteam^…>` escaped, so no message pings a whole channel or group.
- Notion Alerts rows written before redaction: `npm run highwater -- notion scrub-alerts` finds the rows of every card alert and counts them. It reads Notion and writes nothing. With `--apply` it rewrites them card-free and leaves State as a person set it. It logs `notion_scrub_row` per alert (by id, never its key) and `notion_scrub_done`.

## Connectors

Twenty-four connectors, all read-only, each in `src/connectors/<type>/`: `aws-cost-explorer`, `gcp-billing` (BigQuery billing export), `azure-cost`, `github` (billing usage API), `depot`, `datadog`, `vercel`, `neon`, `railway`, `cloudflare`, `expo`, `posthog`, `langsmith`, `openai`, `anthropic`, `openrouter` and `xai` (cost per API key, with the model inside each key), `elevenlabs` (the overage added each day, from daily snapshots of `GET /v1/user/subscription`: the API serves only the current subscription, so history starts at the first read; keep the card ledger as the service's spend source for the plan fee), `brex`, `ramp`, `plaid` and `mercury` (card ledgers on `spend-source/`; `ramp`, `plaid` and `mercury` are experimental, need testers), `billing-mail` (Gmail, read-only) and `claude-code` (a push source: Claude Code sends OTLP/HTTP metrics to `POST /otlp/v1/metrics` on the web service). The `collect` command reads every enabled connector except push sources into Postgres. The `runway` command (the AI key runway monitor) also reads `openai`, `openrouter`, `anthropic` and `xai` keys, and the OpenAI, OpenRouter and xAI balances. xAI keys get 24 h and 7 day spend from the usage API in hourly buckets, `createTime` for the key age, and `disabled` or a past `expireTime` as disabled; the prepaid balance (`/prepaid/balance`) and the postpaid spending limit (`/postpaid/spending-limits`, month to date against all usage) are read from the API, and a limit of 0 (prepaid only) gives no limit watch. ElevenLabs gets one workspace watch of credits used against the plan limit (`character_count`, `character_limit`), in credits, not dollars: the limit adds a capped overage (`max_credit_limit_extension` above 0) and then blocks; with overage off (0) the plan credits block; uncapped overage (`unlimited`) makes it an alert-only limit, flagged on the alert, and passing it is URGENT. Its alerts show the overage so far and the next invoice. Credit watches have no spend figures (no spike or runway rules), and their Notion history rows leave the USD columns empty. Its service accounts and their keys are not listed: that needs a multi-seat plan, and the keys carry no creation time or spend. Anthropic gets key watches only (24 h and 7 day cost per key from the hourly cost report, which lags about 4 h): its Console spend limits and balance are not readable over the API, so it has no limit, runway or balance alerts. For `openai` it reads each key's spend limit and the org and project hard spend limits from the Admin API (`/organization/spend_limit`, `/organization/projects/{id}/spend_limit`); only the prepaid credit balance is hand-kept (`connectors.<id>.limits.balance`), because no Admin API endpoint reads it. With `outputs.notion.history_database_id` set, a live `runway` upserts one row per watch per local day into that Notion database, keyed on `Row ID`. Its properties must have these names and types (`COLUMNS` in `src/history.ts`): `Key name` (title), `Date` (date), `Platform`, `Kind`, `Owner`, `Team`, `Limit source` and `Level` (select), `Key ID`, `Row ID` and `Project / workspace` (text), `Spend 24 h (USD)`, `Spend 7 d (USD)`, `Limit (USD)`, `Remaining (USD)` and `Hours left` (number). Unset, runway history is not written (`runway_done` logs `historyRows: 0`). How to write one: [connectors.md](connectors.md).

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
| `railway` | `token_env` | Workspace token for the one workspace. Railway has no read-only token. Dollars: a closed billing period's usage is its invoice (total less the plan and top-up lines), split over projects, services and days by usage share; the open period is Railway's current usage (`customer.currentUsage`), trued up when the invoice posts (the derive re-books the last 40 days). A span read whole (a month, a billing period) and a period with no usage read (`railway_invoice_unsplit`: one workspace line) are spread over their own days by time; the open period over its days so far. The published rates only weigh one measurement against another, and set dollars only for days no invoice or current figure covers (`railway_estimated`). Reads: before the last `daily_days` days, one span per billing period (at its exact start and end; calendar months before the first known period); a day that holds a period boundary is read in two parts, before and after it, each booked to the period that bills it; that span or a settled day (it ended 6 hours ago) is one query per active project, per service and environment (Railway refuses a workspace query grouped by environment), and is read once: only settled days are marked read, and the next read starts the day after. A day still open is one workspace query per project and service, booked under "(all environments)" until it settles. Every usage query goes through one budget of 400 a minute per read (Railway allows 480 per 60 s per workspace); a query Railway still refuses for the rate limit waits the stated delay and is retried twice, then the rest of the read is a gap (`railway_rate_limited`) and the run stays good. At most `backfill_months_per_run` months (default 6) are read per run. Project usage queries for a day run at most 4 at a time; for a month or billing period, one at a time (measured: Railway refuses two or more such queries together as "16 concurrent"). One project's failed usage query (Railway answers some with "Problem processing request") is not a failed read: the span is split in halves down to single days, and a day per measurement (`railway_usage_bisect`, at most 60 queries a read), and every part that reads is stored in the span's record. Only the parts that still fail are gaps (`railway_usage_gap`), shown in the digest and the dashboard's source health, and retried with their whole period: after 6 hours, and a single day or measurement that fails again on a later run then waits a day, doubling to 7 days. A transient failure (a timeout, a 5xx) is not split and is read again at the next run, as is a part the split had no budget or time left to ask. A span that fails all over is one gap, and what was stored for it stays (never replaced by a stand-in or by parts). The read fails when the project list, the invoices or a day's workspace query fail, every project query fails, or a query is refused for auth (HTTP 401/403, "Not Authorized") |
| `cloudflare` | `token_env` | Account-owned token: Account > Billing Read, Account > Account Analytics Read, Zone (all zones) > Analytics Read |
| `expo` | `token_env` | Access token of a robot user with the Viewer role in the one organization. Build dollars are the build cost the API reports for the billing period, split over its builds by published fee less the plan's credit; the fee sets dollars only for a period with no API build cost (`expo_fee_fallback`) |
| `posthog` | `api_key_env` | Personal API key scoped to the one organization, `billing:read` only |
| `langsmith` | `api_key_env` | Service key or PAT of an org member with read access to every workspace and the org billing. LangSmith has no read-only key role. Reads `billing` (the plan), `billing/usage` (the billed meters: on the current plan the "LangChain Standard Units" meters are dollars) and `billing/granular-usage` (counts). Dollars are the billed meters from the plan's first month; a month before it (no dollar meter) takes the card charges to the service posted the next month, split by deployment uptime; with neither, it is counts only and a gap on the run. Each plan month with counts is replaced only from its own billed read (at most 6 earlier months a read, `langsmith_billed_backfill`); until then its stored facts stay |
| `openai` | `admin_key_env` | Read-only admin key (`api.usage.read`, organization read) |
| `anthropic` | `admin_key_env` | Admin API key: usage and cost analytics, and the API key and user lists. The key is not read-only; the connector only reads |
| `openrouter` | `management_key_env` | Management key, read only: API keys, credits, activity and analytics |
| `xai` | `management_key_env` | Team management key (xAI Console, Settings, Management Keys). It reads the key list, usage, prepaid balance and spending limits. xAI has no read-only management key; the connector only reads. The team is read from the key (`GET /auth/management-keys/validation`): no team id to set. A key scoped to an organization fails the read |
| `elevenlabs` | `api_key_env` | API key restricted to User: read (`GET /v1/user/subscription`), every other permission off |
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
npm run highwater -- notion scrub-alerts [--apply]   # one time: rewrite pre-redaction Notion alert rows card-free (without --apply: count only)
npm run highwater -- web                          # GET /livez and /healthz open; push, Slack and public MCP routes check their own credentials; the rest behind the login
```

Until `alerts.live: true` (or `HIGHWATER_LIVE=true`), the run is a DRY-RUN: nothing is posted to Slack or written to Notion, and messages go to the log. A dry-run `collect` still stores spend data and alert state in Postgres. A dry-run `runway` reads its state from Postgres and writes none back. Both apply pending migrations first. Secrets come from the environment only; the config holds their names (see `.env.example`).

Docker: `docker build -t highwater .` then run it with `HIGHWATER_CONFIG` pointing at a mounted config. The collector runs once and exits; schedule it hourly.

### Web login

`npm run highwater -- web` fails closed. With no `web.auth` block it listens on 127.0.0.1 only and answers `/livez`, `/healthz`, the push endpoint of an enabled push source (`claude-code`: `POST /otlp/v1/metrics`) and, with `outputs.personal_review.reviewers` set, `POST /slack/actions`; every other path is 404. With `web.auth`, `/livez` and `/healthz` stay open for health checks, and these routes stay outside the login and check their own credential: push endpoints (each its own ingest key, `Authorization: Bearer`, in `src/receive.ts`), `POST /slack/actions` (Slack's request signature) and, with `web.mcp.enabled`, the public MCP routes listed in [MCP](#mcp) ("Routes outside the login gate"). An old dashboard address answers 301 to the page that replaced it, which is itself behind the login. Every other route goes through one login gate (`src/auth/`):

- OpenID Connect authorization code flow with PKCE (S256), `state` and `nonce` (`/auth/login`, `/auth/callback`, `/auth/logout`). Provider today: `google`.
- The ID token is verified with the provider's published keys (cached): signature, `iss`, `aud`, `exp`, `nonce`. Then `email_verified` must be `true` and the hosted-domain claim (`hd`) must be in `allowed_domains`. The email suffix alone is never trusted, so a personal account with an address at an allowed domain is refused.
- SSO authenticates; `web.auth.authorized_users` authorizes. A signed-in account not on it gets no session and a bare 403 page (its email, nothing else) on every route; the lists are checked on every request, so removing someone ends their session at their next request. `web.auth.authorized_admins` (each also in `authorized_users`) see the admin-only parts; to anyone else those render nothing, and an admin-only route is the same 404 as an unknown path.
- The session is an encrypted cookie (key from `session_secret_env`, at least 32 characters), HttpOnly, Secure, SameSite=Lax, host-only (`__Host-` prefix), expiring after `session_hours` (default 12). The domain rule is checked again on every request.
- Redirect URI to register with the provider: `<web.public_url>/auth/callback`.
- Logs: `auth_login_start`, `auth_login_ok` (email, hd), `auth_denied` (reason: `bad_state`, `bad_nonce`, `invalid_id_token`, `unverified_email`, `wrong_domain`, `token_exchange_failed`, `provider_error`), `auth_logout`, `auth_required`, `auth_session_rejected`. With `web.mcp` on, the MCP's OAuth server adds `mcp_register`, `mcp_authorize`, `mcp_device_authorize`, `mcp_consent`, `mcp_token_issued`, `mcp_refresh`, `mcp_refresh_reuse`, `mcp_revoke` and `mcp_auth_failed` (reason: `no_token`, `unknown_token`, `expired`, `revoked`, `grant_expired`, `grant_idle`, `person_not_authorized`, `wrong_resource`, `wrong_client`, `bad_code`, `pkce_mismatch`). Tokens, codes and secrets are never logged.
- If `web.auth` is set and its env vars are missing, `web` exits with a config error before it listens.

### Marking a charge as company

With `web.review_database_url_env` set (and its env var holding the review login, [deploy.md](deploy.md)), each row of the overview's personal-looking charges has an [X] ("Mark as company"). An admin's click sends `POST /api/charges/<transaction id>/review` with `{"verdict":"business"}`. The review is stored in `charge_review` (who and when) and the held charge is reclassified at once, so the row leaves the list. Every later `collect` and `rederive` applies stored reviews with the config's `reviewed_charges`, so the answer stays.

- Precedence: the config wins. A charge the config's `reviewed_charges` names (any verdict) is decided there; a click on it is refused (409). Stored reviews apply only to charges the config does not name.
- Only admins: anyone else gets the same 404 as an unknown path; no session gets 401.
- Cross-site requests are refused: the `Origin` header must be `web.public_url`'s (403), the body must be `application/json` (415), and the session cookie is SameSite=Lax.
- Logs: `charge_reviewed` (id, verdict, reason, admin), `charge_review_refused` (status, reason), `charge_review_failed`.

### MCP

With `web.mcp.enabled: true` (and `web.auth`, and `MCP_DATABASE_URL` holding the `highwater_mcp` login, [deploy.md](deploy.md)), the web service serves an MCP server for bots at `<web.public_url>/mcp` (Streamable HTTP, stateless). It is its own OAuth 2.1 authorization server: a bot's access belongs to a signed-in, authorized person, and follows that person's access. Off (the default), every route below is 404.

Routes outside the login gate:

| Route | What |
|---|---|
| `POST /mcp` | Tool calls, with `Authorization: Bearer <access token>`. No token or a bad one: 401 with `WWW-Authenticate` naming the metadata URL and `scope="highwater:read"` |
| `GET /.well-known/oauth-protected-resource` (also `…/mcp`) | Protected resource metadata: `resource` is `<web.public_url>/mcp` |
| `GET /.well-known/oauth-authorization-server` | Authorization server metadata |
| `POST /oauth/register` | Dynamic client registration. Redirect URIs: loopback (`http://127.0.0.1:*`, `http://localhost:*`) or an HTTPS host in `web.mcp.redirect_hosts`. Rate-limited and capped per address |
| `POST /oauth/token` | Authorization code (PKCE S256), refresh token (rotated on each use; a reused one revokes the grant) and device code grants |
| `POST /oauth/revoke` | Revoke a token's grant. An unknown token still gets 200 |
| `POST /oauth/device_authorization` | Device grant for a bot without a browser: returns a user code and `/oauth/device` |

Routes behind the login gate:

| Route | What |
|---|---|
| `GET`, `POST /oauth/authorize` | The consent screen (client name shown as unverified, its redirect host, each scope). No scripts, `frame-ancestors 'none'`, a signed nonce |
| `GET`, `POST /oauth/device` | Enter a bot's user code, then the same consent screen |
| `GET /grants`, `POST /grants/revoke` | Your own grants: app, scopes, created, last used, Revoke |
| `POST /grants/admin/revoke`, `POST /grants/admin/revoke-all` | Admins: every grant, Revoke on each, and "Revoke all" (the stop that keeps the MCP on) |

Scopes: `highwater:read` (every read tool, non-admin; the default), `highwater:admin` (admin-only fields and tools) and `highwater:operate` (the operate tools). Admin and operate are offered only when `web.mcp.admin_scope_grantable` is true, only to a current admin, never pre-checked. The admin and operate scopes are checked again on every call against today's `authorized_admins` (`admin_scope_grantable` is not: turning it off stops new admin grants, not existing ones). A grant ends `grant_max_days` after it is created (at code or device-code exchange, shortly after consent), after `idle_grant_days` unused, when its person leaves `authorized_users` (denied while they are off it), or when someone revokes it.

Tools (results carry `as_of`, `fresh`, `truncated` and `basis: "accrued"`; at most `max_rows` rows; errors are a fixed code: `not_found`, `bad_input`, `rate_limited`, `stale_data`, `internal`, `denied_scope`):

| Tool | Scope | What |
|---|---|---|
| `spend_summary` | read | The month's total and each service line, against last month |
| `forecast` | read | The month-end projection, total and per service (this month only) |
| `budget_status` | read | Services with a budget: spend, budget, projection, `will_go_over` |
| `service_spend` | read | One service over a period (`span` or `from`): per-month totals, `provisional`, contributors |
| `subscription_spend` | read (admin adds per-person Claude Code rows) | Seat line items and the Claude Code section |
| `list_alerts` | read (admin adds the card and the unredacted text) | Spend alerts and "paying an account we can't see" alerts, by state |
| `data_freshness` | read | Per connector: last good read, hours ago, newest day (never the error text) |
| `card_transactions` | read (admin adds card, holder, held charges and a merchant filter) | Card charges to services in a date range |
| `personal_charges` | admin | Personal-looking card charges by cardholder |
| `excluded_spend` | admin | The Excluded row and its reasons |
| `request_collect` | operate | Queue a forced read (one connector or all). The next hourly `collect` applies it |
| `acknowledge_alert` | operate | Queue an acknowledge of an alert, recorded as `MCP grant <id>`. The next `collect` applies it |
| `action_status` | operate | The state of a queued request: queued, running, done or failed |

Admin results start with a notice and carry `_meta.highwater.sensitivity = "admin"`. Non-admin results never read admin-only data at all. Every call writes one `mcp_audit` row (free-text arguments only as a length and an HMAC) and one `mcp_call` log line, both with the call's `call_id`. Both record `ran` (the tool ran; an operate tool may have committed) and `delivered`. Their `rows` is always the number of rows the tool produced, even when the client did not get them (an error after the run, or a result over `max_rows`, which the client gets as `internal`). The row is written before the answer leaves, so `delivered` true means the answer was released to the connection, not that the client read it. When the tool ran but the client left first, the answer was cut off, or the fixed 500 went out instead, the outcome is `error` with `ran` true and `delivered` false. A refusal before the run, a tool's own refusal and a per-grant 429 have `ran` false and `delivered` true, unless the client left before the answer (then the outcome is `error` and `delivered` false). The per-address 429 comes before the token check; the global 429 comes after it, so a globally limited request still counts as grant use for idle expiry. Neither writes a row, by design (they are only logged): their `mcp_call` line has only `outcome`, `limit` (`ip` or `global`), `retry_after_s`, `ran` (false) and `delivered` (true). When the release fails after the row is written (the client leaves while the row is written, or the answer's write fails), the server appends a follow-up row for the same call: the same `call_id`, tool, arguments, `ran`, rows and grant, with outcome `error` and `delivered` false. It also logs one `mcp_undelivered` line with the `call_id` and the `stage` (`closed`: the connection closed before the response finished; `replay`, `fixed` or `send`: the held answer's, the fixed 500's or the 429's write failed). The table is append-only, so the first row is never changed: read a call as its rows by `call_id`, and the last row is what the client got. When the row itself cannot be written, the client gets the fixed 500 and only the `mcp_call` line (with `delivered` false) remains. Limits, in this order: `ip_auth_failures_per_minute` per client address (default 60) counts failed authentications only (any token `/mcp` refuses: none, a malformed one, an unknown, expired or revoked one, an idle or expired grant, or a person no longer authorized), with an IPv6 client counted by its /64; each token lookup takes one count before it starts and gives it back when the token checks out, so a burst of bad tokens cannot run more lookups than the limit and a valid token never counts; an address over it gets 429 before any token lookup (a request that arrives while lookups from its address are in flight waits for them instead); an off-boarded person's bot that keeps polling counts against a shared address; `global_requests_per_minute` for `/mcp`, requests with a valid token only, checked after the token check; `requests_per_minute` per grant; per-address limits on the OAuth endpoints. An address over its failure limit is refused for valid tokens too, until the count refills, because the token is not looked up. 429 carries `Retry-After`. The log events are under "Logs" in [deploy.md](deploy.md#logs).

## Develop

```sh
npm run verify      # typecheck, leak check, tests, build, smoke
TEST_DATABASE_URL=postgres://... npm test   # also runs the end-to-end tests on a real Postgres
```

Fixtures are synthetic. `npm run leak-check` fails on anything shaped like a real Slack id, cloud account number, Notion id, token or email address.
