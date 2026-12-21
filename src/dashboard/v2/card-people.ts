import type { CardPersonRow } from "../../db.ts";

/**
 * A card-paid service's "By person" section: its card charges over the days shown, by cardholder, then card, then line
 * item. The holder comes from the card ledger itself (card_owners, else the ledger user the card is issued to), so
 * nobody keeps a list. Cards stay apart under a holder (two ChatGPT workspaces on two cards are two rows), and line items
 * stay apart under a card (a plan and its extra usage are two rows, as the item rules name them). Pure: no I/O.
 *
 * Admins only (the caller never reads the rows for anyone else). Purchases only: card_charge keeps no refunds, so the
 * total can be above the service's net spend for the same days.
 */

export interface CardItem {
  /** The line item, or null when the charge predates the item column (migration 011) until its connector's rebuild. */
  item: string | null;
  charges: number;
  total: number;
}

export interface PersonCard {
  /** What keeps the card apart from the holder's others: the ledger's card id (never shown), else its label. */
  key: string;
  /** How the card is shown: its name and last four ("Team card ••4242"), or what of them is known. */
  label: string;
  charges: number;
  total: number;
  items: CardItem[];
}

export interface CardPerson {
  /** The cardholder, or "unknown" when the ledger does not say who holds the card. */
  holder: string;
  known: boolean;
  charges: number;
  total: number;
  cards: PersonCard[];
}

export interface CardPeopleSection {
  total: number;
  charges: number;
  people: CardPerson[];
}

/** "Team card ••4242", "card ••4242", "Team card", or "unnamed card". */
export function cardLabel(card: string | null, last4: string | null): string {
  const tail = last4 ? `••${last4}` : "";
  // A card without a name is named by its last four (or its id) by the ledger: say it once.
  if (card && last4 && card !== last4) return `${card} ${tail}`;
  if (last4) return `card ${tail}`;
  return card || "unnamed card";
}

const byTotal = <T extends { total: number }>(name: (x: T) => string) => (a: T, b: T) => b.total - a.total || name(a).localeCompare(name(b));

export function cardPeopleSection(rows: CardPersonRow[]): CardPeopleSection {
  const people = new Map<string, CardPerson>();
  for (const r of rows) {
    const holder = r.cardholder || "unknown";
    const p = people.get(holder) ?? { holder, known: !!r.cardholder, charges: 0, total: 0, cards: [] };
    const label = cardLabel(r.card, r.cardLast4);
    // Keyed by the ledger's card id: two cards with the same name and no last four are two rows. A row stored before the
    // id was recorded (until its connector's rebuild) falls back to the label.
    const key = r.cardId ? `id:${r.cardId}` : `label:${label}`;
    let c = p.cards.find((x) => x.key === key);
    if (!c) {
      c = { key, label, charges: 0, total: 0, items: [] };
      p.cards.push(c);
    }
    c.items.push({ item: r.item, charges: r.charges, total: r.total });
    c.charges += r.charges;
    c.total += r.total;
    p.charges += r.charges;
    p.total += r.total;
    people.set(holder, p);
  }
  const list = [...people.values()]
    .map((p) => ({ ...p, cards: p.cards.map((c) => ({ ...c, items: c.items.sort(byTotal((i) => i.item ?? "")) })).sort(byTotal((c) => c.label)) }))
    // The holders the ledger names first, biggest first; unknown holders last.
    .sort((a, b) => Number(b.known) - Number(a.known) || b.total - a.total || a.holder.localeCompare(b.holder));
  return { total: list.reduce((t, p) => t + p.total, 0), charges: list.reduce((t, p) => t + p.charges, 0), people: list };
}
