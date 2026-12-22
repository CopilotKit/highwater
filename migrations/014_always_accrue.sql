-- A service an admin marked "always accrue" on the month-end page (dashboard/v2/index.ts alwaysAccrueEndpoint): its amount to accrue
-- counts in the month-end total even when it is under the accrual threshold (month-end.ts ACCRUAL_THRESHOLD). One row
-- per marked service; unmarking deletes the row. set_by is the admin's email.
create table if not exists always_accrue (
  service_id text primary key,
  set_by text not null,
  set_at timestamptz not null default now()
);

-- The web writes it through its review login (docs/deploy.md "Database logins": highwater_review), as with flag_review
-- (013). Where that login exists, give it the table here, so no grant is run by hand; where it does not, nothing. The
-- read-only login reads it (its default privileges cover new tables; granted here too where it exists).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'highwater_review') then
    grant select, insert, update, delete on always_accrue to highwater_review;
  end if;
  if exists (select 1 from pg_roles where rolname = 'highwater_ro') then
    grant select on always_accrue to highwater_ro;
  end if;
end
$$;
