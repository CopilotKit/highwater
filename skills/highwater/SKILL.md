---
name: highwater
description: 'Answers vendor spend and cost questions from a highwater MCP server: totals, one service over time, budgets, the month-end forecast, spend alerts, card charges, data freshness. Use when: "what did we spend on", "cloud cost", "AI API cost", "over budget", "spend forecast", "spend alerts", "is highwater fresh", or any mention of highwater.'
---

# highwater

highwater reads what an organization pays its vendors (clouds, AI APIs, SaaS bills, card charges) every hour. A highwater server with `web.mcp.enabled: true` serves an MCP server at `<public_url>/mcp`. This skill tells an agent how to connect to it and read its answers. It works with any highwater deployment.

## Connect

1. Get the server URL. Use the URL the person gives you, or the `HIGHWATER_MCP_URL` environment variable. It ends in `/mcp`, for example `https://highwater.example.com/mcp`. If you have neither, ask for it.
2. Check whether a `highwater` MCP server is already configured and signed in. If its tools are listed, go to "Answer a question".
3. Add the server as a Streamable HTTP server named `highwater`:
   - Claude Code: `claude mcp add --transport http --scope user highwater "$HIGHWATER_MCP_URL"`, or in a project `.mcp.json`:

     ```json
     {
       "mcpServers": {
         "highwater": { "type": "http", "url": "${HIGHWATER_MCP_URL}" }
       }
     }
     ```

   - Codex CLI: `codex mcp add highwater --url "$HIGHWATER_MCP_URL"`.
   - Another client: give it the URL. Any MCP client that supports OAuth 2.1 for remote servers works.
4. Sign in. In Claude Code, run `/mcp`, pick `highwater` and authenticate. In Codex, run `codex mcp login highwater`. The client keeps and refreshes the token.
   - The client reads the 401 challenge and the OAuth metadata, registers itself, and opens the browser (authorization code with PKCE S256).
   - The person signs in to the highwater dashboard, then approves a consent screen. It shows the app name (marked unverified), its redirect host and each scope.
   - The person must be in the deployment's `authorized_users`. If not, the sign-in is refused. Stop and tell them to ask a highwater admin. Do not retry.
5. A bot without a browser uses the device grant:
   1. Register a client at `POST /oauth/register` with `grant_types` that include `urn:ietf:params:oauth:grant-type:device_code`.
   2. `POST /oauth/device_authorization` with `client_id`, `scope` (for example `highwater:read`) and `resource` set to the exact `/mcp` URL.
   3. Show the returned user code to the person. They open `/oauth/device` on the server, sign in, enter the code and approve.
   4. Poll `POST /oauth/token` with the device code at the returned `interval`.

People see and revoke their grants at `/grants` on the server.

## Scopes

| Scope | Gives | Who can get it |
|---|---|---|
| `highwater:read` | Every read tool, without admin-only data. The default | Anyone in `authorized_users` |
| `highwater:admin` | Admin-only tools and fields | A current admin, only when the server sets `web.mcp.admin_scope_grantable` |
| `highwater:operate` | The operate tools (queue actions) | Same as admin |

Admin and operate are never pre-checked on the consent screen. They are checked again on every call against the current admin list. Ask for them only when the person needs an admin or operate tool.

## Tools

Months are `YYYY-MM`. Days are `YYYY-MM-DD` in the deployment's time zone. Arguments in brackets are optional.

| Tool | Scope | Arguments | Returns |
|---|---|---|---|
| `spend_summary` | read | [`month`] | The month's total against the previous month, and each service's spend, change, budget use and status |
| `forecast` | read | [`month`] | The month-end projection, total and per service. The current month only; any other month has none |
| `budget_status` | read | [`month`] | Each service with a budget: spend to date, budget, share used, status, projection, `will_go_over` |
| `service_spend` | read | `service`, [`month`], [`span`] or [`from`] | One service (id or name): per-month totals, month to date, last month, line items. `span` is 1, 3, 6 or 12 months ending at `month`. `from` runs through `month`, at most 24 months. Do not send both |
| `subscription_spend` | read | [`month`] | Services with seat or plan line items (a line-item count, not a seat count), and Claude Code reported cost by model against billed extra usage. An admin token adds per-person rows |
| `list_alerts` | read | [`state`], [`level_min`], [`since`] | Spend alerts and "paying an account we can't see" alerts. `state` is `open` (default), `acknowledged` or `closed`. `level_min` is 0 ok, 1 warn, 2 urgent, 3 critical. An admin token adds the card and unredacted text |
| `data_freshness` | read | none | Per source: whether its last good read is within its allowed lag, when it was, hours since, newest day held |
| `card_transactions` | read | `from`, `to`, [`service`], [`amount_min`], [`amount_max`], [`include`], [`merchant`] | Card charges to services between two days, newest first. `include` (`card`, `holder`, `excluded`, `unclassified`) and `merchant` apply to an admin token only; others are ignored |
| `personal_charges` | admin | [`month`], [`holder`] | Personal-looking card charges, by cardholder |
| `excluded_spend` | admin | [`month`] | Spend kept out of every total, by reason, with its accounts or merchants |
| `request_collect` | operate | [`connector`] | Queues a forced read of one enabled connector, or all. Returns a request id |
| `acknowledge_alert` | operate | `alert_id` | Queues an acknowledge of a spend alert (id from `list_alerts`). Returns a request id |
| `action_status` | operate | `id` | The state of a request this grant made: queued, running, done or failed |

Operate actions apply at the next hourly collector run, not at once. Check them with `action_status`.

Every result carries `as_of`, `fresh`, `truncated` and `basis: "accrued"`. A result holds at most `max_rows` rows (500 by default). An admin result starts with a notice and has `_meta.highwater.sensitivity = "admin"`.

## Answer a question

1. Pick the tool from the table. Use `spend_summary` first if you need a service id or name.
2. State the dollars as highwater gives them. They are what each vendor reports, in USD. Never compute dollars from tokens times a price list. If highwater has no dollar figure for something, say so.
3. Amounts are accrued: spend counts on the day it happened. They are not invoices. Recent days can still change, and a month marked `provisional` is not final.
4. Quote `as_of` with its time zone. If `fresh` is false, say so and run `data_freshness` to name the stale source. If `truncated` is true, say the list is cut and narrow the question.
5. Spend data is internal to the organization. Do not post it outside where the person asked for it.

## Errors and limits

- **HTTP 401 on `/mcp`**: no token, or a bad, expired or revoked one. The response has `WWW-Authenticate: Bearer resource_metadata="<server>/.well-known/oauth-protected-resource", scope="highwater:read"`. Sign in again (Connect, step 4). A grant ends after `grant_max_days` (default 7), after `idle_grant_days` unused (default 3), when the person leaves `authorized_users`, or when someone revokes it.
- **HTTP 429**: wait for `Retry-After` seconds, then try once more. There are three limits:
  - per client address: `ip_auth_failures_per_minute` (default 60) failed authentications. Over it, the address is refused even with a valid token until the count refills. Fix the token before you retry.
  - global: `global_requests_per_minute` (default 600) requests with a valid token.
  - per grant: `requests_per_minute` (default 60).
- **Tool error codes** (the result has `isError: true` and `structuredContent.error`):
  - `denied_scope`: the tool needs `highwater:admin` or `highwater:operate`, and the token does not have it, or the person is no longer an admin. Use the read tools, or ask an admin.
  - `bad_input` or `not_found`: check the service id or name and the date formats, then try once more.
  - `rate_limited`: as for 429.
  - `stale_data` or `internal`: report it with the tool name and time. Do not guess numbers from another source without saying so.

## Reference

The server side (routes, config keys, audit, logs) is in highwater's `docs/reference.md` (section "MCP") and `docs/deploy.md`.
