# Claude Code usage

Each member's Claude Code can send its own usage metrics to highwater over OpenTelemetry. highwater stores what each person's Claude Code reports, by person and model (cost and tokens), and shows it on the Claude Team service page in the section "Claude Code by person → model". Only admins see the per-person rows; everyone else sees totals by model. The section also compares the reported cost with the billed Claude Team extra usage, when you name that line item (`billed`, below). The difference is usage that Claude Code does not report, such as chat and Cowork.

This is reported usage. It is never added to spend totals, because Anthropic bills it through the Team plan.

- Endpoint: `POST /otlp/v1/metrics` on the web service (OTLP/HTTP, `http/protobuf` or `http/json`, identity or gzip).
- Auth: `Authorization: Bearer <ingest key>`.
- Metrics only. highwater refuses all other paths under `/otlp/` (logs and traces carry prompt content) with 404 and does not read them.
- It reads `claude_code.cost.usage` and `claude_code.token.usage`. The person is the `user.email` attribute. Claude Code sends this attribute when the user is signed in.

Code: `src/connectors/claude-code/`, `src/receive.ts`. Claude Code's side: [Monitoring](https://code.claude.com/docs/en/monitoring-usage).

## Server setup

This is a feature of a hosted install: the web service must be on an address that each member's machine can reach. For Docker Compose, see [Local mode](#local-mode-docker-compose).

1. **Enable the connector** in `highwater.yaml`:

   ```yaml
   connectors:
     claude-code:
       type: claude-code
       enabled: true
       # Optional: the service and line item where the Claude Team extra usage is billed (for example from the card
       # ledger). The Claude Team page then shows billed minus reported as "unattributed".
       # billed: { service: claude-team, item: Extra usage }
       # Defaults, shown here only to name them:
       # max_body_bytes: 1048576
       # requests_per_minute: 600
       # auth: { key_env: HIGHWATER_OTLP_KEY, database_url_env: OTLP_DATABASE_URL }
   ```

   Only one `claude-code` connector is allowed.

2. **Create the push database login.** Run the SQL under "Push ingest" in [deploy.md](deploy.md#database-logins) after the collector has migrated. The login can only read and write this connector's rows (`raw_record`, `push_state`, `reported_usage`), and row-level security enforces this.

3. **Set two env vars on the web service** (not the collector):

   | Env var | Value |
   |---|---|
   | `HIGHWATER_OTLP_KEY` | The ingest key that members' Claude Code sends. At least 32 characters, for example `openssl rand -hex 24`. |
   | `OTLP_DATABASE_URL` | The push login from step 2, for example `postgres://highwater_push:<password>@<host>:5432/<db>`. |

   `auth.key_env` and `auth.database_url_env` change these names.

If either var is not set, or the key is shorter than 32 characters, the web service still starts. It logs `push_disabled` once with the reason, and answers every request under `/otlp/` with 503. Each push is logged as `push_request` (status and outcome, never the key or the email).

## Client setup (each member)

Point Claude Code's metrics exporter at `https://<your-highwater>/otlp`. Claude Code adds `/v1/metrics` to this base. Send the ingest key in `OTEL_EXPORTER_OTLP_HEADERS`. Its format is `Authorization=Bearer <key>`, which Claude Code sends as the `Authorization: Bearer <key>` header that highwater checks.

| Variable | Value |
|---|---|
| `CLAUDE_CODE_ENABLE_TELEMETRY` | `1` |
| `OTEL_METRICS_EXPORTER` | `otlp` |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` (or `http/json`; not `grpc`) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `https://<your-highwater>/otlp` |
| `OTEL_EXPORTER_OTLP_HEADERS` | `Authorization=Bearer <ingest key>` |

Do not set `OTEL_LOGS_EXPORTER` or `OTEL_TRACES_EXPORTER` to `otlp` for highwater. highwater refuses those paths, and they carry prompt content. Keep the default delta temporality (`OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE`). highwater also accepts `cumulative`. Claude Code exports every 60 seconds by default (`OTEL_METRIC_EXPORT_INTERVAL`, in milliseconds).

**Shell environment** (for one person, for example in `~/.zshrc`):

```sh
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_METRICS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT=https://<your-highwater>/otlp
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer <ingest key>"
```

**Settings `env` block.** Put this in the managed settings that your organization deploys, so it applies to every member. For one person, put it in `~/.claude/settings.json`. Claude Code ignores telemetry export variables in a project's `.claude/settings.json` or `.claude/settings.local.json`. See [Settings files](https://code.claude.com/docs/en/settings) and [managed settings](https://code.claude.com/docs/en/managed-settings).

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "https://<your-highwater>/otlp",
    "OTEL_EXPORTER_OTLP_HEADERS": "Authorization=Bearer <ingest key>"
  }
}
```

The variable names are from Claude Code's [monitoring docs](https://code.claude.com/docs/en/monitoring-usage). Members must be signed in to Claude Code with their Claude account. If a push has no `user.email`, its usage is counted under "(no email sent)".

**Check it.** On the web service, look for `push_request` with `"status":200,"outcome":"stored"`. A `401` with `reason` `no_key` or `wrong_key` means the header or the key is wrong. A `503` with `outcome` `disabled` means the server env vars are not set (see `push_disabled`). A `404` `not_accepted` means a path other than `/otlp/v1/metrics`, usually a logs or traces exporter.

## Local mode (Docker Compose)

Compose does not set `HIGHWATER_OTLP_KEY` or `OTLP_DATABASE_URL`, so `/otlp/v1/metrics` answers 503 (`disabled`). Local mode also serves only the machine it runs on (`src/auth/local.ts`): requests from other machines get 403. So teammates cannot push to a Compose install. Use a hosted install for team usage.

To try it with your own Claude Code on the same machine, add the two vars to `.env`. Compose passes `.env` to the web service.

```sh
HIGHWATER_OTLP_KEY=<at least 32 characters: openssl rand -hex 24>
# The compose database. The owner login works; for least privilege, create the push login (deploy.md) instead.
OTLP_DATABASE_URL=postgres://highwater:<POSTGRES_PASSWORD, default highwater>@postgres:5432/highwater
```

Then enable `claude-code` in `config/highwater.yaml`, run `docker compose up -d`, and set `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:8080/otlp` (or your `HIGHWATER_PORT`) in your own Claude Code.
