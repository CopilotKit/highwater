-- A card decline names the card it was tried on (its last four and holder, admin only on the dashboard) and why it
-- was declined, in plain words. Nullable: other payment events and older rows have none; declines are filled on the
-- next read.
alter table payment_event add column if not exists card_last4 text;
alter table payment_event add column if not exists cardholder text;
alter table payment_event add column if not exists reason text;
