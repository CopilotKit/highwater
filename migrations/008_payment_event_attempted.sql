-- Whether a payment event's amount is what the merchant tried to charge. True on a card ledger's decline whose ledger
-- gave the attempted amount in USD whole cents; false on a card ledger's decline whose attempted amount is unknown (no
-- usable USD amount, only a $0.00 original amount, or one that does not read). Null on every other event, and on ledger
-- declines stored before this column until they are read again (Brex derive version 2 re-reads every decline still in
-- the raw store once); a ledger decline left null is graded as of unknown amount. Only a decline with a true here and
-- $0.00 tried is a card check. The check holds `attempted` to that meaning: true only on a USD decline whose amount is
-- not null and not negative (coalesce: a null currency or amount fails it, never passes as unknown). Whole cents cannot
-- be checked here (numeric(18,2) rounds a fraction of a cent to 0.00 before any check sees it); db.ts
-- upsertPaymentEvents holds that before the write.
alter table payment_event add column if not exists attempted boolean
  constraint payment_event_attempted_check check (attempted is not true or coalesce(type = 'declined' and amount >= 0 and currency = 'USD', false));
