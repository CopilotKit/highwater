-- The line item each card charge landed on (the plan or product, e.g. "Claude Team extra usage"), so a card-paid
-- service's per-person breakdown keeps a plan apart from its extra usage, and the ledger's own id of the card it was
-- paid with, so two cards of one holder with the same name stay two rows. Nullable: each card connector's derive-version
-- rebuild fills the stored rows once, from the raw store.
alter table card_charge add column if not exists item text;
alter table card_charge add column if not exists card_id text;
