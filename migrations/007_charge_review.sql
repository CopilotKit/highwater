-- A person's answer about one card charge, given in the dashboard (the [X] on a personal-looking charge: "Mark as
-- company"), by the card vendor's transaction id. Every derive reads these with the config's reviewed_charges
-- (classify.ts mergeReviews: the config wins for a charge both name). The web writes them through its review login.
create table if not exists charge_review (
  id text primary key,
  verdict text not null check (verdict in ('business', 'personal')),
  category text,
  note text not null default '',
  reviewed_by text not null,
  reviewed_at timestamptz not null default now()
);
