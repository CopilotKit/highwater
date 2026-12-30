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
| `describe` | type, vendor, name, category, cost type, contributor kinds, `credentials`, `everyHours`, `settleDays`, `rereadDays`, `lookback`, `history` (a `vendor` limit, or a `cap` with why; cite the vendor doc); optional `deriveVersion` (bump it when a rule change must rebuild stored history: the rebuild runs after a run reads the connector, and waits while each read stores records it kept facts for) and `rederiveDays` (a vendor that books a closed bill back: every derive covers at least that many last days, from the raw store) and `readsByDay` (every record holds one day and a read answers exactly the days asked: the source then takes `closed_before`) |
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

### Provider totals: `src/connectors/allocate.ts`

A total the provider reports for a period (an invoice, a period's cost, a billed meter, a card charge) is booked through `split` (over line items by usage share, in whole cents that add up to the total) and `overDays` (over the days of its period by time, when there is no usage to split it by). Never book a period total on one day, and never drop it: `test/allocate.test.ts` checks, for every connector that books one, that the booked days add up to the totals to the cent and that no single day holds a period's total. Who uses it: Railway (invoices, the open period's figure, plan and top-up lines), LangSmith (billed meters, card charges), Datadog (a month's final cost; a running total's rise over days not read), Depot (the plan fee), Neon (a monthly total), Expo (plan fee, overage, unsplit build cost), Cloudflare (an invoice that pays a subscription period), Vercel (a FOCUS row whose charge period is longer than a day, through `focusFacts`) and ElevenLabs (a rise in the period's overage over the days it covers). A flat fee (a plan, seats, a subscription) has no usage to weigh it, so it is spread evenly by time over the period it pays for. A total stored on one day but spread over others needs `rederiveDays` long enough to rebook the whole period.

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

A card or payment ledger (Brex today; Plaid, Ramp and Mercury as experiments; Rippling would fit) is a `SpendSource`, in `src/connectors/spend-source/`. It is still a `Connector`, built by `spendSource({...})`.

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
- A card ledger: `src/connectors/brex/` on top of `src/connectors/spend-source/`. `src/connectors/plaid/` is a second one (experimental, below).
- A push source (the vendor sends to highwater): `src/connectors/claude-code/`.

## Experimental: needs testers

### Plaid (`plaid`)

The `plaid` spend source reads card transactions with the Plaid Transactions API (`POST /transactions/sync`) for one or more linked Items, and feeds them to the same SpendSource rules as Brex. It is a first pass. It was built from Plaid's documented response shape and tested only against invented fixtures and a fake HTTP server. **No real Plaid account, sandbox or production, has been read through it.** Each time `collect` reads it, it logs one `connector_experimental` line (not when `--only` names other sources, when it is not due, or when its credentials are missing).

Config (credentials come from the environment only, as for every connector):

```yaml
plaid-cards:
  type: plaid
  merchants: [{ match: "^vercel", service: vercel }]
  card_owners: { "1001": Alex Example }      # by account mask or Plaid account id
  auth: { client_id_env: PLAID_CLIENT_ID, secret_env: PLAID_SECRET, environment_env: PLAID_ENV, access_tokens_env: PLAID_ACCESS_TOKENS }
```

- `PLAID_CLIENT_ID` and `PLAID_SECRET`: from the Plaid Dashboard. They are sent as the `PLAID-CLIENT-ID` and `PLAID-SECRET` headers, never logged. Error messages carry only the HTTP status and Plaid's `error_type` and `error_code`.
- `PLAID_ENV`: `sandbox` or `production`. Anything else fails the read.
- `PLAID_ACCESS_TOKENS`: one or more access tokens, separated by commas. Getting a token (Plaid Link and `/item/public_token/exchange`) is not part of highwater.

How Plaid maps onto the ledger:

- **Sign.** Plaid amounts are positive when money leaves the account and negative when it comes in. On a card, a positive amount is a purchase (usage) and a negative one is a refund (`kind: refund`), so the 0.8.5 refund matching pairs it with its charge.
- **Cards.** Only `credit` accounts are cards. Transactions on depository, loan or investment accounts are skipped. The card id is the Plaid `account_id`. Its last four is the account `mask`. Card rules match the mask, because account names are product names that many cards share.
- **Skipped.** A pending transaction is skipped until it posts. A payment to the card, a transfer, a fee or interest (`personal_finance_category.primary` of `TRANSFER_IN`, `TRANSFER_OUT`, `LOAN_PAYMENTS` or `BANK_FEES`) is skipped, as Brex skips fees and transfers. Income on the card (`INCOME`: statement credits, cashback, rewards) is skipped too: it is not a refund of a charge, so a negative cashback row does not show as a refund. A transaction without `personal_finance_category` is skipped by its legacy category: `Payment`, `Transfer`, `Bank Fees` or `Interest`.
- **Amounts.** USD only, in whole cents from Plaid's dollar amount. A transaction in another currency is skipped and counted (`skipped_non_usd` in `plaid_classified`).
- **Descriptor.** `merchant_name`, else `name`.
- **MCC.** Plaid does not give a merchant category code. Every Plaid charge has no MCC, so `mcc` conditions in `exclude`, `personal` and `allow` rules match nothing. Use `match` (descriptor) conditions instead.
- **Cardholder.** Plaid does not say who holds a card. The holder is the account: set it with `card_owners`, keyed by the mask or the account id. Without that, a charge shows as "unknown (card ••1001)".
- **Declines.** Plaid lists no declined attempts, so there are none.

What is not tested yet, and needs testers:

- **Real Plaid accounts.** Nothing has run against the Plaid sandbox or production. The response parsing, the header auth and the error handling are checked against the documented shape only.
- **Amex business coverage.** It is not known whether an American Express business account, linked through Plaid, lists each employee card as its own account (with its own mask), or all cards under one account. With one account, card rules and cardholders cannot tell the cards apart.
- **MCC gaps.** MCC-based exclude and personal rules do nothing on Plaid. We do not yet know how much a `match`-only rule set misses.
- **Cardholder mapping.** Holders come only from `card_owners`. Plaid's `account_owner` field is not read, because it is usually empty.
- **Volume.** This first pass keeps no sync cursor. Every read (every 6 hours) pages each Item's whole history from the start, up to 200 pages of 500 transactions. A large or old Item can hit the page cap or Plaid's rate limits. A `TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION` error fails that read; the next read starts again.
- **First read after Link.** Right after an Item is linked, Plaid can return few or no transactions until its historical update is done. `plaid_item_read` logs `update_status` for each Item.

How to report: open an issue on the highwater GitHub repository, titled "Plaid tester report". Say which institution and account types you linked, the `plaid_read`, `plaid_item_read` and `plaid_classified` log lines, and what looked wrong. Never paste an access token, a secret, account ids or real transactions.

### Ramp (`ramp`)

The `ramp` spend source reads Ramp card transactions, cards and users with the Ramp Developer API, and feeds them to the same SpendSource rules as Brex. It is a first pass. It was built from Ramp's published API schema ([developer-api.json](https://docs.ramp.com/openapi/developer-api.json)) and tested only against invented fixtures in that shape and a fake HTTP server. **No real Ramp account, sandbox or production, has been read through it.** Each time `collect` reads it, it logs one `connector_experimental` line (not when `--only` names other sources, when it is not due, or when its credentials are missing).

Config (credentials come from the environment only, as for every connector):

```yaml
ramp-cards:
  type: ramp
  merchants: [{ match: "^vercel", service: vercel }]
  card_owners: { "5678": Sam Example }      # by last four or Ramp user id
  auth: { client_id_env: RAMP_CLIENT_ID, client_secret_env: RAMP_CLIENT_SECRET, base_url_env: RAMP_BASE_URL }
```

- `RAMP_CLIENT_ID` and `RAMP_CLIENT_SECRET`: a Ramp developer app with the client credentials grant and the scopes `transactions:read`, `cards:read` and `users:read`. They are sent only to the token endpoint, as HTTP Basic auth, never logged. Each read gets one access token; a 401 during the read gets a new token once, then fails. Auth and API errors fail the read; error messages carry only the path and HTTP status.
- `RAMP_BASE_URL`: optional. `https://demo-api.ramp.com` for the sandbox; unset is `https://api.ramp.com`. Anything else fails the read before any request.

How Ramp maps onto the ledger:

- **Transactions.** `GET /developer/v1/transactions?state=ALL`, paged by `page.next` (followed only on the same host; a page without `page.next` fails the read, only `next: null` ends it). Ramp filters on the swipe time, not the settlement, so a read asks from 30 days before its window through its last day (`from_date`, `to_date`). A settled transaction is never removed by a later read that cannot see its swipe; a pending or declined one is stored on its swipe day in UTC (the basis of `from_date` and `to_date`, whatever offset Ramp sends), and is removed when a read of that day lacks it. A transaction that cannot be dated (settled with no settlement or accounting date, or no swipe time) is not stored: it is logged by id and the read is not complete. The read may take 10 pages of 100 transactions for each day it asks for (`transaction_pages_per_day`, default 10); a read that needs more fails (`page_cap_hit`) instead of storing part of it.
- **Charges.** A `CLEARED` or `COMPLETION` transaction is a charge on its settlement day (the cash basis). A negative `entity_amount` is a refund or credit (`kind: refund`), so the 0.8.5 refund matching pairs it with its charge. Anything else is a purchase (usage). A `PENDING` transaction waits until it settles.
- **Amounts.** `entity_amount` in USD cents. A transaction settled in another currency is skipped and counted (`skipped_non_usd` in `ramp_classified`), never stored as dollars.
- **Declines.** A `DECLINED` transaction is a decline (a payment event, never spend), with `decline_details.declined_amount` as the amount tried and its reason in plain words. Without a USD declined amount, `entity_amount` is used only when it is above $0; else the amount is unknown (`ramp_decline_amount_unknown`) and the decline alerts as CRITICAL. A declined refund or credit (a negative declined amount, or, without a USD declined amount, a negative `entity_amount`) is not a declined payment (`ramp_declined_refunds`).
- **Cards and holders.** `GET /developer/v1/cards/physical` and `/cards/virtual` (the legacy `/cards` list is deprecated), each read twice: the default list (live cards) and the terminated cards (`include_terminated_only=true`, `is_terminated=true`), so a card terminated after a charge keeps its name, card rules and `card_owners`. A virtual card has no state: one from the terminated list is inactive. `GET /developer/v1/users`. A card a transaction names that no list has keeps its id as its name, with the holder the transaction names (`card_holder`); without one, the holder is unknown. Card limits live on Ramp funds and are not read.

What is not tested yet, and needs testers:

- **Real Ramp accounts.** The token exchange, the scopes, the `from_date` format (`2026-11-01T00:00:00Z`), and that the default transaction list leaves out declines while `state=ALL` adds them.
- **Settlement days and refunds.** Compare the days and amounts with Ramp's own export, and check that a refund pairs with its charge.
- **Multi-entity and non-USD businesses.** A business that settles in another currency reads nothing in dollars.
- **Virtual cards.** Ramp's virtual card list has no name or last four, so card rules and the dashboard name a virtual card by its id. `card_owners` by Ramp user id (a UUID) is tested only against fixtures.

Sandbox setup:

1. Ask Ramp for sandbox access (docs.ramp.com, "Sandbox access"). The sandbox app is https://demo.ramp.com and its API https://demo-api.ramp.com. Sandbox and production need separate apps.
2. In the sandbox developer settings, create an app with the client credentials grant and the three read scopes above.
3. Add test transactions: in the sandbox, press Cmd+J (demo actions) and choose "add transactions".
4. Set `RAMP_CLIENT_ID`, `RAMP_CLIENT_SECRET` and `RAMP_BASE_URL=https://demo-api.ramp.com`, enable the block, and run `npm run highwater -- collect --only ramp-cards`.

How to report: open an issue on the highwater GitHub repository, titled "Ramp tester report". Say sandbox or production, the `ramp_read` (with its `states`), `ramp_classified`, `ramp_cardholders` and `ramp_token_refreshed` log lines, any `ramp_settled_without_date`, `ramp_decline_time_unknown` or `ramp_swipe_time_unknown` lines, and what looked wrong. Never paste a client secret, a token, card numbers or real transactions.

### Mercury (`mercury`)

The `mercury` spend source reads Mercury debit and credit card transactions with the Mercury API, and feeds them to the same SpendSource rules as Brex. It is a first pass. It was built from Mercury's API reference (docs.mercury.com) and tested only against invented fixtures in the documented shape and a fake HTTP server. **No real Mercury account, sandbox or production, has been read through it.** Each time `collect` reads it, it logs one `connector_experimental` line (not when `--only` names other sources, when it is not due, or when its credentials are missing).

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

What it reads, each read: `GET /api/v1/cards`, `GET /api/v1/users` and `GET /api/v1/transactions?postedStart=<window start>&postedEnd=<window end>T23:59:59.999Z`, all paged with `limit=1000` and `start_after=<page.nextPage>`. A 401, 403 or any other error on cards or transactions fails the read, and nothing is stored. Users are a side read, as on Brex: an HTTP 403, 404 or 5xx there is logged (`mercury_users_unreadable`, with the status), and holders then come from `card_owners`. Any other error on users fails the read: a 401, another 4xx, a network failure, a changed response shape, or more pages than the page cap. The window end (`postedEnd`, the last instant of the window's last UTC day) keeps a backfill range from reading on to today. The transactions page cap is 1 page of 1000 for each day of the window (at least 100), so a long backfill is not refused for its size; past it the read fails (`page_cap_hit`).

How Mercury maps onto the ledger:

| Ledger field | Mercury field | Confirmed in the API reference? |
|---|---|---|
| usage | `kind` `creditCardTransaction` or `debitCardTransaction` | The kind names are documented; what each means is not described. |
| refund | `kind` `creditCardCredit` or `debitCardCredit`, **and** evidence of a merchant refund: a merchant category code (`merchant.categoryCode`), or a `relatedTransactions` link with `relationKind` `MerchantRefundToOriginalCharge` | The kinds and the relation are documented; what each kind holds is not. A card credit without that evidence (a payment to the IO card, cashback, a statement credit) is **not spend**: it is skipped and counted in `mercury_read` as `credits_not_refund`. |
| skipped | every other `kind`: ACH (`externalTransfer`, `outgoingPayment`), wires, `internalTransfer`, `checkDeposit`, card fees and rebates (`cardInternationalTransactionFee` ...), `interestPayment`, `other` | The kinds are documented. Card fees are skipped as Brex skips fees. |
| amount | `amount` (dollars, a multiple of 0.01), unsigned, in cents | The field is documented. **Its sign is not.** The kind decides usage or refund, with one exception: a card purchase kind (`creditCardTransaction`, `debitCardTransaction`) with money coming in (a positive amount) is never booked as spend. With refund evidence (as for a card credit) it is a refund; without it, it is skipped and counted in `mercury_read` as `purchases_sign_skipped`. `mercury_read` counts every card row whose sign is not the guess (purchases negative, credits positive) as `sign_unexpected`. A missing amount, or one with a fraction of a cent, is never rounded or read as $0: `mercury_classified` counts it in `invalid_amounts`, and the read is incomplete (stored days are not zeroed). |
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
