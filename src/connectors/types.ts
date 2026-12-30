import type { Schema } from "../config/schema.ts";
import type { ContributorKind, CostType } from "../taxonomy.ts";
import type { OwnersConfig, PlatformLimits } from "../ai-config.ts";
import type { FetchLike, LogFn, StateStore, UsageSnapshot, Watch } from "../types.ts";
import type { ReviewedCharge } from "./spend-source/classify.ts";

/** One credential a connector needs. Values come from the environment only. */
export interface CredentialSpec {
  /** Option key in the connector's `auth` block that names the env var, e.g. `token_env`. */
  option: string;
  what: string;
  /** The narrowest scope that works. */
  scope: string;
  readOnly: boolean;
  required: boolean;
}

/** Static facts about a connector (spec section 15). */
export interface ConnectorDescription {
  type: string;
  vendor: string;
  /** Display name, e.g. "GitHub billing". */
  name: string;
  defaultCategory: string;
  costType: CostType;
  kinds: ContributorKind[];
  credentials: CredentialSpec[];
  /**
   * Alternative sets of credential option keys, for connectors whose credentials are not each required.
   * The config must name every key of at least one set (an empty set means "none needed", e.g. a
   * default credential chain), and a set that is named only in part is a mistake. The env check
   * then needs one named set fully set, and no named set half set.
   */
  credentialSets?: string[][];
  /** At most one enabled connector of this type: its key and console limits are org-wide. */
  onePerType?: boolean;
  /** How often to read, in hours. */
  everyHours: number;
  /** Days after which a vendor day stops changing. Facts inside the window are provisional. */
  settleDays: number;
  /** Days re-read on every run once history exists. */
  rereadDays: number;
  /**
   * How far back a vendor still changes its data (settlement): every read starts `days` before the high-water mark
   * (the newest day read). `monthClose`: the vendor restates the whole month to date, and the previous month until
   * this day of the next month, so reads start at the month's 1st (AWS Cost Explorer, Depot). `fromNext`: the connector
   * marks a day read only once it no longer changes (FetchOutput.covered ends before the window does), so a read starts
   * the day after the high-water mark and `days` is not used (Railway).
   * Omitted: `rereadDays`.
   */
  lookback?: { days: number; monthClose?: number; fromNext?: boolean };
  /**
   * How far back a first read may go (collect.backfill_from: max, the default). Every connector declares it, with the
   * vendor doc it rests on in a comment:
   *   vendor  the vendor's API serves no older days: no read ever starts earlier, an explicit date included (logged as
   *           fetch_history_clipped).
   *   cap     the vendor documents no limit (or none that applies): `days` is a safe first-read depth, and `why` says
   *           why. An explicit backfill_from or --backfill-from date may go further.
   */
  history: HistoryLimit;
  /**
   * How the vendor account this connector reads is paid, when the connector can see its payments: the "paying an
   * account we can't see" check (spend/unseen.ts) matches card charges against it. Omitted: the check cannot run.
   */
  payments?: AccountPayments;
  /**
   * The vendor charges the card in arrears for the usage this connector reads (each month's metered usage is charged
   * after the month closes), and the same card charges also carry what the connector cannot see (a plan, seats). Then
   * the card charges to a service this connector is primary for are counted where they are more than the closed usage
   * they can pay (spend/uncovered.ts), so a plan or seat charge is spend and metered usage is never counted twice.
   * Omitted: those card charges are payment only (series.ts countsFor).
   */
  chargedInArrears?: boolean;
  /**
   * "estimate": the vendor's API sends quantities and the connector prices them itself (list prices in the code or the
   * config), so its dollars are an estimate to true up to the vendor's bill (Depot, Neon). Omitted: the dollars are the
   * vendor's own. The month-end accruals page shows it as each row's basis (dashboard/v2/month-end.ts).
   */
  dollars?: "estimate";
  /**
   * Bump when `derive` starts producing something new from records already stored (e.g. per-charge card rows): the
   * collector then rebuilds this connector's whole raw coverage once (spend/run.ts), without calling the vendor.
   */
  deriveVersion?: number;
  /**
   * Days a vendor books back when a bill closes (Railway: an invoice for the month just ended). Every derive then covers
   * at least the last `rederiveDays` days, from the raw store with no vendor call, and loads raw records `rederiveDays`
   * before its window, so a billing period it books is whole. Omitted: the derive covers the read's days only.
   */
  rederiveDays?: number;
  /**
   * Every dated record holds one vendor day, dated on it, and a read asks for and answers exactly its window's days (no
   * whole months or billing periods, no earlier days read on the side, no rederiveDays). Only such a source takes
   * `closed_before` (config): days before a date can then be left out of its reads with nothing after it lost.
   */
  readsByDay?: true;
  /**
   * Set on a connector that is experimental (untested against real accounts): why, in a sentence. Collect logs it
   * (`connector_experimental`) once each time it reads the connector, after the credentials check (spend/run.ts
   * collectSources).
   */
  experimental?: string;
}

/** A connector's history limit (ConnectorDescription.history). */
export type HistoryLimit = { by: "vendor"; days: number } | { by: "cap"; days: number; why: string };

/**
 * How a vendor account is paid. `monthly`: one bill per month in arrears, the month's spend as read (tax included),
 * charged within `dueDays` of the month's end. `credits`: prepaid credits; the connector stores the account's
 * purchased-to-date total (AccountPaymentInput, cumulative) and each rise is a purchase.
 * A card charge is what the account got plus the vendor's fee on it (`feeRate`, at least `feeMin` dollars); a set of
 * charges pays a payment when what they bought is within `tolerance` of it (a fraction, at least $1: tax rounding, an
 * estimate). `graceDays`: a charge younger than this is not judged yet (the account may not show its payment yet).
 */
export interface AccountPayments {
  kind: "monthly" | "credits";
  feeRate: number;
  feeMin: number;
  tolerance: number;
  graceDays: number;
  /** monthly: days after the month's end within which its bill is charged. */
  dueDays?: number;
}

/**
 * One vendor record as read, before any rule: a Brex transaction, a card, an API key, a cost bucket. Stored in the
 * raw store (raw_record) under its natural key, so facts can be rebuilt from it without calling the vendor.
 */
export interface RawRecord {
  /** What it is, prefixed by the connector type, e.g. "brex.transaction", "aws.usage". */
  kind: string;
  /** The vendor's natural key: an id, or a day plus its dimensions. Unique within the kind. */
  key: string;
  /** The vendor day it belongs to (YYYY-MM-DD); null for metadata such as cards and API keys. */
  day: string | null;
  payload: unknown;
}

/** One vendor read for a window: the records, and which kinds it read completely for the days it covered. */
export interface FetchOutput {
  records: RawRecord[];
  /**
   * Dated kinds this read covered completely for `covered`: stored records of these kinds in those days that the read
   * does not have are removed. A kind left out (a side read that failed) keeps what is stored.
   */
  complete: string[];
  /**
   * The days the read covered: a connector that reads whole months covers more than it was asked (an earlier `from`);
   * one whose last days can still change covers less (an earlier `to`, so they are read again; with `to` before `from`
   * nothing is marked read). Default: the window.
   */
  covered?: { from: string; to: string };
  /** Rows the vendor returned that could not be stored (no key, no day). A read with any is not complete. */
  unreadable: number;
  /**
   * Parts of the read that failed while the rest was read (one project's month): the read is still good, but the days
   * from the first gap on are not marked covered, so the next run reads them again. Each is logged by the connector.
   */
  gaps?: ReadGap[];
}

/** One part of a read that failed: its days, what was not read (e.g. "project web"), and the safe error text. */
export interface ReadGap {
  from: string;
  to: string;
  what: string;
  error: string;
  /**
   * The read went past this span and reading it again later is enough (one project's query that fails): the days after
   * it are still marked read, and the run retries the span on later runs with a growing wait (spend/run.ts). Without
   * it, nothing from the gap's first day on is marked read, so the next run reads from there (the rate limit, the cap).
   */
  retry?: boolean;
  /**
   * Hours before the first retry (default 6), doubling after each failure, at most 7 days. 0: read again at the next
   * run (a part not read for the time budget, or a transient error such as a timeout or a 5xx).
   */
  retryAfterHours?: number;
  /**
   * Hours before the retry once the same gap has failed on 2 or more runs, doubling after each failure, at most 7 days:
   * a smallest unreadable piece (a day, a measurement) that keeps failing then waits longer, so it does not use the read
   * budget every run. The first failure waits `retryAfterHours`.
   */
  persistentRetryHours?: number;
}

/** What `derive` gets besides the records: the connector's options (its rules) and the days to rebuild. */
export interface DeriveContext<O> {
  id: string;
  /** The org time zone (config org.time_zone), for sources whose records carry instants rather than vendor days. */
  timeZone?: string;
  options: O;
  window: CollectWindow;
  now: Date;
  log: LogFn;
  /**
   * Reviews of single charges stored in the database (charge_review: "Mark as company" in the dashboard), for spend
   * sources. The derive's caller loads them, so a derive stays pure. Absent: none.
   */
  chargeReviews?: ReviewedCharge[];
  /**
   * The card charges to the connector's service (Connector.serviceChargesOf), every one stored, for a connector that
   * books them as the dollars of a period its vendor reports none for. The derive's caller loads them. Absent: none.
   */
  serviceCharges?: { day: string; amount: number }[];
}

/** One node in a contributor path: org > repo > sku, account > sku, card, ... */
export interface ContributorRef {
  kind: ContributorKind;
  id: string;
  name: string;
}

export type FactKind = "usage" | "credit" | "refund" | "tax";
export type FactBasis = "usage" | "invoice" | "charge";
/** The bases that are cash: what a card or an invoice actually charged, on its posted day. */
export const CASH_BASES: readonly FactBasis[] = ["charge", "invoice"];

/** Money for one contributor on one vendor day. Amounts are in `currency`. */
export interface FactInput {
  service: string;
  date: string; // YYYY-MM-DD, the vendor's billing day
  kind: FactKind;
  basis: FactBasis;
  /** Root first, leaf last. The leaf is the contributor the fact belongs to. */
  path: ContributorRef[];
  list: number;
  discount: number;
  net: number;
  currency: string;
  quantity: number | null;
  unit: string | null;
}

export type PaymentEventType = "succeeded" | "failed" | "declined" | "past_due" | "limit_warning" | "refund";

/**
 * The external id prefix of a card ledger's decline (spend-source toDeclines: `decline:<ledger id>`). No other source
 * uses it, so it tells a ledger decline (its amount is what was tried only when `attempted`) from a billing email's.
 */
export const LEDGER_DECLINE_PREFIX = "decline:";

export interface PaymentEventInput {
  externalId: string;
  vendor: string;
  type: PaymentEventType;
  /**
   * For a decline: what the merchant tried to charge (nothing was billed) when `attempted`; null when a card ledger gave
   * no usable amount; a billing email's first dollar amount otherwise.
   */
  amount: number | null;
  currency: string | null;
  card: string | null;
  /** The card's last four and holder, when the source knows them (admin only on the dashboard). */
  cardLast4?: string | null;
  cardholder?: string | null;
  /** Why it failed or was declined, in plain words, when the source says. */
  reason?: string | null;
  /**
   * Whether `amount` is what the merchant tried to charge: true on a card ledger's decline whose ledger gave it in USD
   * whole cents, false on one whose amount is unknown. Not a billed amount (a ledger bills $0 on a decline) or a figure
   * read from an email: left out (null) by every other source.
   */
  attempted?: boolean;
  seenAt: Date;
  summary: string;
}

export interface CardInput {
  externalId: string;
  name: string;
  limit: number | null;
  available: number | null;
  period: string | null;
  currency: string;
}

/**
 * A charge that is not any service's spend: excluded (non-operational, with the rule's reason) or
 * unclassified (no rule matched yet; held for review). Kept per charge, never counted in any total.
 */
export interface HeldChargeInput {
  externalId: string;
  date: string; // YYYY-MM-DD, the posted day
  merchant: string;
  mcc: string | null;
  card: string | null;
  /** Signed, in `currency` (refunds negative). */
  amount: number;
  currency: string;
  disposition: "excluded" | "unclassified";
  reason: string | null;
  /** Why the rule matched, when it says more than the reason (a personal-looking charge: "drugstore (MCC 5912)"). */
  detail?: string | null;
  /** The card's last four digits, when known. */
  cardLast4?: string | null;
  /** Who holds the card (the configured owner, else the Brex user it is issued to), when known. */
  cardholder?: string | null;
}

/**
 * One card charge to a service, with its card: what the "paying an account we can't see" check matches against the
 * vendor account. Purchases only (positive), from the card connector.
 */
export interface CardChargeInput {
  externalId: string;
  service: string;
  date: string; // YYYY-MM-DD, the posted day
  amount: number;
  /** The card's name (or its last four, or its id). */
  card: string | null;
  cardLast4: string | null;
  /** Who holds the card (the configured owner, else the Brex user it is issued to), when known. */
  cardholder: string | null;
  /** The line item the charge landed on (the plan or product, else the cleaned descriptor), as in its fact's path. */
  item?: string | null;
  /** The ledger's own id of the card (not shown): two cards with the same name stay apart. */
  cardId?: string | null;
}

/**
 * A payment the vendor account itself shows. `cumulative`: `amount` is everything bought up to `date` (a credit
 * balance's purchased-to-date total, read that day); the check turns the series into purchases.
 */
export interface AccountPaymentInput {
  externalId: string;
  service: string;
  date: string;
  amount: number;
  cumulative: boolean;
}

export interface CollectOutput {
  facts: FactInput[];
  /** Charges the connector read but that belong to no service (see HeldChargeInput). */
  held: HeldChargeInput[];
  paymentEvents: PaymentEventInput[];
  cards: CardInput[];
  /** Messages the connector could not classify (e.g. billing mail with no rule). Counted in the digest. */
  unparsed: number;
  /**
   * Rows the connector could not read (a missing or non-numeric amount, no known field, no date). They are
   * not stored, and a read with any is not complete: stored facts in its window are kept, never zeroed.
   */
  unreadable: number;
  /** Card connectors: each charge to a service, with its card (CardChargeInput). */
  cardCharges?: CardChargeInput[];
  /** Vendor connectors that can see how their account is paid (ConnectorDescription.payments). */
  accountPayments?: AccountPaymentInput[];
  /**
   * Usage a source reports per person and model (ReportedUsageInput): never money counted in any total, since what it
   * costs is billed elsewhere (Claude Code's own usage report, against the claude.ai Team bill).
   */
  reported?: ReportedUsageInput[];
  /**
   * Days the derive could not book yet (records it needs are not stored: LangSmith's billed meters of a month). Their
   * stored facts are kept, never zeroed; the rest of the window is replaced as usual.
   */
  keep?: { from: string; to: string }[];
  /** Days the derive has no dollars for and books no estimate for: shown as gaps on the run, as a read's gaps are. */
  gaps?: ReadGap[];
}

/** One person's reported usage of one model on one day: cost (USD, the source's own price) or tokens of one type. */
export interface ReportedUsageInput {
  date: string; // YYYY-MM-DD, local day (org time zone)
  /** The person, as the source names them (an email); "" when it named nobody. */
  person: string;
  model: string;
  metric: "cost" | "tokens";
  /** Token type (input, output, cacheRead, cacheCreation); "" for cost. */
  type: string;
  value: number;
}

export interface CollectWindow {
  /** First vendor day to read (inclusive). */
  from: string;
  /** Last vendor day to read (inclusive), normally today. */
  to: string;
  /** true when the connector has no data yet (first run, backfill). */
  backfill: boolean;
}

export interface CollectContext<O> {
  /** Connector id from the config (several connectors can share a type). */
  id: string;
  options: O;
  /** Resolved credential values by option key (`token_env` -> value). Never log these. */
  secrets: Record<string, string>;
  window: CollectWindow;
  now: Date;
  fetchImpl: FetchLike;
  log: LogFn;
  /**
   * What a connector shares between the ranges of one read (one connector in one collect), such as one vendor sync for
   * every range. The collect clears it when that read ends, so nothing is kept between collects. Absent outside a
   * collect: then each fetch reads on its own.
   */
  readCache?: Map<string, unknown>;
  /** The keys of this connector's stored raw records of a kind (what an earlier read already stored). Absent outside a collect. */
  storedKeys?: (kind: string) => Promise<string[]>;
  /** One stored raw record of this connector, by kind and key (null: none). Absent outside a collect. */
  storedRecord?: (kind: string, key: string) => Promise<RawRecord | null>;
  /** Spans that failed before and wait for their retry (ReadGap.retry): not to be read before it is due. */
  retrying?: { from: string; to: string }[];
  /**
   * The read's time budget (readClock.now() ms): a read does not start a span at or past it. The spans not started are
   * gaps (not retries), so the days from the first of them on are not marked read and the next run reads on from there.
   * A span already started is read to its end. Absent outside a collect: no budget.
   */
  deadline?: number;
}

/** What a runway monitor gets: the provider key (never log it), the owners and console limits, and the snapshot state. */
export interface MonitorContext {
  apiKey: string;
  now: Date;
  fetchImpl: FetchLike;
  owners: OwnersConfig;
  /** This connector's resolved console limits (ai-config platformLimits). */
  limits: PlatformLimits;
  state: StateStore;
  log?: LogFn;
  /** Waits between HTTP retries. Tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
}

/** A runway read: the watches to evaluate, and the hourly usage snapshots to keep (tomorrow's 24 h spend). */
export interface MonitorResult {
  watches: Watch[];
  snapshots: { watchId: string; hourIso: string; snap: UsageSnapshot }[];
}

/** The AI key runway monitor's entry (the `runway` command): live key limits, balances and budgets. */
export interface Monitor {
  run(ctx: MonitorContext): Promise<MonitorResult>;
  /** Reads nothing yet: runs only when its connector is enabled, and never counts as a read. */
  stub?: boolean;
}

/** Small state a receiver keeps between pushes (e.g. the last point of each cumulative series), per connector. */
export interface PushState {
  load(keys: string[]): Promise<Map<string, unknown>>;
  save(entries: Map<string, unknown>): Promise<void>;
}

export interface ReceiveContext<O> {
  id: string;
  options: O;
  now: Date;
  /** The org time zone: the day a pushed record belongs to. */
  timeZone: string;
  log: LogFn;
}

/** A pushed body the receiver refuses: answered 400 with this message (fixed text, never the body). */
export class ReceiveError extends Error {
  override readonly name = "ReceiveError";
}

/**
 * A source that pushes to us instead of being read (web: POST `path`). The core (receive.ts) owns the endpoint: the
 * ingest key, the rate limit, the body size (before and after gzip), the raw-store write, a resent push, derive and the
 * logs. The receiver only turns a body into one raw record, and may adjust it against what earlier pushes left.
 */
export interface Receiver<O> {
  /** The one path it takes, e.g. /otlp/v1/metrics. */
  path: string;
  /** Every other path under this prefix is refused unread (e.g. /otlp/: OTLP logs and traces carry prompt content). */
  prefix: string;
  /** Accepted Content-Types (lower case, no parameters). */
  contentTypes: string[];
  /** The `auth` options naming the ingest key's env var, and the database login the push writes through. */
  keyOption: string;
  databaseOption: string;
  limits(options: O): { maxBodyBytes: number; requestsPerMinute: number };
  /** The body as one raw record. `key` identifies the push: a resent body has the same key, so it is stored once. */
  decode(body: Uint8Array, contentType: string, ctx: ReceiveContext<O>): RawRecord;
  /** A new record (not a resend), against the state earlier pushes left: what is stored and derived. Default: as is. */
  prepare?(record: RawRecord, state: PushState, ctx: ReceiveContext<O>): Promise<RawRecord>;
  /** The success body for this content type (OTLP: "{}", or an empty protobuf message). */
  okBody(contentType: string): string;
  /** Counts for the push's log line (never personal data). */
  describeRecord?(record: RawRecord): Record<string, unknown>;
}

/** The contract every connector implements. */
export interface Connector<O = unknown> {
  describe: ConnectorDescription;
  /** Validates the connector's own config block (everything except the common keys). */
  options: Schema<O>;
  /**
   * Service ids this connector books facts under, with their path inside the block. Those the config names must be
   * declared under `services`; a built-in default (`builtIn`) need not be (an undeclared one lands in the uncategorized
   * category by design). Every one counts for the spend source (config: a service's one enabled vendor connector).
   */
  serviceRefs?(options: O): { path: string; id: string; builtIn?: boolean }[];
  /**
   * The SpendSource capability (a card or payment ledger, spend-source/index.ts): the transaction ids its options review
   * (reviewed_charges), each with whether it is cleared as business. Only ledgers have it; the core never asks which vendor a ledger is.
   */
  reviewedCharges?(options: O): { id: string; business: boolean }[];
  /** The service whose stored card charges the derive gets (DeriveContext.serviceCharges). */
  serviceChargesOf?(options: O): string;
  /** Spend facts, payment events and cards for a window. Read-only and safe to re-run. */
  collect?(ctx: CollectContext<O>): Promise<CollectOutput>;
  /** The vendor read alone: raw records for a window, no rules applied. With `derive`, collect stores them first. */
  fetch?(ctx: CollectContext<O>): Promise<FetchOutput>;
  /**
   * Raw records -> facts, held charges, payment events and cards for `ctx.window`: every rule applies here, and nothing
   * here calls a vendor, so a rule change is applied by rederiving from the raw store. Records may reach outside the
   * window (a month's series from its 1st); dated output outside the window is dropped by the caller.
   */
  derive?(records: RawRecord[], ctx: DeriveContext<O>): CollectOutput;
  /** The runway monitor (AI connectors): read by the `runway` command, never by `collect`. */
  monitor?: Monitor;
  /** A push source (web: POST its path): never read by `collect`; its records are derived as they arrive, and by `rederive`. */
  receive?: Receiver<O>;
}

export const emptyOutput = (): CollectOutput => ({ facts: [], held: [], paymentEvents: [], cards: [], unparsed: 0, unreadable: 0 });
