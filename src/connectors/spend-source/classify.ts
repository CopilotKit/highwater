import { boolean, list, number, object, optional, regex, string, type Issue, type Schema } from "../../config/schema.ts";
import type { ContributorRef } from "../types.ts";

/**
 * Card charges -> services. A service is what we pay for (Vercel, Datadog); a card is only how we pay,
 * so it is never a service or a line item. Each charge is one of:
 *   service       a merchant rule (optionally only on cards it names) names its service; the line item is the plan or product (an `items`
 *                 rule), else the merchant descriptor without reference numbers;
 *   excluded      non-operational spend (rent, travel, meals, a personal card): never counted, kept with its reason;
 *                 a charge a `personal` rule flags (a drugstore, groceries, a barber) is excluded as "personal-looking"
 *                 unless an `allow` exception names it as business use, and is listed on the overview with who made it;
 *   unclassified  no rule matched: held for review, never counted, never a service.
 * Merchant rules go first, so a service paid with an excluded card still counts; then the personal rules; then the
 * other exclusions.
 */

export interface ItemRule {
  /** Case-insensitive regex on the merchant descriptor. */
  match: string;
  name: string;
}

export interface MerchantRule {
  /** Case-insensitive regex on the merchant descriptor or the card vendor's merchant name. First matching rule wins. */
  match: string;
  /** Regex on the card's name: the rule applies only to charges on matching cards (e.g. a seat-plan card). */
  card?: string | null;
  service: string;
  /** Plans or products of the service, by descriptor. First match wins. */
  items: ItemRule[];
}

export interface ExcludeRule {
  /** Why this spend is not a service, e.g. "travel". Logged and stored with each excluded charge. */
  reason: string;
  /** Every condition given must hold. Regex on the merchant descriptor or the card vendor's merchant name. */
  match: string | null;
  /** Regex on the card's name. */
  card: string | null;
  /** Merchant category codes: "5812" or a range "3000-3350". */
  mcc: string[];
  /** The charge is at least this many US dollars (refunds by their size). */
  min_amount?: number | null;
  /**
   * Checked before the merchant rules: a charge it matches is excluded even when a merchant rule maps it (a one-time
   * asset bought from a vendor that is otherwise a running cost, such as a premium domain from a registrar).
   */
  first?: boolean;
}

/** The reason stored with every charge a personal rule flags. The overview lists these charges with who made them. */
export const PERSONAL_REASON = "personal-looking";

export interface PersonalRule {
  /** What the charge looks like, shown as the reason it was flagged, e.g. "drugstore". */
  label: string;
  /** Merchant category codes: "5912" or a range. A charge matches on either the code or the pattern. */
  mcc: string[];
  /** Case-insensitive regex on the merchant descriptor or the card vendor's merchant name, e.g. "^cvs|walgreens". */
  match: string | null;
}

/** A business use of a personal-looking merchant (groceries for an offsite). Every condition given must hold. */
export interface AllowRule {
  /** Why it is business, for the reader of the config. */
  note: string;
  match: string | null;
  /** Regex on the card's name. */
  card: string | null;
  mcc: string[];
}

export interface PersonalOptions {
  rules: PersonalRule[];
  allow: AllowRule[];
}

/**
 * A person's answer about one charge, by the card vendor's transaction id: it wins over every rule, so the answer
 * sticks without clearing the whole merchant (the next charge there is classified as usual).
 */
export interface ReviewedCharge {
  id: string;
  /** business: excluded under `category`, never personal-looking; personal: personal-looking whatever the rules say. */
  verdict: "business" | "personal";
  /** The exclusion reason a business charge is kept under, e.g. "gifts and rewards". */
  category: string | null;
  note: string;
}

/**
 * The reviews a derive applies: the config's reviewed_charges, then the reviews stored in the database (an admin's
 * "Mark as company" in the dashboard, table charge_review) for charges the config does not name. The config wins
 * for a charge both name: it is reviewed in code, and a click cannot quietly undo it (the web refuses that click).
 */
export function mergeReviews(configured: ReviewedCharge[] | undefined, stored: ReviewedCharge[] | undefined): ReviewedCharge[] {
  const own = configured ?? [];
  if (!stored?.length) return own;
  const named = new Set(own.map((r) => r.id));
  return [...own, ...stored.filter((r) => !named.has(r.id))];
}

export interface ClassifyOptions {
  /** Reviewed charges, checked before every rule. */
  reviewed?: ReviewedCharge[];
  merchants: MerchantRule[];
  exclude: ExcludeRule[];
  /** Personal-looking charges: excluded as PERSONAL_REASON (see the module comment). None when absent. */
  personal?: PersonalOptions;
}

/** What a charge says about itself. */
export interface ChargeIdentity {
  /** The vendor's transaction id, when known (reviewed charges match on it). */
  id?: string | null;
  /** The merchant descriptor on the statement, e.g. "VERCEL INC.". */
  descriptor: string;
  /** The card vendor's cleaned merchant name, e.g. "Vercel". */
  merchantName: string;
  mcc: string | null;
  cardName: string | null;
  /** US dollars, when known (refunds negative). */
  amount?: number | null;
}

export type Classification =
  | { disposition: "service"; service: string; item: ContributorRef }
  | { disposition: "excluded"; reason: string; detail?: string }
  | { disposition: "unclassified" };

const MCC = /^\d{4}(-\d{4})?$/;

const verdict: Schema<ReviewedCharge["verdict"]> = (v, path, issues) => (string({ enum: ["business", "personal"] })(v, path, issues) === "personal" ? "personal" : "business");
const reviewedShape = object({ id: string(), verdict, category: optional(string()), note: string() });
const mccList = () => list(string({ pattern: MCC, hint: "a 4-digit code or a range such as 3000-3350" }));
const itemSchema = object({ match: regex(), name: string() });
export const merchantRuleSchema = object({ match: regex(), card: optional(regex()), service: string(), items: list(itemSchema) });
const excludeShape = object({ reason: string(), match: optional(regex()), card: optional(regex()), mcc: mccList(), min_amount: optional(number({ min: 0 })), first: boolean(false) });

/** A business verdict names the category it is kept under. */
export const reviewedChargeSchema: Schema<ReviewedCharge> = (v, path, issues) => {
  const r = reviewedShape(v, path, issues);
  if (r.verdict === "business" && !r.category) issues.push({ path, message: "a business verdict needs a category (the reason it is excluded under)" });
  return r;
};
const personalShape = object({ label: string(), mcc: mccList(), match: optional(regex()) });
const allowShape = object({ note: string(), match: optional(regex()), card: optional(regex()), mcc: mccList() });

/** A personal rule needs a code or a pattern; an allow exception needs at least one condition (none would allow all). */
export const personalSchema = object({
  rules: list<PersonalRule>((v, path, issues) => {
    const r = personalShape(v, path, issues);
    if (!r.match && r.mcc.length === 0) issues.push({ path, message: "needs mcc or match" });
    return r;
  }),
  allow: list<AllowRule>((v, path, issues) => {
    const r = allowShape(v, path, issues);
    if (!r.match && !r.card && r.mcc.length === 0) issues.push({ path, message: "needs at least one of match, card, mcc (none would allow every personal-looking charge)" });
    return r;
  }),
});

/** An exclude rule needs at least one condition; a rule with none would exclude everything. */
export const excludeRuleSchema: Schema<ExcludeRule> = (v, path, issues: Issue[]) => {
  const r = excludeShape(v, path, issues);
  if (!r.match && !r.card && r.mcc.length === 0) issues.push({ path, message: "needs at least one of match, card, mcc (min_amount alone would exclude every large charge)" });
  return r;
};

const test = (pattern: string, ...texts: string[]) => {
  const re = new RegExp(pattern, "i");
  return texts.some((t) => t && re.test(t));
};

function mccIn(code: string | null, ranges: string[]): boolean {
  if (!code || !/^\d{4}$/.test(code)) return false;
  const n = Number(code);
  return ranges.some((r) => {
    const [lo, hi = lo] = r.split("-").map(Number);
    return n >= lo && n <= hi;
  });
}

/** Every condition the rule gives holds for the charge (exclude rules and allow exceptions). */
function matchesAll(c: ChargeIdentity, r: Pick<ExcludeRule, "match" | "card" | "mcc" | "min_amount">): boolean {
  if (r.match && !test(r.match, c.descriptor, c.merchantName)) return false;
  if (r.card && !(c.cardName && test(r.card, c.cardName))) return false;
  if (r.mcc.length && !mccIn(c.mcc, r.mcc)) return false;
  if (r.min_amount != null && !(c.amount != null && Math.abs(c.amount) >= r.min_amount)) return false;
  return true;
}

/**
 * The descriptor without reference numbers, phone numbers and store ids ("NOTION 621E9B00-0037" -> "NOTION",
 * "SPACESHIP.COM* ER4YJO" -> "SPACESHIP.COM"), so one product's charges land on one line item.
 */
export function cleanDescriptor(descriptor: string): string {
  return descriptor
    .split(/\s+/)
    .filter((tok) => !(/\d/.test(tok) && tok.replace(/[^A-Za-z0-9]/g, "").length >= 4))
    .join(" ")
    .replace(/[\s*#:,\-]+$/, "")
    .trim();
}

/** The line item of a service charge: a configured plan or product, else the cleaned descriptor. */
function itemFor(c: ChargeIdentity, rule: MerchantRule): ContributorRef {
  const named = rule.items.find((i) => test(i.match, c.descriptor));
  if (named) return { kind: "sku", id: named.name, name: named.name };
  const label = cleanDescriptor(c.descriptor) || c.merchantName || "(unknown merchant)";
  return { kind: "other", id: label, name: label };
}

/**
 * The personal rule a charge matches and why ("drugstore (MCC 5912)", "groceries (merchant)"), or null: no rule
 * matches, or an allow exception names it as business use.
 */
export function personalLooking(c: ChargeIdentity, p: PersonalOptions | undefined): { label: string; detail: string } | null {
  if (!p) return null;
  for (const r of p.rules) {
    const byMcc = r.mcc.length > 0 && mccIn(c.mcc, r.mcc);
    if (!byMcc && !(r.match && test(r.match, c.descriptor, c.merchantName))) continue;
    if (p.allow.some((a) => matchesAll(c, a))) return null;
    return { label: r.label, detail: byMcc ? `${r.label} (MCC ${c.mcc})` : `${r.label} (merchant)` };
  }
  return null;
}

/** Patterns are validated by the options schema (config check), so they compile here. */
export function classifyCharge(c: ChargeIdentity, o: ClassifyOptions): Classification {
  // A reviewed charge is what the reviewer said, before every rule.
  const reviewed = c.id ? o.reviewed?.find((r) => r.id === c.id) : undefined;
  if (reviewed?.verdict === "business") return { disposition: "excluded", reason: reviewed.category ?? "reviewed business", detail: `reviewed: ${reviewed.note}` };
  if (reviewed?.verdict === "personal") return { disposition: "excluded", reason: PERSONAL_REASON, detail: `reviewed: ${reviewed.note}` };
  // Exclusions marked `first` win over merchant rules; every other exclusion only catches what no merchant rule maps.
  const early = o.exclude.find((r) => r.first && matchesAll(c, r));
  if (early) return { disposition: "excluded", reason: early.reason };
  const rule = o.merchants.find((r) => test(r.match, c.descriptor, c.merchantName) && (!r.card || (c.cardName != null && test(r.card, c.cardName))));
  if (rule) return { disposition: "service", service: rule.service, item: itemFor(c, rule) };
  const personal = personalLooking(c, o.personal);
  if (personal) return { disposition: "excluded", reason: PERSONAL_REASON, detail: personal.detail };
  const ex = o.exclude.find((r) => !r.first && matchesAll(c, r));
  if (ex) return { disposition: "excluded", reason: ex.reason };
  return { disposition: "unclassified" };
}
