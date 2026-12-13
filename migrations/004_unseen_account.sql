-- "Paying an account we can't see" (spend/unseen.ts): each card charge to a service with its card, and the payments a
-- vendor account itself shows (a credit balance's purchased-to-date total, read each day). Derived from the raw store.
create table if not exists card_charge (
  connector text not null,
  external_id text not null,
  service_id text not null,
  day date not null,
  amount numeric(18, 6) not null,
  card text,
  card_last4 text,
  cardholder text,
  collected_at timestamptz not null default now(),
  primary key (connector, external_id)
);
create index if not exists card_charge_service_day on card_charge (service_id, day);

create table if not exists account_payment (
  connector text not null,
  external_id text not null,
  service_id text not null,
  day date not null,
  amount numeric(18, 6) not null,
  cumulative boolean not null,
  collected_at timestamptz not null default now(),
  primary key (connector, external_id)
);
create index if not exists account_payment_service_day on account_payment (service_id, day);
