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

## Experimental: needs testers

### Mercury (`mercury`)

The `mercury` spend source reads Mercury debit and credit card transactions with the Mercury API, and feeds them to the same SpendSource rules as Brex. It is a first pass. It was built from Mercury's API reference (docs.mercury.com) and tested only against invented fixtures in the documented shape and a fake HTTP server. **No real Mercury account, sandbox or production, has been read through it.** Each time `collect` reads it, `collect` logs a `connector_experimental` line (not when `--only` names other sources, nor when it is not due).

Config (the token comes from the environment only, as for every connector):

```yaml
mercury-cards:
  type: mercury
  merchants: [{ match: "^vercel", service: vercel }]
  card_owners: { "4321": Alex Example }       # by last four or Mercury user id
  auth: { token_env: MERCURY_API_TOKEN, environment: production }   # or sandbox
```

- `MERCURY_API_TOKEN`: a **Read Only** API token from the Mercury dashboard (Settings, API tokens), with its `secret-token:` prefix. A Read Only token needs no IP allow list. It is sent as `Authorization: Bearer`, never logged. Errors carry only the path and the HTTP status. Mercury deletes a token that is not used for 45 days; an hourly read keeps it alive.
- `environment`: `production` (`https://api.mercury.com`, the default) or `sandbox` (`https://api-sandbox.mercury.com`, with a token made in the Mercury sandbox).

What it reads, each read: `GET /api/v1/cards`, `GET /api/v1/users` and `GET /api/v1/transactions?postedStart=<window start>&postedEnd=<window end>T23:59:59.999Z`, all paged with `limit=1000` and `start_after=<page.nextPage>`. A 401, 403 or any other error on cards or transactions fails the read, and nothing is stored. Users are a side read, as on Brex: a 401 on users fails the read, and any other API error there (403, 404, 5xx) is logged (`mercury_users_unreadable`, with the status), and holders then come from `card_owners`. The window end (`postedEnd`, the last instant of the window's last UTC day) keeps a backfill range from reading on to today and reaching the page cap.

How Mercury maps onto the ledger:

| Ledger field | Mercury field | Confirmed in the API reference? |
|---|---|---|
| usage | `kind` `creditCardTransaction` or `debitCardTransaction` | The kind names are documented; what each means is not described. |
| refund | `kind` `creditCardCredit` or `debitCardCredit`, **and** evidence of a merchant refund: a merchant category code (`merchant.categoryCode`), or a `relatedTransactions` link with `relationKind` `MerchantRefundToOriginalCharge` | The kinds and the relation are documented; what each kind holds is not. A card credit without that evidence (a payment to the IO card, cashback, a statement credit) is **not spend**: it is skipped and counted in `mercury_read` as `credits_not_refund`. |
| skipped | every other `kind`: ACH (`externalTransfer`, `outgoingPayment`), wires, `internalTransfer`, `checkDeposit`, card fees and rebates (`cardInternationalTransactionFee` ...), `interestPayment`, `other` | The kinds are documented. Card fees are skipped as Brex skips fees. |
| amount | `amount` (dollars, a multiple of 0.01), unsigned, in cents | The field is documented. **Its sign is not.** The kind decides usage or refund, so the sign does not matter here. `mercury_read` counts card rows whose sign is not the guess (purchases negative, credits positive) as `sign_unexpected`. A missing amount, or one with a fraction of a cent, is never rounded or read as $0: `mercury_classified` counts it in `invalid_amounts`, and the read is incomplete (stored days are not zeroed). |
| USD | `amount` is in the account's currency | **Assumed** USD (Mercury accounts are USD). The reference says `merchant.amount` is in the merchant's currency for foreign charges, which implies `amount` is not. |
| posted / pending | `postedAt` set and `status` not `pending`, `cancelled`, `failed`, `reversed` or `blocked` | The fields and the status values are documented. That a settled card charge has status `sent` is **not** stated; this reads any posted row not in that list. |
| posted day | the UTC day of `postedAt` | `postedAt` is a UTC time. A charge posted late in the evening, US time, lands on the next day. |
| descriptor | `bankDescription`, else `counterpartyName` | Both documented; which one holds the statement text is **not**. |
| merchant name | `counterpartyName` | Documented. |
| MCC | `merchant.categoryCode` | Documented ("4-digit merchant category code (MCC) for card transactions"). |
| card | `cardId` (else `details.creditCardInfo.id` / `details.debitCardInfo.id`) | Documented: present on card payments and refunds, null on card fees. |
| card name, last four, limit | `GET /cards`: `nickname`, `lastFour`, `spendLimit.amountCents` and `interval` | Documented. A card under budgets has no card limit (null). Cancelled, expired and used single-use cards are not listed. |
| cardholder | the card's `userId`, named by `GET /users` (`firstName lastName`) | Documented. `card_owners` wins, by last four or user id. |
| declines | none | Mercury lists no declined attempts. `status: blocked` may be one; it is skipped, not read as a decline. |

What is not tested yet, and needs testers:

- **Real Mercury accounts.** Nothing has run against the Mercury sandbox or production. Paging, auth and the field map are checked against the documented shape only.
- **Refund kinds.** Whether `creditCardCredit` and `debitCardCredit` also carry payments to the IO card or cashback. Only a credit with a merchant category code or a `MerchantRefundToOriginalCharge` link is read as a refund, so such a credit does not lower spend; a real refund without either is missed (spend reads too high). Look at `credits_not_refund` in `mercury_read`.
- **Sign.** Whether a purchase is negative. Look at `sign_unexpected` in `mercury_read`; it is 0 when the guess holds.
- **Status of a settled card charge** (`sent` or another value). `postedStart` and `postedEnd` filter on `postedAt` (documented), so a pending row (no `postedAt`) is not expected in the read: it is read when it posts. `mercury_read` therefore has no pending count. Testers: check that a pending charge appears once it posts.
- **Descriptor.** Whether `bankDescription` or `counterpartyName` reads better in merchant rules.
- **IO credit card coverage.** The reference says `GET /transactions` covers checking, savings and credit card accounts. Not seen on a real IO account.

How to report: open an issue on the highwater GitHub repository, titled "Mercury tester report". Give the `mercury_read` and `mercury_classified` log lines (`credits_not_refund`, `sign_unexpected`, `invalid_amounts`), and what looked wrong. Never paste a token, real ids or real transactions.
