# Security Policy

highwater holds read-only tokens for your vendors and your spend history, so we take reports seriously.

## Reporting a vulnerability

Please do **not** open a public issue. Use one of these:

- GitHub: **Security > Report a vulnerability** on this repository (private advisory).
- Email: the CopilotKit security team, at the address in [CopilotKit's security policy](https://github.com/CopilotKit/CopilotKit/blob/main/SECURITY.md).

Include a description, steps to reproduce, the impact you expect, and any mitigation you know of.

## What happens next

- We acknowledge your report within 48 hours.
- We investigate within 5 business days.
- We aim to release a fix or mitigation within 30 days of confirming the issue, and credit you if you wish.

## Scope

In scope: this repository's code (connectors, collector, checks, alert delivery, the web dashboard and its sign-in, the OTLP push endpoint) and its Docker image.

Out of scope: your own deployment's configuration (for example a public database, or a web service without `web.auth`), and the vendors' APIs.

## Running highwater safely

- Give each connector the narrowest read-only scope its vendor offers. `docs/deploy.md` lists them.
- Keep secrets in environment variables or a secret manager, never in `highwater.yaml`.
- Give the web service a read-only database login, and set `web.auth` before you give it a public address.
