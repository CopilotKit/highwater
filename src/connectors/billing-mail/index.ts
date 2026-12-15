import { boolean, envName, list, number, object, oneOf, optional, regex, string } from "../../config/schema.ts";
import { bearer, fieldCursor, oauthToken, vendorClient, type VendorClient } from "../client.ts";
import { firstAmount, parseAmount } from "../money.ts";
import { entityRecords, payloads, viaRaw } from "../raw.ts";
import { readSpans } from "../read-loop.ts";
import { emptyOutput, type CollectContext, type CollectOutput, type Connector, type DeriveContext, type FetchOutput, type PaymentEventInput, type PaymentEventType, type RawRecord } from "../types.ts";
import { historyCap } from "../history.ts";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SOURCE = "billing-mail";
const TYPES = ["succeeded", "failed", "declined", "past_due", "limit_warning", "refund"] as const;

export interface MailRule {
  from: string | null;
  subject: string | null;
  type: PaymentEventType;
  /** Where the vendor name comes from: the sender's display name (default) or a fixed value. */
  vendor: string | null;
}

export interface MailOptions {
  /** Gmail search that finds billing mail. Only these messages are read. */
  query: string;
  max_messages: number;
  /** Checked before the default rules; the first matching rule wins. Billing mail that no rule matches is counted as unparsed. */
  rules: MailRule[];
  /** Apply DEFAULT_RULES after `rules`. Set false to use only your own rules. */
  default_rules: boolean;
  auth: { client_id_env: string; client_secret_env: string; refresh_token_env: string };
}

/** Generic rules for common billing notices. Rules in config are checked first, then these (unless `default_rules: false`). */
export const DEFAULT_RULES: MailRule[] = [
  { from: null, subject: "declined", type: "declined", vendor: null },
  { from: null, subject: "payment (failed|unsuccessful|was not successful)|could not (process|charge)|unable to (process|charge)", type: "failed", vendor: null },
  { from: null, subject: "past due|overdue|final notice", type: "past_due", vendor: null },
  { from: null, subject: "\\b(8\\d|9\\d)% of (its|the|your) (spend )?limit|approaching (its|the|your) limit", type: "limit_warning", vendor: null },
  { from: null, subject: "refund", type: "refund", vendor: null },
  { from: null, subject: "receipt|payment received|invoice paid|payment confirmation", type: "succeeded", vendor: null },
];

const optionsSchema = object({
  query: string({ default: "newer_than:3d (subject:(invoice OR receipt OR payment OR declined OR \"past due\" OR overdue OR limit))" }),
  max_messages: number({ default: 200, min: 1 }),
  rules: list(object({ from: optional(regex()), subject: optional(regex()), type: oneOf(TYPES), vendor: optional(string()) })),
  default_rules: boolean(true),
  auth: object({
    client_id_env: envName("GMAIL_CLIENT_ID"),
    client_secret_env: envName("GMAIL_CLIENT_SECRET"),
    refresh_token_env: envName("GMAIL_REFRESH_TOKEN"),
  }),
});

export interface MailMessage {
  id: string;
  from: string;
  subject: string;
  /** The first dollar amount in the Gmail snippet; the snippet itself is never kept (it can hold personal details). */
  snippetAmount: number | null;
  date: Date;
}

/** Patterns are validated by the options schema (config check), so they compile here. */
function test(pattern: string | null, text: string): boolean {
  return !pattern || new RegExp(pattern, "i").test(text);
}

/** The rules in the order they are tried: config rules first, then the defaults unless turned off. */
export function rulesFor(o: Pick<MailOptions, "rules" | "default_rules">): MailRule[] {
  return o.default_rules ? [...o.rules, ...DEFAULT_RULES] : o.rules;
}

/**
 * "Acme Billing <billing@acme.example>" -> "Acme Billing". A bare address -> the label before the
 * top-level domain (billing at acme.example -> "acme"; at mail.saas.example -> "saas").
 */
export function senderName(from: string): string {
  const m = from.match(/^\s*"?([^"<]+?)"?\s*<([^>]+)>/);
  if (m && m[1].trim()) return m[1].trim();
  const addr = (m?.[2] ?? from).trim();
  const domain = addr.split("@")[1] ?? addr;
  const parts = domain.split(".");
  return parts.length >= 2 ? parts[parts.length - 2] : domain;
}


/** The first rule that matches a message by sender and subject, if any. */
function matchRule(msg: Pick<MailMessage, "from" | "subject">, rules: MailRule[]): MailRule | undefined {
  return rules.find((r) => test(r.from, msg.from) && test(r.subject, msg.subject));
}

/** Classify messages. Returns events and the number of messages no rule matched. */
export function classify(messages: MailMessage[], rules: MailRule[]): { events: PaymentEventInput[]; unparsed: number } {
  const events: PaymentEventInput[] = [];
  let unparsed = 0;
  for (const msg of messages) {
    const rule = matchRule(msg, rules);
    if (!rule) {
      unparsed++;
      continue;
    }
    const amount = firstAmount(msg.subject) ?? msg.snippetAmount;
    events.push({
      externalId: msg.id,
      vendor: rule.vendor ?? senderName(msg.from),
      type: rule.type,
      amount,
      currency: amount == null ? null : "USD",
      card: null,
      seenAt: msg.date,
      // The subject only: snippets can hold personal details.
      summary: msg.subject.slice(0, 200),
    });
  }
  return { events, unparsed };
}

/** The mailbox owner's refresh token -> an access token (gmail.readonly). */
function accessToken(ctx: CollectContext<MailOptions>): Promise<string> {
  const s = ctx.secrets;
  return oauthToken({ source: SOURCE, url: TOKEN_URL, form: { grant_type: "refresh_token", client_id: s.client_id_env, client_secret: s.client_secret_env, refresh_token: s.refresh_token_env }, fetchImpl: ctx.fetchImpl, log: ctx.log });
}

interface GmailMessage {
  id: string;
  snippet?: string;
  internalDate?: string;
  payload?: { headers?: { name: string; value: string }[] };
}

/**
 * Message ids that match the query, up to `max`. Stopping at `max` is the intended cap (logged as `capped`), so the
 * page cap is set past it: one message per page at least, or the shared pager throws.
 */
async function messageIds(client: VendorClient, query: string, max: number): Promise<{ ids: string[]; more: boolean }> {
  let more = false;
  let count = 0;
  const ids = await client.pages<string, string>("/gmail/v1/users/me/messages", async (pageToken) => {
    const q = new URLSearchParams({ q: query, maxResults: "100", ...(pageToken ? { pageToken } : {}) });
    const res = (await client.get(`/messages?${q}`)) as { messages?: { id: string }[]; nextPageToken?: string };
    const items = (res.messages ?? []).map((m) => m.id);
    count += items.length;
    const next = fieldCursor(res, "nextPageToken");
    more = next != null;
    return { items, next: count < max ? next : null };
  }, max);
  return { ids, more };
}

/**
 * Raw record kind (raw store): one billing message by message id, on its UTC day. Only what derive needs is stored: the
 * id and receive time of every message; the sender, subject and snippet amount only of a message a rule matched when it
 * was read. The snippet is never stored (it can hold personal details), nor the sender or subject of other mail.
 */
export const MAIL_KINDS = { message: "billing-mail.message" } as const;

/** A message as stored: its receive time as an ISO string; sender, subject and snippet amount only when a rule matched. */
type StoredMessage = { id: string; date: string } & Partial<Pick<MailMessage, "from" | "subject" | "snippetAmount">>;
type MatchedMessage = Required<StoredMessage>;

/**
 * The vendor read, one span (the window) through the shared read loop. The query (default `newer_than:3d`) sets what is
 * read, not the collect window: payment alerts look back a few days only, so a deep backfill of mail has no use. The
 * window is logged for context.
 */
async function fetchMail(ctx: CollectContext<MailOptions>): Promise<FetchOutput> {
  const started = Date.now();
  const client = vendorClient({ source: SOURCE, base: GMAIL, headers: bearer(await accessToken(ctx)), fetchImpl: ctx.fetchImpl, log: ctx.log });
  let capped = false;
  let undated = 0;
  return readSpans<StoredMessage>(ctx, {
    source: "billing_mail",
    spanEvent: "billing_mail_messages_read",
    kind: MAIL_KINDS.message,
    spans: [{ from: ctx.window.from, to: ctx.window.to }],
    read: async () => {
      const { ids, more } = await messageIds(client, ctx.options.query, ctx.options.max_messages);
      capped = ids.length >= ctx.options.max_messages && more;
      const rules = rulesFor(ctx.options);
      const rows: StoredMessage[] = [];
      for (const id of ids.slice(0, ctx.options.max_messages)) {
        const q = new URLSearchParams({ format: "metadata" });
        for (const h of ["From", "Subject"]) q.append("metadataHeaders", h);
        const m = (await client.get(`/messages/${encodeURIComponent(id)}?${q}`)) as GmailMessage;
        const h = (n: string) => m.payload?.headers?.find((x) => x.name.toLowerCase() === n.toLowerCase())?.value ?? "";
        // No receive time: date it now (it was just read) rather than 1970, which would drop it as old.
        const ms = parseAmount(m.internalDate);
        if (ms == null) undated++;
        const date = (ms == null ? ctx.now : new Date(ms)).toISOString();
        const msg = { from: h("From"), subject: h("Subject") };
        rows.push(matchRule(msg, rules) ? { id: m.id, ...msg, snippetAmount: firstAmount(m.snippet ?? ""), date } : { id: m.id, date });
      }
      return { rows };
    },
    dayOf: (m) => m.date.slice(0, 10),
    records: (rows) => entityRecords(MAIL_KINDS.message, rows, (m) => m.id, (m) => m.date.slice(0, 10)),
    log: (rows) => ({ messages: rows.length, capped, undated }),
    started,
  });
}

/**
 * Stored messages -> payment events by the rules (config rules first, then the defaults). No vendor call. A message no
 * rule matched when it was read is stored without its sender or subject, so it stays counted as unparsed.
 */
function deriveMail(records: RawRecord[], ctx: DeriveContext<MailOptions>): CollectOutput {
  const out = emptyOutput();
  const messages = payloads<StoredMessage>(records, MAIL_KINDS.message);
  const matched = messages.filter((m): m is MatchedMessage => m.from != null && m.subject != null && m.snippetAmount !== undefined);
  const r = classify(matched.map((m): MailMessage => ({ ...m, date: new Date(m.date) })), rulesFor(ctx.options));
  out.paymentEvents = r.events;
  out.unparsed = r.unparsed + messages.length - matched.length;
  ctx.log({ event: "billing_mail_derived", from: ctx.window.from, to: ctx.window.to, messages: messages.length, events: r.events.length, unparsed: r.unparsed });
  return out;
}

export const billingMail: Connector<MailOptions> = {
  describe: {
    type: "billing-mail",
    vendor: "google",
    name: "Billing mailbox",
    defaultCategory: "payments-billing",
    costType: "invoice",
    kinds: ["other"],
    credentials: [
      { option: "client_id_env", what: "Google OAuth client id", scope: "gmail.readonly", readOnly: true, required: true },
      { option: "client_secret_env", what: "Google OAuth client secret", scope: "gmail.readonly", readOnly: true, required: true },
      { option: "refresh_token_env", what: "Refresh token for the billing mailbox", scope: "https://www.googleapis.com/auth/gmail.readonly", readOnly: true, required: true },
    ],
    everyHours: 1,
    settleDays: 0,
    rereadDays: 3,
    // https://developers.google.com/gmail/api/reference/rest/v1/users.messages/list : the `query` option (default
    // newer_than:3d), not the window, sets what is read.
    history: historyCap("the mail query sets what is read; payment alerts look back a few days only", 30),
  },
  options: optionsSchema,
  fetch: fetchMail,
  derive: deriveMail,
  collect: viaRaw(fetchMail, deriveMail),
};

