# Deploying highwater

highwater is one image with several commands. A deployment has three parts:

| Part | Command | How it runs |
|---|---|---|
| Collector | `collect` | Once an hour (cron), runs once and exits. Migrates the database first |
| Web | `web` | Long-running. `/livez` (200 when the process is up and the database answers `select 1`, else 503) and `/healthz` (200 when there is at least one enabled source that collects and each has a good read within its allowed lag; 503 otherwise, and when the database cannot be read. Push sources such as `claude-code` do not count, so a config with only push sources enabled gets 503) stay open. Also outside sign-in, each with its own check: push endpoints (ingest key), `/slack/actions` (Slack signature) and, with `web.mcp.enabled`, `/mcp` (bearer token), the OAuth metadata and `/oauth/register`, `/oauth/token`, `/oauth/revoke` and `/oauth/device_authorization` ([reference.md](reference.md#mcp)). Everything else is behind sign-in, including `/oauth/authorize`, `/oauth/device` and `/grants` |
| Database | | Postgres 16 or later |

Optional: `runway` (the AI key runway monitor) on its own schedule.

## Your config, outside the image

The image holds no company config. Give it yours in one of two ways:

- **Mount it** and point `HIGHWATER_CONFIG` at it:
  ```sh
  docker run --rm --env-file .env -v /srv/highwater:/config:ro -e HIGHWATER_CONFIG=/config/highwater.yaml highwater collect
  ```
- **Bake it** into your own image on top of this one (a private repository holds the config; this repository holds the code):
  ```dockerfile
  FROM ghcr.io/<you>/highwater:<version> AS engine   # or build this repository at a pinned commit
  FROM node:22-slim
  WORKDIR /app
  ENV NODE_ENV=production HIGHWATER_CONFIG=/app/config/highwater.yaml
  COPY --from=engine /app/dist ./dist
  COPY config/highwater.yaml ./config/highwater.yaml
  RUN node dist/highwater.mjs config check --no-env   # fail the build on a bad config
  USER node
  ENTRYPOINT ["node", "dist/highwater.mjs"]
  CMD ["collect"]
  ```
  Copy all of `dist`: `dist/chart` holds the digest chart's renderer (resvg-wasm, MPL-2.0) and fonts (Inter, OFL-1.1), with their licenses (`resvg-LICENSE.txt`, `Inter-LICENSE.txt`) and a `NOTICE.txt` that says where the renderer's source is.

Secrets are environment variables. The config names them (`token_env: BREX_TOKEN`); it never holds a value.

## Database logins

Use one login per role, so each service can do only what it needs:

- **Collector**: owner of the schema (runs migrations, writes facts and alerts).
- **Web**: read-only.
  ```sql
  create role highwater_ro login password '<generate>';
  grant connect on database <db> to highwater_ro;
  grant usage on schema public to highwater_ro;
  grant select on all tables in schema public to highwater_ro;
  alter default privileges in schema public grant select on tables to highwater_ro;
  -- The MCP tables hold token hashes, grants and the audit log: the read-only login must not read them.
  revoke all on mcp_client, mcp_auth_code, mcp_device_code, mcp_grant, mcp_token, mcp_audit, mcp_action_request from highwater_ro;
  ```
  Migration 016 creates the `mcp_*` tables and revokes them from `highwater_ro`. `grant select on all tables` gives them back, so run the `revoke` line every time you run that grant (leave it out only on a database the collector has not migrated to 016 yet, where the tables do not exist).
- **Push ingest** (only if you use a push source such as `claude-code`): `OTLP_DATABASE_URL` on the web service, plus `HIGHWATER_OTLP_KEY` (the bearer key senders use). Row-level security keeps this login to its own connector's rows. Run after the collector has migrated:
  ```sql
  create role highwater_push login password '<generate>';
  grant connect on database <db> to highwater_push;
  grant usage on schema public to highwater_push;
  grant select, insert, update on raw_record, push_state, reported_usage to highwater_push;
  -- Row-level security: the push login sees and writes its own connector's rows only. Everyone else as before.
  alter table raw_record enable row level security;      create policy everyone on raw_record using (true) with check (true);
  alter table push_state enable row level security;      create policy everyone on push_state using (true) with check (true);
  alter table reported_usage enable row level security;  create policy everyone on reported_usage using (true) with check (true);
  create policy push_only on raw_record as restrictive to highwater_push using (connector = 'claude-code') with check (connector = 'claude-code');
  create policy push_only on push_state as restrictive to highwater_push using (connector = 'claude-code') with check (connector = 'claude-code');
  create policy push_only on reported_usage as restrictive to highwater_push using (connector = 'claude-code') with check (connector = 'claude-code');
  ```
- **Reviews** (optional: the dashboard's "Mark as company" [X] on personal-looking charges): name an env var in `web.review_database_url_env` and set it on the web service. This login can only store reviews and reclassify the held charge reviewed. Without it there is no [X] and no review endpoint. Run after the collector has migrated:
  ```sql
  create role highwater_review login password '<generate>';
  grant connect on database <db> to highwater_review;
  grant usage on schema public to highwater_review;
  grant select, insert, update on charge_review to highwater_review;
  grant select, update (disposition, reason, detail) on held_charge to highwater_review;
  -- The finance reviewers' digest buttons (outputs.personal_review): "Looks fine" and "Follow up".
  grant select, insert, update on flag_review to highwater_review;
  -- The month-end page's "Always accrue" switch (admins only).
  grant select, insert, update, delete on always_accrue to highwater_review;
  -- The month-end page's "Prepaid" switch (admins only).
  grant select, insert, update, delete on prepaid_credits to highwater_review;
  ```
- **MCP** (optional: `/mcp` and its OAuth server for bots, `web.mcp.enabled`; [reference.md](reference.md#mcp)): `MCP_DATABASE_URL` on the web service. This login can only write the `mcp_*` tables (clients, codes, grants, tokens, the audit log, operate requests). It has no rights on spend or alert tables: tools read spend data through the read-only login. Run after the collector has migrated (016 creates the tables):
  ```sql
  create role highwater_mcp login password '<generate>';
  grant connect on database <db> to highwater_mcp;
  grant usage on schema public to highwater_mcp;
  grant select, insert, update on mcp_client, mcp_auth_code, mcp_device_code, mcp_grant, mcp_token, mcp_action_request to highwater_mcp;
  -- The audit log is append-only: insert only (no select, update or delete).
  grant insert on mcp_audit to highwater_mcp;
  grant usage on sequence mcp_grant_id_seq, mcp_audit_id_seq, mcp_action_request_id_seq to highwater_mcp;
  ```
  Before you set `web.mcp.enabled: true`, check as `highwater_ro`: `select 1 from mcp_token limit 1`, and the same for `mcp_audit` and `mcp_action_request`, must each fail with a permission error. If any succeeds, stop: run the `revoke` line above and check again. Then check as the schema owner: `select has_table_privilege('highwater_mcp', 'mcp_audit', 'UPDATE'), has_table_privilege('highwater_mcp', 'mcp_audit', 'DELETE')` must return `false, false`. If either is true, run `revoke update, delete on mcp_audit from highwater_mcp` and check again. The collector, as the schema owner, deletes old `mcp_*` rows; `highwater_mcp` never deletes. Because the audit log is append-only, a call whose answer fails to reach the connection after its row is written gets a second row, never a changed one: the same `call_id`, `delivered` false, outcome `error` (see `mcp_undelivered` under [Logs](#logs)). Read a call as its rows by `call_id`; the last row is what the client got.

## Finance reviewers' digest of personal-looking charges

`outputs.personal_review.reviewers` lists finance reviewers by email. Each morning (at `outputs.digest.time`, on the first collect after it) the bot sends each of them a private Slack DM with the personal-looking card charges no reviewer has decided on yet, each with a **Looks fine** and a **Follow up** button. A Brex charge also has an **Open in Brex** link to its expense in the Brex dashboard (the Expenses API's `dashboard_url`, found by the same match as receipts: same posted day, card and amount), to paste to the cardholder and to add a memo or category in Brex later; it needs the Brex token's `expenses.card.readonly`, and a charge Brex has no single expense for gets no link. It is sent only on a day with a charge it has not listed before. Names, cards and merchants go to these DMs only: never to a channel, Notion or the log.

A reviewer's Slack user is `people.<id>.slack_id` when a person in the config lists that email, else Slack's `users.lookupByEmail`. That `slack_id` must be one Slack user id (U or W, then letters and digits), and the DM must be one-to-one: anything else Slack opens is refused and logged. With `web.auth`, each reviewer must also be in `web.auth.authorized_admins`.

The Slack app needs:

- Bot token scopes `chat:write`, `im:write` and `users:read.email`, besides any it has. Reinstall the app to the workspace after adding them; the bot token stays the same. `outputs.slack.bot_token_env` names it, on the collector and the web service.
- Interactivity on, with the request URL `<web.public_url>/slack/actions`. Behind Cloudflare, that path must not be bot-challenged (as `/otlp/`).
- The app's signing secret on the web service, in the env var `outputs.personal_review.signing_secret_env` names (default `SLACK_SIGNING_SECRET`). A request without a valid signature, or more than five minutes old, is answered 401.
- The review login (`web.review_database_url_env`, above) with its `flag_review` grant: a decision is stored through it.

Slack gets its answer to a click at once; the decision is made after, and a reply that fails after the decision is stored is logged. A decision is stored in `flag_review` and the charge is not listed again. **Follow up** also replies, in the DM, with a message to copy and send to the cardholder. Neither changes how the charge is counted: **Mark as company** on the dashboard does that.


The web service runs `node dist/schema-check.mjs` before it starts: it waits until the collector has applied every migration in the image.

## Sign-in

Set `web.auth` before the web service gets a public address. Without it, `web` listens on 127.0.0.1 and answers only the health checks. Register `<web.public_url>/auth/callback` as the redirect URI with your OpenID Connect provider, and set the client id, client secret and session secret env vars that `web.auth` names. Details: "Web login" in [reference.md](reference.md).

## Going live

Alerts start in dry run: every message goes to the log as `message_not_sent`. When the dry-run messages look right, set `alerts.live: true` (or `HIGHWATER_LIVE=true` on the collector). The first live run posts one summary of the alerts already open instead of one post each.

## Monitoring

- Point an uptime checker at `/healthz` on the web service: it fails when data is stale.
- Set `outputs.heartbeat.url_env` to a heartbeat URL (Better Stack, Healthchecks.io and similar): the collector pings it after each good live run. A run whose digest went without its chart, or may not have posted, is not good.
- Every service logs one JSON object per line. The events are listed under "Logs" below.

## Credentials and minimum scopes

Give each connector the narrowest read-only access its vendor offers. The config names the env var; the value lives in your secret store. This table covers the common ones; every connector is in [reference.md](reference.md#credentials-and-minimum-scopes).

| Connector | Minimum access |
|---|---|
| `github` | A GitHub App installed on the organization with Organization > Administration (read), or a fine-grained token of a bot account with the same |
| `aws-cost-explorer` | An IAM user or role allowed `ce:GetCostAndUsage` only |
| `depot` | An organization API token (Depot has no read-only scope; rotate it) |
| `brex` | A user token with `cards.readonly`, `transactions.card.readonly`, `users.readonly`, `expenses.card.readonly` |
| `ramp` (experimental) | A Ramp developer app (client credentials) with scopes `transactions:read`, `cards:read`, `users:read`; `RAMP_BASE_URL=https://demo-api.ramp.com` for the sandbox |
| `plaid` (experimental) | `PLAID_CLIENT_ID` and `PLAID_SECRET` for the Transactions product, `PLAID_ENV` (`sandbox` or `production`), and `PLAID_ACCESS_TOKENS`: one access token per linked Item, comma-separated |
| `mercury` (experimental) | A Mercury Read Only API token (with its `secret-token:` prefix) |
| `billing-mail` | An internal OAuth client and refresh token for the billing mailbox, scope `gmail.readonly` |
| `openai`, `anthropic`, `openrouter`, `xai`, `elevenlabs` | The vendor's admin or management key (read usage and keys) |
| Slack output | An incoming webhook per channel. For the digest chart (`outputs.digest.chart`): a bot token (`outputs.slack.bot_token_env`) with `files:write`, `channels:read` and `groups:read`, and the bot a member of the channel |
| Notion output | An internal integration shared only with the spend page and the databases in it (alerts, and the runway's daily history if `history_database_id` is set). A database created inside the shared page inherits the share |

## Railway (one worked example)

1. Create a project with a Postgres service.
2. **Collector**: a service from your repository (or this one plus your config), Dockerfile build, cron schedule `5 * * * *`, start command `node dist/highwater.mjs collect`, pre-deploy command `node dist/highwater.mjs migrate`, restart policy "never". Variables: `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `HIGHWATER_CONFIG`, and each connector's token.
3. **Web**: another service from the same source, start command `node dist/highwater.mjs web`, pre-deploy command `node dist/schema-check.mjs`, health check path `/livez`. Variables: `DATABASE_URL` (the read-only login), the sign-in variables. Railway sets `PORT`.
4. Add the custom domain to the web service only after sign-in works on its Railway domain.
5. Optional, behind Cloudflare: Railway answers anyone who connects to the service directly, so lock it to Cloudflare. Add a Cloudflare request header transform rule that sets `X-Origin-Auth` to a secret on every request to the web's hostname, and set `HIGHWATER_CLOUDFLARE_SECRET` to the same secret on the web service. Set `HIGHWATER_CLOUDFLARE=log` first and watch for `web_origin_refused` lines: requests through Cloudflare must log none. Then set `HIGHWATER_CLOUDFLARE=1`: a request without the header gets 403. The health check path (`/livez`) and `/healthz` stay open. If Claude Code pushes usage (`/otlp/v1/metrics`), keep Cloudflare's bot challenges off that path: on a Pro or higher zone, a WAF custom rule with the Skip action for Super Bot Fight Mode on `starts_with(http.request.uri.path, "/otlp/")`; on a Free zone, turn Bot Fight Mode off (no rule can skip it). README "Access control" has the details.

Railway config-as-code files for both services:

```json
{
  "$schema": "https://railway.com/railway.schema.json",
  "build": { "builder": "DOCKERFILE", "dockerfilePath": "Dockerfile" },
  "deploy": { "cronSchedule": "5 * * * *", "startCommand": "node dist/highwater.mjs collect", "preDeployCommand": ["node dist/highwater.mjs migrate"], "restartPolicyType": "NEVER" }
}
```

```json
{
  "$schema": "https://railway.com/railway.schema.json",
  "build": { "builder": "DOCKERFILE", "dockerfilePath": "Dockerfile" },
  "deploy": {
    "startCommand": "node dist/highwater.mjs web",
    "preDeployCommand": ["node dist/schema-check.mjs"],
    "healthcheckPath": "/livez",
    "restartPolicyType": "ON_FAILURE"
  }
}
```

## Backups

Back up the database the way your platform offers, and test a restore into a scratch database: compare `count(*)` and `sum(net_amount)` of `spend_fact` and the newest `schema_migrations` version with the live database.

## Logs

Every service logs one JSON object per line. Search for `"event":"<name>"` in your log tool. Secret values are never logged.

| Event | When | Key fields |
|---|---|---|
| `run_start` | Start of `collect` and `runway` | `cmd`, `live`, `live_source`, `connectors_enabled`, `outputs`, `notion`, `heartbeat` |
| `migrated` | After migrations run (`migrate`, `collect`, `runway`) | `applied`, `ms` |
| `source_read` / `source_failed` | Each connector read in `collect` | `connector`, `from`, `to`, `backfill`, `inserted`, `updated`, `revised`, `removed`, `rejected`, `unreadable`, `duration_ms`; `error`, `name`, `code` on failure |
| `fetch_closed_clipped` / `refetch_before_closed` | A read would have started before the source's `closed_before`: it starts at that date instead / a `--refetch-from` starts before it, and replaces those stored days | `connector`, `from` (the day it would have started, or starts), `closed_before` |
| `gap_retry_closed` | A failed span waiting to be read again is wholly before `closed_before`: it is dropped | `connector`, `from`, `to`, `what`, `closed_before` |
| `openai_spend_limit_unreadable` | The runway read could not read an OpenAI org or project spend limit (401 or 403: the admin key lacks the scope). That limit watch is skipped; the key watches still come | `scope` (`organization` or `project`), `status` |
| `<vendor>_read` | Inside each connector read (`github_month_read`, `aws_read`, `brex_read`, `ramp_read`, `plaid_read`, `mercury_read`, `depot_read`, `billing_mail_read`, `openai_read`, `openrouter_read`, `xai_read`, `elevenlabs_read`) | counts, `invalid_amounts`, `ms` |
| `connector_experimental` | `collect` is about to read a connector that is experimental (`describe.experimental`); not for one `--only` leaves out, one not due, or one whose credentials are missing (it is not read); once per read | `connector`, `type`, `note` |
| `openrouter_members_unavailable` | The runway read could not list the OpenRouter organization members (not an organization, or the key has no member access): keys get no owner from their creator, the read goes on | `error`; `message`, `code`, `stack` for an unexpected error |
| `openrouter_members_skipped` | OpenRouter member rows with no string or numeric id were skipped; the read goes on | `rows` |
| `openrouter_members_truncated` | The OpenRouter member list ended short of the API's `total_count` | `members`, `total_count` |
| `openrouter_key_owner_unresolved` | Once per runway read: OpenRouter keys whose creator could not be named and that have no other owner | `keys`, `reason` (`creator not in the member list`, `member list unavailable`), `refs` (12-character key hash prefixes) |
| `ai_keys_provider_failed` | The digest's AI keys line could not read one provider (its key env var not set, or a failed read): the line names it as not read | `platform`, `error`; `message`, `code`, `stack` for an unexpected error |
| `ramp_token_refreshed` | A Ramp request answered 401 mid-read; one new token is fetched, then the read goes on (a second 401 fails it) | `status`, `path` |
| `ramp_declines_skipped` | A Ramp read with `declines: false`: declines are not read | `reason` |
| `ramp_settled_without_date` / `ramp_decline_time_unknown` / `ramp_swipe_time_unknown` | A Ramp transaction that cannot be dated: not stored, counted as unreadable (the read removes nothing) | `count`, `ids` |
| `ramp_declined_refunds` | A Ramp declined refund or credit (negative declined amount): stored, never a declined payment | `count`, `ids` |
| `plaid_item_read` | Each Plaid Item synced in a Plaid read (Items are named by index, never by token) | `connector`, `item`, `pages`, `transactions`, `update_status`, `ms` |
| `plaid_item_failed` | One Plaid Item failed alone (it needs re-login: Plaid Link update mode); the other Items are read, and the read removes nothing stored | `connector`, `item`, `items`, `error`, `name`, `code`, `note`, `ms` |
| `plaid_unknown_account` | Plaid transactions on an account Plaid did not list: not read as card charges | `connector`, `transactions`, `note` |
| `mercury_users_unreadable` | Mercury users could not be read (HTTP 403, 404 or 5xx): cardholders come from `card_owners` only | `status`, `reason`, `ms` |
| `page_cap_hit` | A paged vendor list passed its page cap: the read fails so a partial read is not stored (Ramp transactions: raise `transaction_pages_per_day`; Brex and Mercury transaction caps grow with the days read) | `source`, `what`, `pages`, `items` or `option` |
| `http_retry` | Before each retry of a vendor, Slack or Notion request (429, 5xx, network error) | `source`, `path` (a Slack post names the channel, never the webhook), `status`, `attempt`, `wait_ms` |
| `window_zeroing_skipped` | A read was not complete (unreadable rows, or refused facts): stored facts in its window are kept, not zeroed | `connector`, `window`, `reason`, `unreadable` or `rejected` |
| `facts_written` | Each batch of spend facts stored | `connector`, `rows`, `inserted`, `updated`, `revised`, `removed`, `outcome` (commit or rollback) |
| `alert_transition` | An alert changes state or sends a notice | `id`, `key`, `from`, `to`, `notice`, `reason` |
| `go_live_decision` / `go_live_preview` / `go_live_posted` / `go_live_post_failed` | Each run until the first live run has posted its go-live summary: how many open alerts the summary covers; a dry run logs the summary (`message_not_sent`) as a preview | `live`, `quiet`, `open`, `channels`, `error` |
| `delivery_markers_cleared` | An alert's close is stored: which channels got its notices is forgotten, so the same key can post again | `id`, `key`, `markers` |
| `db_pool_error` | An idle database connection dropped (logged, not a crash) | `name`, `code` |
| `alert_post_failed` / `alert_not_sent` | A notice did not reach every channel, or a live run has no channel for it | `alert`, `notice`, `failed` or `reason` |
| `alert_not_posted` | A notice that goes to the digest only (CLOSED, week over week, new spender) | `alert`, `notice`, `reason` (`digest only`) |
| `slack_post` | Each Slack post, after its retries | `channel`, `ok`, `status`, `ms` |
| `digest_chart` / `digest_chart_skipped` | The digest chart was drawn; or the digest goes as text: no bot token (`no bot token: posted as text`) or the chart could not be drawn (`chart failed: posted as text`) | `channel`, `from`, `to`, `series`, `bytes`, `ms`; `reason`, and on failure `error`, `name`, `code`, `message`, `stack` |
| `slack_upload` | Each digest chart upload. `files.completeUploadExternal` is sent once, never retried | `channel`, `ok`, `bytes`, `ms`; on failure `status`, `reason`, `error` (Slack's error code), `code` (network code), `maybe_delivered` (no answer from Slack: it may have posted) |
| `digest_chart_failed` | The chart upload failed | `error`, `fallback` (`text`: Slack refused it, the text is posted instead; `none`: no answer, nothing more is sent), `reason` |
| `digest_posted` / `digest_post_failed` / `digest_post_unsure` / `digest_not_sent` | The day's digest went out (`chart_failed`: as text in the chart's place, counted as a failed post); it did not (tried again next run); it may have (marked done for the day, counted as a failed post); there is no `alerts.default_route` | `channels`, `chart`, `chart_failed`; `error`; `channels`, `error`; `reason` |
| `digest_lines_failed` | The digest's extra lines (the AI keys line) failed as a whole: the digest goes without them | `error`; `message`, `code`, `stack` for an unexpected error |
| `notion_scrub_row` / `notion_scrub_done` | `notion scrub-alerts`: each card alert (by id, never its key), then the totals | `id`, `check`, `pages`, `apply`; `apply`, `rows`, `pages`, `rewritten` |
| `message_not_sent` / `dry_run_message` | A message a live run would post (`collect` / `runway`) | the message |
| `collect_done` / `runway_done` | End of a run | `good` (false when a due source failed and is stale, a source answers but its data stopped, a source failed on highwater's side (env var, storage, derive), or a post failed; a digest that went without its chart, or may not have posted, is a failed post), `heartbeat`; `collect_done` adds `exitCode` (0 when good, and also when the only fault is stale sources that had a good read before and every notice had a channel), `live`, per-source results and alert counts |
| `schema_pending` / `schema_checked` | Web pre-deploy schema check | `pending`; `current` |
| `push_endpoint` / `push_disabled` / `push_request` | A push source's endpoint at web start (or why it is off: env vars not set); each push it gets | `connector`, `path`; `status`, `outcome` (stored, duplicate, unauthorized, rate_limited, too_large, not_accepted, bad_request, store_failed), counts, `ms` (never the key, never a person); with `HIGHWATER_CLOUDFLARE` on, a refusal (4xx) adds `ip`, the client address |
| `web_origin_refused` | `HIGHWATER_CLOUDFLARE` is `1` or `log` and a request (not `/livez` or `/healthz`) has no `X-Origin-Auth` or a wrong one: 403 under `1`, served under `log` | `mode` (enforce or log), `would_block`, `reason` (no_header, wrong_header), `method`, `path`, `ip` (the socket peer), `user_agent` (never the secret or the header sent) |
| `cloudflare_ignored` | `HIGHWATER_CLOUDFLARE` is set in local mode, which does not read it | `reason` |
| `claude_code_derived` / `reported_written` | Claude Code pushes summed (each push; rederive) | `pushes`, `rows`, `people` (a count), `models` |
| `web_claude_code` / `claude_code_over_billed` | The Claude Team page's Claude Code section; reported cost above the billed extra usage | `reported`, `billed`, `unattributed`, `admin`; `over` |
| `web_listening` | The web service listens. `mcp` is true when `/mcp` and its OAuth routes are served | `port`, `host`, `auth`, `cloudflare`, `pushes`, `reviews`, `slack_actions`, `mcp` |
| `mcp_disabled` | `web.mcp.enabled` is true but the MCP is off. From the CLI only local mode logs it: without `web.auth`, config loading refuses `web.mcp.enabled`, and without `MCP_DATABASE_URL`, `web` exits before it listens | `reason` (`no web.auth`, `local mode`, `no MCP wiring (MCP_DATABASE_URL)`) |
| `mcp_call` | Each `/mcp` tool call, and each 429 (per-address limit on failed authentications: before the token check; global limit: after it; neither writes an `mcp_audit` row; a per-grant 429 is audited like a call) | `tool`, `outcome` (ok, denied_scope, rate_limited, bad_input, error), `code`, `rows` (the rows the tool produced), `admin`, `ran` (the tool ran), `delivered` (the answer was released to the connection), `ms`, `grant_id`, `client_id`, the person as domain and short hash, `args` (argument names only, never values), `call_id` (the `mcp_audit.call_id` of its row); a per-address or global 429 has only `outcome`, `limit` (`ip` or `global`), `retry_after_s`, `ran` (false) and `delivered` (true) |
| `mcp_admin_call` | A tool ran with the admin or operate flag. Alert on it while `admin_scope_grantable` is false | `tool`, `grant_id`, `admin`, `operate`, the person as domain and short hash |
| `mcp_auth_failed` | A token, code or refresh was refused. Alert on more than 20 in 10 minutes | `reason` (no_token, unknown_token, expired, revoked, grant_expired, grant_idle, person_not_authorized, wrong_resource, wrong_client, bad_code, pkce_mismatch), `path` or `client_id`; on `/mcp`, `grant_id` when the token's grant was found; on the token endpoint, `grant_type` (never `grant_id`, even for a refresh) |
| `mcp_tool_failed` / `mcp_request_failed` | A tool threw (the caller gets the fixed code `internal`); a `/mcp` request failed outside a tool (500) | `mcp_tool_failed`: `tool`, `grant_id`, `stage` (`run`, `post_run`, or `row_cap`: the tool returned more than `max_rows` rows, logged with `rows` and `max_rows`; no `stage` for a failure before the run), `error`, `name`, `code`. `mcp_request_failed`: `stage` (`principal`: the token lookup failed, no `grant_id`; `serve`, `audit`, `close_transport`, `close_server`), `grant_id`, `error`, `name`, `code` |
| `mcp_audit_failed` | The audit row of a tool call (or its follow-up row) could not be written (the caller gets the fixed code `internal`) | `tool`, `outcome`, `grant_id`, `call_id`, `stage` (`follow_up`, only for a follow-up row), `error`, `name`, `code` |
| `mcp_undelivered` | A tool call's answer failed to reach the connection after its audit row was written; a follow-up `mcp_audit` row with the same `call_id` and `delivered` false is appended | `tool`, `outcome` (error), `code` (internal), `ran`, `delivered` (false), `stage` (closed, replay, fixed, send), `grant_id`, `client_id`, `call_id` |
| `mcp_freshness_failed` | A tool's freshness could not be read; the result still goes out, marked not fresh with no `as_of` | `tool`, `grant_id`, `error`, `name`, `code` |
| `mcp_register` | A client registered at `/oauth/register` | `client_id`, `auth_method`, `grant_types`, `redirect_hosts` (never the name the client gave) |
| `mcp_authorize` | `/oauth/authorize` showed the consent screen, or refused the request | `client_id`, `outcome` (consent, or the OAuth error), `scopes`, the person as domain and short hash |
| `mcp_device_authorize` | A headless client got a device code and user code | `client_id`, `scopes` |
| `mcp_consent` | The consent form was posted (`flow: device` on `/oauth/device`) | `client_id`, `outcome` (approved, denied, bad_nonce, invalid_scope, stale, or the OAuth error), `scopes`, `detail`, the person as domain and short hash |
| `mcp_token_issued` | A code or an approved device code was exchanged for the first tokens: a grant starts | `grant_type`, `grant_id`, `client_id`, `scopes`, the person as domain and short hash |
| `mcp_refresh` | A refresh token was used and rotated | `grant_id`, `client_id`, the person as domain and short hash |
| `mcp_refresh_reuse` | A used refresh token came back: the grant is revoked. Alert on every one | `grant_id`, `client_id` |
| `mcp_revoke` | A grant was revoked: by its app (`/oauth/revoke`), by its person or an admin on `/grants`, or "Revoke all"; or a revoke on `/grants` was refused | `grant_id` (`all` for "Revoke all"), `reason` (client, user, admin), `outcome` (revoked, not_found), `detail`, `nonce` (why the nonce did not open, with `detail: bad_nonce`), `count`, the person as domain and short hash |
| `mcp_rate_limited` | An OAuth endpoint refused a request over its per-address limit, or a registration over the per-address client cap (429) | `endpoint`, `retry_after_s`; the client cap logs `endpoint: register_cap` with no `retry_after_s` (its 429 sends `Retry-After: 3600`) |
| `mcp_oauth_error` / `mcp_grants_error` | An OAuth endpoint or the `/grants` page failed (500) | `endpoint` (OAuth only), `after_headers` (true when the failure came after the headers were sent; OAuth only), `error`, `name`, `code` |
| `mcp_action_applied` | `collect` applied a queued operate request (`request_collect`, `acknowledge_alert`) after its own collect, or failed one it will not apply | `id`, `action` (collect, acknowledge), `result` (acknowledged, not_applicable, collected, collect_failed, collect_error, error, `grant_ended`: the request's grant was revoked, expired, went idle or would be refused today; `stale`: the request was stranded in running) |
| `mcp_cleanup` | Each `collect`: old `mcp_*` rows deleted | counts: `auth_codes`, `device_codes`, `tokens`, `grants`, `action_requests`, `clients`, `audit` |
| `mcp_housekeeping_failed` | MCP housekeeping after `collect` (queued requests, cleanup, `mcp_daily`) failed; the collect and its exit code stand | `error`; `message`, `code`, `stack` for an unexpected error |
| `mcp_housekeeping_stage_failed` | One MCP housekeeping stage after `collect` failed; the next stage still runs | `stage` (actions, cleanup, daily), `code` (a SQLSTATE, else `error`) |
| `mcp_daily` | The first `collect` of each day: MCP use in the last 24 hours (counts only) | `day`, `calls` (per tool), `denied`, `rate_limited`, `active_grants`, `admin_calls`, `action_requests`; `calls`, `rate_limited` and `admin_calls` count distinct calls (`call_id`), so a call's follow-up `mcp_audit` row is not counted twice |

