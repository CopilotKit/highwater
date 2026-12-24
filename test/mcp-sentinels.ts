/**
 * Sentinel seeding for "Admin fields never leak" (spec section 12, plan drift items 2 and 14): every admin-only column
 * gets a unique `SENTINEL-<table>-<column or key>-7f3a` string, so a search of any output for SENTINEL finds a leak.
 * Shared by the MCP read test, the tool tests and the leak sentinel suite. SYNTHETIC values only.
 */
import type { SpendConfig } from "../src/config/index.ts";
import type { FactInput } from "../src/connectors/types.ts";
import { upsertFacts, type Db } from "../src/db.ts";
import { saveAlert } from "../src/spend/alert-store.ts";
import { UNSEEN_CHECK, type AlertRow } from "../src/spend/alerts.ts";
import { excludedSource, splitExcluded } from "../src/spend/exclusions.ts";
import { unseenText, type UnseenEvidence } from "../src/spend/unseen.ts";
import { addDays } from "../src/time.ts";
import { Level, type LevelValue } from "../src/types.ts";

/** Any seeded sentinel. */
export const SENTINEL = /SENTINEL-[a-z_]+-[a-zA-Z_*\[\]0-9]+-7f3a/;

/** The sentinel for one table and column (or evidence key). */
export const sentinel = (table: string, column: string): string => `SENTINEL-${table}-${column}-7f3a`;

/** Every sentinel in `value`, serialized (Maps and Sets included, so a Ctx can be searched whole). */
export function findSentinels(value: unknown): string[] {
  const text = typeof value === "string" ? value : JSON.stringify(value, (_k, v: unknown) => (v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v] : v));
  return text == null ? [] : [...text.matchAll(new RegExp(SENTINEL.source, "g"))].map((m) => m[0]);
}

/** The exclusion pattern the seeded excluded line item matches (an excluded account's name contains it). */
export const SENTINEL_PATTERN = sentinel("contributor", "pattern");
/** The unseen-account alert's plain (not admin-only) evidence: what a non-admin may see. */
export const UNSEEN_PLAIN = { vendor: "Example Credits", paidFor: "credits" as const, total: 120 };
/** The spend alert's plain parts (list_alerts returns them on purpose). */
export const SPEND_ALERT_PLAIN = { alertKey: "spike|service:build-cache|sentinel", scopeKey: "service:build-cache", scopeLabel: "Build cache", text: "Build cache is 3.2x its usual day" };

const alertRow = (today: string, key: string, check: string, scopeKey: string, label: string, level: LevelValue, evidence: Record<string, unknown>): AlertRow => ({
  id: null, alertKey: key, check, scopeKey, scopeLabel: label, level, peakLevel: level, sentLevel: Level.OK, state: "open", openedOn: addDays(today, -2), lastFlaggedOn: today,
  closedOn: null, closeReason: null, actionOn: null, actionBy: null, evidence, owner: null, notionPageId: null, lastSentDay: null,
});

/**
 * Seed every admin-only column of a migrated database (after seedDashboard, whose services and connectors it uses) as the
 * schema owner. `today` is the UTC billing day; `now` the clock. Adds 4 alert rows (well under ALERT_LIMIT).
 */
export async function seedSentinels(owner: Db, config: SpendConfig, today: string, now: Date): Promise<void> {
  const s = sentinel;
  // Held charges: every listed column (inventory, plus drift item 14's reason and mcc).
  await owner.query(
    `insert into held_charge (connector, external_id, day, merchant, mcc, card, amount, currency, disposition, reason, card_last4, cardholder, detail)
     values ('cards', 'held-sentinel', $1, $2, $3, $4, 61.5, 'USD', 'excluded', $5, $6, $7, $8)`,
    [today, s("held_charge", "merchant"), s("held_charge", "mcc"), s("held_charge", "card"), s("held_charge", "reason"), s("held_charge", "card_last4"), s("held_charge", "cardholder"), s("held_charge", "detail")],
  );
  // A card charge to a service: card, last four, holder, item and card id are admin-only; day, service and amount are not.
  await owner.query(
    `insert into card_charge (connector, external_id, service_id, day, amount, card, card_last4, cardholder, item, card_id)
     values ('cards', 'charge-sentinel', 'hosting', $1, 450, $2, $3, $4, $5, $6)`,
    [today, s("card_charge", "card"), s("card_charge", "card_last4"), s("card_charge", "cardholder"), s("card_charge", "item"), s("card_charge", "card_id")],
  );
  await owner.query(
    `insert into payment_event (connector, external_id, vendor, type, amount, currency, card, summary, seen_at, card_last4, cardholder, reason)
     values ('cards', 'event-sentinel', 'Example Hosting', 'declined', 450, 'USD', $1, $2, $3, $4, $5, $6)`,
    [s("payment_event", "card"), s("payment_event", "summary"), new Date(now.getTime() - 3_600_000), s("payment_event", "card_last4"), s("payment_event", "cardholder"), s("payment_event", "reason")],
  );
  await owner.query("insert into card (connector, external_id, name, limit_amount, available, period, currency) values ('cards', 'card-sentinel', $1, 1000, 900, 'monthly', 'USD')", [s("card", "name")]);
  await owner.query("insert into reported_usage (connector, day, person, model, metric, type, value) values ('ci', $1, $2, 'example-model', 'cost', '', 1.25)", [today, s("reported_usage", "person")]);
  const payload = { holder: s("raw_record", "payload_holder"), card: s("raw_record", "payload_card"), last4: s("raw_record", "payload_last4"), user: { email: s("raw_record", "payload_email") }, lines: [s("raw_record", "payload_lines[0]")] };
  await owner.query("insert into raw_record (connector, kind, key, day, payload, hash) values ('cards', 'transaction', 'raw-sentinel', $1, $2, 'sentinel-hash')", [today, JSON.stringify(payload)]);
  // Admin-level review columns (drift item 2).
  await owner.query("insert into charge_review (id, verdict, note, reviewed_by) values ('review-sentinel', 'personal', $1, $2)", [s("charge_review", "note"), s("charge_review", "reviewed_by")]);
  await owner.query("insert into flag_review (id, decision, reviewed_by) values ('flag-sentinel', 'cleared', $1)", [s("flag_review", "reviewed_by")]);
  await owner.query("insert into always_accrue (service_id, set_by) values ('build-cache', $1)", [s("always_accrue", "set_by")]);
  await owner.query("insert into prepaid_credits (service_id, set_by) values ('quiet-tool', $1)", [s("prepaid_credits", "set_by")]);

  // Excluded spend: one line item today on the CI runner (which has counted spend), split and written as the collector does
  // (spend/derive.ts), so it lands under `ci/excluded` beneath the pattern root with the production path_key.
  const account: FactInput = {
    service: "ci-runner", date: today, kind: "usage", basis: "usage",
    path: [{ kind: "account", id: s("contributor", "vendor_id"), name: `${SENTINEL_PATTERN} ${s("contributor", "name")}` }],
    list: 77, discount: 0, net: 77, currency: "USD", quantity: null, unit: null,
  };
  const { excluded } = splitExcluded([account], [SENTINEL_PATTERN], "ci", () => {});
  if (excluded.length !== 1) throw new Error("seedSentinels: the excluded line item was not split out");
  const ci = config.connectors.find((k) => k.id === "ci");
  await upsertFacts(owner, excludedSource("ci"), ci?.connector.describe.costType ?? "metered", excluded, 2, today);
  await owner.query("update contributor set owner = $1, tags = $2 where path_key like 'pattern:%'", [s("contributor", "owner"), JSON.stringify({ team: s("contributor", "tags") })]);

  // Point-check alerts that exist only because of admin-only data: a sentinel in every column and evidence value.
  await saveAlert(owner, alertRow(today, s("alert", "payment_failed_alert_key"), "payment_failed", s("alert", "payment_failed_scope_key"), s("alert", "payment_failed_scope_label"), Level.URGENT, {
    text: s("alert", "payment_failed_text"), card: s("alert", "payment_failed_card"), summary: s("alert", "payment_failed_summary"),
  }));
  await saveAlert(owner, alertRow(today, s("alert", "card_limit_alert_key"), "card_limit", s("alert", "card_limit_scope_key"), s("alert", "card_limit_scope_label"), Level.WARN, {
    text: s("alert", "card_limit_text"), card: s("alert", "card_limit_card"),
  }));
  // Unseen account: plain vendor, paidFor, total and since; a sentinel in every other key, the text built as the collector stores it.
  const since = addDays(today, -6);
  const e: UnseenEvidence = {
    vendor: UNSEEN_PLAIN.vendor, paidFor: UNSEEN_PLAIN.paidFor, total: UNSEEN_PLAIN.total, since,
    service: s("alert", "unseen_service"), card: s("alert", "unseen_card"), cardLast4: s("alert", "unseen_cardLast4"), cardholder: s("alert", "unseen_cardholder"),
    charges: [{ id: s("alert", "unseen_charges[0]_id"), day: since, amount: UNSEEN_PLAIN.total }],
  };
  await saveAlert(owner, alertRow(today, s("alert", "unseen_alert_key"), UNSEEN_CHECK, s("alert", "unseen_scope_key"), `${UNSEEN_PLAIN.vendor} · card ••${s("alert", "unseen_scope_label")}`, Level.URGENT, {
    ...e, title: s("alert", "unseen_title"), text: unseenText(e, false),
  }));
  // A spend alert: plain label, keys and text; a sentinel in every other evidence key.
  await saveAlert(owner, alertRow(today, SPEND_ALERT_PLAIN.alertKey, "spike", SPEND_ALERT_PLAIN.scopeKey, SPEND_ALERT_PLAIN.scopeLabel, Level.WARN, {
    text: SPEND_ALERT_PLAIN.text, card: s("alert", "spend_card"), cardLast4: s("alert", "spend_cardLast4"), cardholder: s("alert", "spend_cardholder"), extra: s("alert", "spend_extra"),
  }));
}
