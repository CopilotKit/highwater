# highwater

**Catch a runaway bill the day it starts.**

highwater reads what you spend at every engineering vendor each hour, rolls it up to the services you pay for (down to the API key, account, repo and SKU), and tells you in Slack when something starts to climb. Not when the invoice lands.

Website: [highwater.copilotkit.dev](https://highwater.copilotkit.dev)

![highwater](docs/images/hero.png)

## What it does

- **Hourly collection.** Each source is read into Postgres at the lowest level the vendor reports, with list price, discount and net kept apart. Raw vendor responses are stored too, so a rule change is a `rederive`, not a re-read.
- **Checks.** Spike, week over week, month running over, budget, new spender, payment problem, card near limit and stale source. Every threshold is a default you can change under `checks:`.
- **Alerts.** Slack posts when an alert opens, when its level rises, daily while critical, and when it closes. A morning digest. An optional Notion summary and a heartbeat URL.
- **Dashboard.** `highwater web` serves a services-first dashboard behind OpenID Connect sign-in (Google today), with an allow-list of users and a separate admin list.
- **Card ledgers.** Card charges become line items of the services they pay for, are excluded with a reason (rent, travel, meals), or are held for review. Personal-looking charges are listed for admins only.

![dashboard](docs/images/dashboard.png)

![alerts](docs/images/alerts.png)

The screenshots come from the website and use invented figures.

## Sources

| Type | Reads |
|---|---|
| `github` | GitHub billing usage (Actions minutes and more), by repo and runner type |
| `aws-cost-explorer` | AWS Cost Explorer, by account and SKU |
| `gcp-billing` | Google Cloud billing export (BigQuery) |
| `azure-cost` | Azure Cost Management |
| `depot` | Depot usage, priced at your plan's published rates |
| `datadog` | Datadog estimated and historical cost, by product |
| `vercel` | Vercel billing charges, by project and product |
| `neon` | Neon consumption, by project and metric |
| `railway` | Railway usage and invoices |
| `cloudflare` | Cloudflare billable usage, subscriptions and billing history |
| `expo` | Expo (EAS) builds and plan |
| `posthog` | PostHog spend |
| `langsmith` | LangSmith usage |
| `anthropic` | Anthropic Admin API cost, by API key and model |
| `openai` | OpenAI costs, by project, API key and model |
| `openrouter` | OpenRouter credit spend, by API key and model |
| `claude-code` | Claude Code usage pushed over OpenTelemetry (OTLP/HTTP metrics) |
| `brex` | Brex card charges, cards, limits and declines (a card ledger) |
| `billing-mail` | Billing notices in a Gmail mailbox (failed payments, past due) |

Every connector is read-only. Adding one is a small adapter: see [docs/connectors.md](docs/connectors.md).

## Quick start

You need Node.js 22.18 or later and Postgres 16 or later.

```sh
npm ci
cp config/highwater.example.yaml config/highwater.yaml   # then edit it
export DATABASE_URL=postgres://...                      # and each connector's token env vars
npx highwater config check     # validates; reports every problem at once, with its path
npx highwater migrate
npx highwater collect          # one run: read due sources, check, alert, digest
npx highwater web              # the dashboard (see "Web login" in docs/reference.md)
```

Run `collect` once an hour (cron, a scheduled container, a Railway cron service). Alerts stay in dry-run (logged, not posted) until you set `alerts.live: true` or `HIGHWATER_LIVE=true`.

With Docker:

```sh
docker build -t highwater .
docker run --rm --env-file .env -v "$PWD/config:/config" -e HIGHWATER_CONFIG=/config/highwater.yaml highwater collect
```

Deploying: [docs/deploy.md](docs/deploy.md) (Docker anywhere; Railway as one worked example).

## Configuration

One YAML file, `config/highwater.yaml` by default, or the path in `HIGHWATER_CONFIG`. It holds only the **names** of environment variables, never secret values. [`config/highwater.example.yaml`](config/highwater.example.yaml) is a complete example with invented values.

| Key | What |
|---|---|
| `org` | Name, time zone, currency |
| `storage` | The env var that holds the Postgres URL |
| `collect` | First day (or number of days) to backfill, accounts to exclude by name |
| `connectors` | One block per source: `type`, `enabled`, `auth` (env var names) and the source's own options |
| `services` | What you pay for: name, vendor, category, cost type, owner, primary connector, which contributor kinds to check |
| `taxonomy` | Extra service categories and their groups |
| `people`, `contributors` | Owners and their Slack ids, for mentions and attribution |
| `budgets` | Monthly budgets and daily warn lines, by service or category |
| `checks` | Thresholds for every check (defaults shown in the reference) |
| `alerts` | `live`, the default route, mentions by level, how recent a found alert must be to post (`notify_window_days`) |
| `outputs` | Slack channels (webhook env vars), Notion, digest time, heartbeat |
| `web` | Public URL and sign-in: provider, allowed domains, `authorized_users`, `authorized_admins` |

`npx highwater config print` shows the resolved config. The full reference, every command and every log event are in [docs/reference.md](docs/reference.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
