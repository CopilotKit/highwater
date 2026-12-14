# Changelog

Each release has a section here. The release workflow uses the section as the GitHub release notes, and a version cannot be released without one.

## Unreleased

- **Mercury spend source (experimental, needs testers).** A new `mercury` connector reads Mercury debit and credit card transactions, cards and cardholders with the Mercury API (`GET /api/v1/transactions`, `/cards`, `/users`) and a Read Only token (`MERCURY_API_TOKEN`), and applies the same card rules as Brex. A card purchase is usage. A card credit is a refund only with evidence that it is one (a merchant category code, or Mercury's link to the charge it refunds), so it pairs with its charge in the personal-looking charges; any other card credit (a card balance payment, cashback) is not spend and is counted (`credits_not_refund`). Pending, failed and reversed transactions are skipped. ACH, wires, transfers and fees are not card spend. MCC rules work (the merchant category code). Mercury lists no declines. `auth.environment: sandbox` reads the Mercury sandbox. It has not been run against a real Mercury account. `collect` logs a `connector_experimental` line each time it reads the source. What is unverified and how to report: [docs/connectors.md](docs/connectors.md#mercury-mercury).
- **Leak check.** `npm run leak-check` also fails on a Mercury API token, with or without its `secret-token:` prefix.

## 0.8.5 (2026-12-14)

- **Refunds and credits are not charges.** In the dashboard's personal-looking charges, a negative amount is a refund or credit: its row is tagged "refund" and it is counted apart ("2 charges, 1 refund"), in each cardholder's header and in the summary. A charge and its full refund (same card and merchant, the same amount, the refund posted on or up to 30 days after the charge) leave the list, and a cardholder with nothing else left leaves it too. A partial refund, or a refund with no matching charge, stays as a refund row, and the totals still net it. Each refund cancels the earliest charge it can, so every pair that can be matched is. A charge refunded in the next month is listed in neither month (refunds are matched over 30 days around the days shown, up to today). A refund of a charge reviewed as business, full or partial, is not listed either and does not lower the total: a refund on the same card and merchant, posted on or up to 30 days after that charge, and no larger than the part of it not yet refunded (the earliest such charge takes it). A refund row has no [X] ("Mark as company"), and the "reviewed as business" line and the `web_personal` log count charges only (the log also gives `refunds`).

## 0.8.4 (2026-12-14)

- **Less alert noise.** Spike and week-over-week no longer check the service and contributor scopes of card or invoice billed services: a monthly prepayment (a card charge once a month) is not a spike. Month pace and budgets still check them. The dashboard's service and contributors pages agree: they no longer flag spike days on those services. An open spike or week-over-week alert on such a scope closes with "spike and week over week no longer check card or invoice billed services"; one whose service or contributor key names no registered service closes with "its service is no longer registered", not "corrected by vendor".
- **A $0.00 card check is not a failed payment.** A card check is a Brex decline whose purchased amount is known, in USD and exactly 0 cents, and whose original amount is absent or 0. A card check does not alert, does not start, lengthen or raise a run of declines, and is not in the dashboard's payment problems (it is left out before the list's 100-row limit, so it cannot push a real problem out). Every other decline still alerts. A decline's attempted amount is read strictly: the currency is trimmed and upper-cased, and a null, missing or empty currency is USD (Brex's default); the amount must be whole cents, a plain integer in the safe range (not `1e3`, a fraction or beyond 2^53), and not negative. The same currency rule now applies to a settled card charge with no USD equivalent amount: a charge whose currency is empty (`""`) or padded counts as USD (before, `""` was not USD and the charge had no USD amount); its amount is not read strictly. The amount of a decline is its purchased amount when that reads and is not $0.00, or is $0.00 with no non-zero original amount; else the merchant's original amount when it reads and is not $0.00 (it can raise a decline's level, never silence it), so an unreadable or non-USD purchase, or a $0.00 one, falls back to it; else unknown (critical). So a non-USD purchase is never a card check, whatever its original amount says, and a $0.00 purchase with a non-zero original amount in any currency is not one either. A card decline stored before this release and not read again keeps its stored $0.00 (what Brex billed), but its amount is graded and shown as unknown (critical), never as $0.00 (the dashboard's payments failing tile sums known amounts only and counts the unknown ones, for example "1 amount unknown"); a billing email's decline keeps the first dollar figure in the email. Neither is a card check. The `payment_event.attempted` column (migration 008) marks a decline whose amount is what the merchant tried; the database allows it only on a USD decline whose amount is not negative, and the writer refuses a fraction of a cent. The first run after deploy re-derives every Brex record still in the raw store once, with no Brex call (Brex derive version 2). A connector's rebuild that fails is logged and does not stop the run; it is retried on the next runs and given up after three. An open alert on a card check closes with "a $0.00 card decline is not a failed payment", by its decline as stored, whatever its age and whether or not payment checks run; one whose decline is no longer stored closes with "its payment event is no longer stored", not "resolved". The first run after deploy posts one CLOSED notice for each posted alert these rules retire.
- **Logs.** `brex_decline_amount_unknown` names each decline of unknown amount by its expense id, and why (`no_usd_amount` or `invalid_amount`); `brex_classified` counts them (`declines_no_usd_amount`, `declines_invalid_amount`). `derived` gives the payment events written (`payment_events_written`). `scope_key_unresolved` names the key of a closing spike or week-over-week alert that names no registered service, and `payment_alert_event_missing` the key of a closing payment alert whose event is not stored. `derive_version_rebuild_failed` and `derive_version_rebuild_abandoned` report a failed rebuild.
- **Leak check.** `npm run leak-check` also fails on a Brex expense id and a Gmail message id.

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
