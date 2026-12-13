# Changelog

Each release has a section here. The release workflow uses the section as the GitHub release notes, and a version cannot be released without one.

## 0.1.0 (2026-12-12)

First public release.

- Hourly collection from 19 sources into Postgres: list price, discount and net kept apart, raw vendor responses stored for `rederive`.
- Checks: spike, week over week, month running over, budget, new spender, payment problem, card near limit, stale source.
- Slack alerts with a morning digest; optional Notion summary and heartbeat.
- `highwater web`: services-first dashboard behind OpenID Connect sign-in, with user and admin allow-lists.
- Card ledgers: charges become line items of the services they pay for, are excluded with a reason, or held for review.
- Docker image for linux/amd64 and linux/arm64 at `ghcr.io/copilotkit/highwater`.
