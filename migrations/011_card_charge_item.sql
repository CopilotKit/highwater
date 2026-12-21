-- The line item each card charge landed on (the plan or product, e.g. "Claude Team extra usage"), so a card-paid
-- service's per-person breakdown keeps a plan apart from its extra usage. Nullable: older rows are filled on the next
-- read, or at once with `rederive --source <card connector>`.
alter table card_charge add column if not exists item text;
