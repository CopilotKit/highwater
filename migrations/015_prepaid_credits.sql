-- A service an admin marked "prepaid credits" on the month-end page (dashboard/v2/index.ts prepaidCreditsEndpoint): its
-- card charges and invoices are credit purchases, shown as bought, used and balance (month-end.ts prepaidLedger), and no
-- longer counted as the month's spend or accrual. One row per marked service; unmarking deletes the row. set_by is the
-- admin's email.
create table if not exists prepaid_credits (
  service_id text primary key,
  set_by text not null,
  set_at timestamptz not null default now()
);

-- Written through the web's review login, as always_accrue (014); the read-only login reads it. Where a login does not
-- exist, nothing.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'highwater_review') then
    grant select, insert, update, delete on prepaid_credits to highwater_review;
  end if;
  if exists (select 1 from pg_roles where rolname = 'highwater_ro') then
    grant select on prepaid_credits to highwater_ro;
  end if;
end
$$;
