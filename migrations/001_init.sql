-- highwater schema v1. Money is numeric (never float). Dates are the vendor's billing day.

create table category (
  id text primary key,
  name text not null,
  grp text not null check (grp in ('infrastructure', 'ai', 'tooling', 'business', 'other')),
  builtin boolean not null default false
);

create table service (
  id text primary key,
  name text not null,
  vendor text,
  category_id text not null default 'uncategorized' references category (id),
  cost_type text not null default 'metered' check (cost_type in ('metered', 'invoice', 'card')),
  primary_connector text,
  owner text,
  tags jsonb not null default '{}',
  declared boolean not null default false,
  updated_at timestamptz not null default now()
);

create table contributor (
  id bigserial primary key,
  service_id text not null references service (id),
  parent_id bigint references contributor (id),
  kind text not null check (kind in ('org', 'account', 'project', 'repo', 'sku', 'key', 'seat', 'card', 'other')),
  vendor_id text not null,
  name text not null,
  -- Ids of the path from the root, joined with ' > '. Unique per service.
  path_key text not null,
  owner text,
  tags jsonb not null default '{}',
  first_seen date,
  last_seen date,
  unique (service_id, path_key)
);

create table spend_fact (
  id bigserial primary key,
  contributor_id bigint not null references contributor (id),
  service_id text not null references service (id),
  connector text not null,
  day date not null,
  kind text not null check (kind in ('usage', 'credit', 'refund', 'tax')),
  basis text not null check (basis in ('usage', 'invoice', 'charge')),
  list_amount numeric(18, 6) not null,
  discount numeric(18, 6) not null default 0,
  net_amount numeric(18, 6) not null,
  currency text not null default 'USD',
  original_amount numeric(18, 6),
  fx_rate numeric(18, 8),
  quantity numeric(20, 6),
  unit text,
  provisional boolean not null default true,
  collected_at timestamptz not null default now(),
  unique (contributor_id, day, kind, connector)
);
create index spend_fact_day on spend_fact (day);
create index spend_fact_service_day on spend_fact (service_id, day);

create table spend_fact_revision (
  id bigserial primary key,
  fact_id bigint not null references spend_fact (id) on delete cascade,
  old_list numeric(18, 6) not null,
  old_net numeric(18, 6) not null,
  new_list numeric(18, 6) not null,
  new_net numeric(18, 6) not null,
  seen_at timestamptz not null default now()
);

create table budget (
  id bigserial primary key,
  scope jsonb not null,
  monthly numeric(18, 2) not null,
  daily_warn numeric(18, 2),
  origin text not null default 'config' check (origin in ('config', 'vendor', 'auto')),
  enforced_by_vendor boolean not null default false,
  updated_at timestamptz not null default now()
);

create table baseline (
  check_name text not null,
  scope_key text not null,
  value numeric(18, 6),
  window_days integer not null,
  frozen_since date,
  set_by text not null default 'check',
  updated_at timestamptz not null default now(),
  primary key (check_name, scope_key)
);

create table alert (
  id bigserial primary key,
  -- check|scope|opened day: one alert per scope and check episode.
  alert_key text not null unique,
  check_name text not null,
  scope_key text not null,
  scope_label text not null,
  level smallint not null,
  peak_level smallint not null,
  sent_level smallint not null default 0,
  state text not null default 'open' check (state in ('open', 'acknowledged', 'closed', 're-baselined')),
  opened_on date not null,
  last_flagged_on date not null,
  closed_on date,
  close_reason text,
  action_on date,
  action_by text,
  evidence jsonb not null default '{}',
  owner text,
  notion_page_id text,
  last_sent_at timestamptz,
  last_sent_day date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index alert_open on alert (state) where state in ('open', 'acknowledged');

create table payment_event (
  id bigserial primary key,
  connector text not null,
  external_id text not null,
  vendor text not null,
  type text not null check (type in ('succeeded', 'failed', 'declined', 'past_due', 'limit_warning', 'refund')),
  amount numeric(18, 2),
  currency text,
  card text,
  summary text not null default '',
  seen_at timestamptz not null,
  unique (connector, external_id)
);

create table card (
  connector text not null,
  external_id text not null,
  name text not null,
  limit_amount numeric(18, 2),
  available numeric(18, 2),
  period text,
  currency text not null default 'USD',
  service_id text references service (id),
  updated_at timestamptz not null default now(),
  primary key (connector, external_id)
);

create table collector_run (
  id bigserial primary key,
  connector text not null,
  started_at timestamptz not null,
  finished_at timestamptz,
  ok boolean,
  error text,
  rows integer not null default 0,
  unparsed integer not null default 0,
  newest_day date
);
create index collector_run_connector on collector_run (connector, started_at desc);

-- Once-only markers, e.g. digest#2026-12-12.
create table marker (
  name text primary key,
  created_at timestamptz not null default now()
);

-- Key-value state with optional expiry: the AI key runway monitor (same layout as its file store)
-- and collect (failure counters and other small state) both use it.
create table kv (
  pk text not null,
  sk text not null,
  data text not null,
  expires_at bigint,
  primary key (pk, sk)
);
