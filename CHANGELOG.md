# Changelog

Each release has a section here. The release workflow uses the section as the GitHub release notes, and a version cannot be released without one.

## 0.8.3 (2026-12-13)

- **Mark a personal-looking charge as company.** Each row of the dashboard's personal-looking charges has an [X] ("Mark as company"). An admin's click stores a review of that one charge (`charge_review`, with who and when) and the row leaves the list. Every later collect and `rederive` applies it. The config's `reviewed_charges` win: a charge they name has no [X], and a click on it is refused. The review writes through its own database login (`web.review_database_url_env`, grants in `docs/deploy.md`); without it there is no [X].

## 0.8.2 (2026-12-13)

- **Card declines show the attempted amount.** A declined card charge shows what the merchant tried to charge (not the $0 billed), why it was declined in plain words (for example "card budget limit reached") and the card (last four, name and holder, admin only on the dashboard). A decline is a warning under $100 and critical at $100 or more, or when the same merchant and card have kept declining for more than 7 days (`checks.payment.decline_critical_at`, `decline_repeat_days`). Declines still never count as spend.

## 0.8.1 (2026-12-13)

- **Dashboard follows system dark mode.** The web dashboard follows the operating system light or dark setting (`prefers-color-scheme`), with no flash of the wrong theme. Charts keep their service colors; the two too dark to read on the dark background take a lighter shade of the same hue there.

## 0.8.0 (2026-12-13)

The first tagged release. 0.1.0 was never tagged; its notes are kept below.

- **Connectors (19).** AWS Cost Explorer, Google Cloud billing (BigQuery export), Azure Cost Management, GitHub billing, Depot, Datadog, Vercel, Neon, Railway, Cloudflare, Expo, PostHog, LangSmith, OpenAI, Anthropic, OpenRouter, Claude Code, Brex and billing mail (Gmail). Every connector is read-only and documents its credentials and their minimum scope.
- **Adapters.** A connector is `fetch` plus a pure `derive` over a raw store, so a rule change is `highwater rederive`, not a re-read. Card and payment ledgers plug in as a `SpendSource` adapter (`fetch` plus `normalize`); `brex` is the worked example. Push sources implement `receive`.
- **Alerts.** Spike, week over week, month running over, budget, new spender, payment problem, card near limit, stale source, and paying an account highwater cannot see. Slack posts on open, rise, daily while critical and close, plus a morning digest; optional Notion tracker and heartbeat. Dry-run until `alerts.live: true` or `HIGHWATER_LIVE=true`.
- **OpenTelemetry ingest.** `POST /otlp/v1/metrics` (OTLP/HTTP) receives Claude Code usage by person and model, reported alongside spend and never added to totals.
- **Access control.** `highwater web` fails closed: without `web.auth` it listens on 127.0.0.1 and serves only `/livez` and `/healthz`. With it, Google OpenID Connect sign-in (PKCE, verified email, allowed domains), an authorized-users list checked on every request, a separate admin list for admin-only views, and an encrypted HttpOnly session cookie.
- **Fix.** `rederive` of a push source covers the days its usage is dated, not only the days the pushes arrived, so usage sent after midnight for the day before is rebuilt too.
- **Image.** `ghcr.io/copilotkit/highwater` for linux/amd64 and linux/arm64, tagged `0.8.0`, `0.8` and `latest`.

## 0.1.0 (2026-12-12)

First public release.

- Hourly collection from 19 sources into Postgres: list price, discount and net kept apart, raw vendor responses stored for `rederive`.
- Checks: spike, week over week, month running over, budget, new spender, payment problem, card near limit, stale source.
- Slack alerts with a morning digest; optional Notion summary and heartbeat.
- `highwater web`: services-first dashboard behind OpenID Connect sign-in, with user and admin allow-lists.
- Card ledgers: charges become line items of the services they pay for, are excluded with a reason, or held for review.
- Docker image for linux/amd64 and linux/arm64 at `ghcr.io/copilotkit/highwater`.
