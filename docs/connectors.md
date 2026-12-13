# How to write a highwater connector

This page is for anyone adding a data source to highwater: a cloud, an API vendor, a SaaS bill or a card ledger.

## The abstraction

Every data source is one `Connector<O>` (`src/connectors/types.ts`), registered in `src/connectors/registry.ts`. The core owns everything that is common:

- windowing, the high-water mark, lookback, month-close restatement, backfill and refetch (`spend/windows.ts`, driven by `spend/run.ts`);
- raw-store writes and coverage (`raw-store.ts`), and `rederive` from the raw store (`spend/derive.ts`);
- credentials from env (`describe.credentials`), the missing-credential failure, run bookkeeping and error capture.

The adapter (your connector) implements only the vendor-specific parts:

| Member | What you write |
|---|---|
| `describe` | type, vendor, name, category, cost type, contributor kinds, `credentials`, `everyHours`, `settleDays`, `rereadDays`, `lookback`, `historyDays` |
| `options` | the config schema of your block (`config/schema.ts`) |
| `fetch(ctx)` | the vendor read for `ctx.window` -> `{ records, complete, unreadable }`. No rules here. |
| `derive(records, ctx)` | raw records -> facts. Pure: no vendor call. Every rule lives here, so a rule change is a `rederive`. |
| `collect` | always `viaRaw(fetch, derive)` |
| `monitor` | optional, AI runway only (`{ run, stub? }`). New connectors do not need it. |

Do NOT implement only `collect`. New connectors must have native `fetch` + `derive`.

## The shared helpers (use them; do not re-type them)

### HTTP: `src/connectors/client.ts`

```ts
const client = vendorClient({ source: "vercel", base: "https://api.vercel.com", headers: bearer(ctx.secrets.token_env), fetchImpl: ctx.fetchImpl, log: ctx.log });
const body = await client.get(`/v1/usage?${q}`);            // JSON; GET
const res = await client.post("/query", JSON.stringify(b), { headers: { "Content-Type": "application/json" } });
const rows = await client.pages<Row, string>("/v1/things", async (cursor) => {
  const page = await client.get(`/v1/things?limit=100${cursor ? `&until=${cursor}` : ""}`);
  return { items: listField<Row>(page, "data", "vercel", "/v1/things"), next: fieldCursor(page, "next") };
});
```

- Retries 429, 5xx and network errors with backoff, `VENDOR_TRIES` = 3 tries (Retry-After wins). Never pass `tries` yourself.
- Page cap `VENDOR_MAX_PAGES` = 50 (override with `maxPages`). Hitting it throws, so a partial read is never stored.
- Errors are `ApiError` with the source, path and status only. Headers and bodies are never logged.
- A full URL as the path is used as it is (token endpoints on another host).
- Cursor adapters: `lastIdCursor(body, fallback?)` (`has_more` + `last_id`), `nextPageCursor(body)` (`has_more` + `next_page`), `fieldCursor(body, "next_cursor" | "nextPageToken" | "nextLink" ...)`, `nextOffset(offset, got, pageSize)`.
- Bespoke auth (GCP service-account JWT, Azure AAD client credentials): get the token first (with its own `vendorClient` call to the token URL), then build the API client with `bearer(token)`. GitHub's `orgToken` is the example.
- Shape guards stay in `http.ts`: `listField(body, field, source, path, allowedKeys)` and `unexpectedShape(source, path)`. A body without the expected list is a changed API, never "no rows".

### The span read loop: `src/connectors/read-loop.ts`

For vendors that cap a request at N days (OpenAI, OpenRouter, Anthropic use it):

```ts
export async function fetchVercel(ctx: CollectContext<VercelOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const client = vercelClient(ctx);
  const projects = await listProjects(client);                    // metadata first (names)
  ctx.log({ event: "vercel_projects_read", projects: projects.length, ms: Date.now() - started });
  return readSpans<UsageRow>(ctx, {
    source: "vercel",                                              // logs vercel_cost_read per span, vercel_read at the end
    kind: VERCEL_KINDS.usage,                                      // the complete kind
    spans: daySpans(ctx.window.from, ctx.window.to, 31),
    read: async (span) => ({ rows: await readUsage(client, span), log: { /* extra span log fields */ } }),
    dayOf: (r) => r.day,                                           // rows without a YYYY-MM-DD day are counted unreadable
    records: (rows) => bucketRecords(VERCEL_KINDS.usage, rows, (r) => r.day, (r) => `${r.day}|${r.project}|${r.sku}`),
    meta: entityRecords(VERCEL_KINDS.project, projects, (p) => p.id),
    started,
  });
}
```

### Facts: `src/connectors/facts.ts`

- `isDay(s)`, `datedRows(rows, dayOf)` and `DAY`: the one YYYY-MM-DD check. Never write the regex again.
- `fact({ service, date, path, net, list?, discount?, kind?, basis?, currency?, quantity?, unit? })`: defaults are usage, usage basis, USD, list = net, discount 0, quantity and unit null.
- `FactMerger` + `pathKey(date, path)`: when a vendor sends two rows with one key, `merger.add(key, fact(...))` sums list, discount, net and quantity into the first.
- Money: `AmountCounter` (`money.read(v)` returns null for missing or non-numeric amounts and counts them; return `money.invalid` as unreadable). Never store a bad amount as $0.

### Raw records: `src/connectors/raw.ts`

`entityRecords(kind, items, idOf, dayOf?)` for objects with ids, `bucketRecords(kind, rows, dayOf, keyOf)` for daily rows (key starts with the day), `payloads` / `bucketRows` to read them back in `derive`. Kinds are `<type>.<what>`.

## Checklist

1. `src/connectors/<type>/index.ts` with `describe`, `options`, `fetch`, `derive`, `collect: viaRaw(fetch, derive)`. Add it to `registry.ts`.
2. Logging: one line per vendor read (`<type>_..._read` with what was read and `ms`), one `<type>_derived` with counts. `readSpans` does the span and read lines for you. Never log a secret.
3. Tests: fixtures in `test/fixtures/<type>-*.json`; a fake `FetchLike` that serves them by URL; test `derive` from records (rederive) and `fetch` through the fake. Use `noSleep` from `test/helpers.ts` for retry tests.
4. Fixtures are invented: names, ids, amounts and card numbers. Never paste a real vendor response; copy its shape and change the values. `npm run leak-check` catches id and secret shapes, not amounts.
5. Gates: `npm run typecheck`, `npm run leak-check`, `npm test` with `TEST_DATABASE_URL` (a database ending in `_test`), `npm run build`, `npm run smoke`. `npm run verify` runs them all.
6. Document the connector: its block in `config/highwater.example.yaml` (disabled, invented values), its row in the README source table, and its credentials and minimum scope in `docs/reference.md`.

## Card and payment ledgers (SpendSource)

A card or payment ledger (Brex today; Ramp, Rippling, Mercury or Plaid would fit) is a `SpendSource`, in `src/connectors/spend-source/`. It is still a `Connector`, built by `spendSource({...})`.

The abstraction owns (do not re-implement): the normalized ledger types, the common options (`spendSourceOptions(cardOwnerKey, authSchema)`: reviewed_charges, merchants, exclude, personal, card_owners, declines), the card rules (`spend-source/classify.ts`), cash-basis charge facts, held charges, per-charge card rows (`cardCharges`, the unseen-account check), cards with limits, declines as payment events, cardholders, the `<type>_cardholders` / `<type>_classified` logs and `serviceRefs`.

The adapter implements only:

```ts
export const ramp = spendSource<RampOptions>({
  describe: { type: "ramp", vendor: "ramp", name: "Ramp", costType: "card", ... },
  options: spendSourceOptions(/^(\d{4}|<ramp user id pattern>)$/, object({ client_id_env: envName("RAMP_CLIENT_ID"), ... })),
  fetch: fetchRamp,            // vendor read -> raw records as the vendor sent them (vendorClient + pages, maxPages set explicitly)
  normalize: normalizeRamp,    // raw records -> LedgerRead { charges, cards, users, declines }; pure, no rules
});
```

Normalized fields (`spend-source/index.ts`): `LedgerCharge { id, kind: "usage" | "refund" | null, date (posted day), usd: { cents } | null, descriptor, merchantName, mcc, cardId }`, `LedgerCard { id, ruleName, displayName, last4, userId, active, limitCents, availableCents, period, currency }`, `LedgerUser { id, name }`, `LedgerDecline { id, descriptor, mcc, usdCents, seenAt }`. `brex/index.ts` (`ledgerCharge`, `ledgerCard`, `ledgerUser`, `normalizeBrex`) is the worked example.

Never classify in an adapter, and never copy Brex code. Not built yet: `LedgerTraits` (a source with no MCC, such as Rippling or Navan, so config check can warn that MCC rules match nothing).

## Worked examples

- Day-capped usage API with keys and models: `src/connectors/openai/`, `src/connectors/openrouter/`, `src/connectors/anthropic/`.
- Per-project billing charges: `src/connectors/vercel/`.
- Bespoke auth (service-account JWT, AAD client credentials): `src/connectors/gcp-billing/`, `src/connectors/azure-cost/`.
- A card ledger: `src/connectors/brex/` on top of `src/connectors/spend-source/`.
- A push source (the vendor sends to highwater): `src/connectors/claude-code/`.
