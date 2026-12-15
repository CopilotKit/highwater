# Contributing to highwater

Thank you for helping. Bug reports, new connectors and fixes are welcome.

## Before you start

For anything larger than a small fix, open an issue first and say what you plan. A new connector is welcome without asking; say which vendor in the pull request.

## Development

You need Node.js 22.18 or later and a Postgres you can create test databases in.

```sh
npm ci
npm run typecheck
npm run leak-check
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/highwater_test npm test   # the database name must end in _test
npm run build
npm run smoke
```

`npm run verify` runs all of them. CI runs the same steps on every pull request, against Postgres 18.

Without `TEST_DATABASE_URL`, the Postgres suites are skipped and only the unit tests run.

## Writing a connector

Read [docs/connectors.md](docs/connectors.md). In short: one folder under `src/connectors/<type>/`, a `fetch` that reads the vendor into raw records, a pure `derive` that turns them into spend facts, fixtures in `test/fixtures/`, and an entry in `src/connectors/registry.ts`.

## Rules for every change

- **No real data.** Fixtures and tests use invented names, amounts, ids and card numbers. Emails use `example.com` (or another reserved domain). `npm run leak-check` fails on shapes that look like real ids or secrets; known fakes go in `scripts/leak-allow.txt`.
- **No secrets in config.** Config files hold the names of environment variables, never their values.
- **Read-only connectors.** A connector never writes to the vendor.
- **Tests first.** A bug fix comes with a test that fails without it.
- **Logs.** One JSON object per line, in the style of the file you are editing. Never log a secret, a token or a request body.

## Pull requests

Keep a pull request to one change. Describe what changed and how you tested it. A maintainer reviews every pull request; CI must be green before merge.

## Releasing

A maintainer releases by pull request:

1. Change `version` in `package.json` (semver), set the default image tag in `compose.yaml` (`${HIGHWATER_VERSION:-<version>}`) to it, and add a `## <version> (<date>)` section at the top of `CHANGELOG.md` that says what changed.
2. Merge it. The `release` workflow creates the tag `v<version>` and a GitHub release with that section as its notes, then the `docker` workflow publishes `ghcr.io/copilotkit/highwater:<version>`, `:<major>.<minor>` and `:latest` for linux/amd64 and linux/arm64.

Every push to `main` also publishes `:main` and `:sha-<short sha>`. Pin a release by digest in production (`ghcr.io/copilotkit/highwater:<version>@sha256:...`).

## License

By contributing, you agree that your contributions are licensed under the [highwater license](LICENSE) (Elastic License 2.0 with an Additional Use Grant and an Additional Limitation; see [LICENSING.md](LICENSING.md)).
