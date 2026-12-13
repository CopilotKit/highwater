-- Personal-looking card charges are listed on the overview with the card and who holds it. Held charges keep the
-- card's last four, its holder (when known) and why the rule matched. Nullable: older rows are filled on the next read.
alter table held_charge add column if not exists card_last4 text;
alter table held_charge add column if not exists cardholder text;
alter table held_charge add column if not exists detail text;
create index if not exists held_charge_reason_day on held_charge (reason, day);
