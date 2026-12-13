-- Raw store: every vendor record a connector reads, as the vendor sent it, so facts and classifications can be
-- rebuilt (rederive) without calling the vendor again, and collect only re-reads days that can still change.
create table raw_record (
  connector text not null,
  -- What the record is, e.g. brex.transaction, brex.card, aws.usage, depot.jobs.
  kind text not null,
  -- The vendor's natural key: a transaction or card id, or a day plus its dimensions (a cost bucket).
  key text not null,
  -- The vendor day the record belongs to; null for metadata (cards, API keys, account names).
  day date,
  payload jsonb not null,
  -- sha256 of the payload with sorted keys: a re-read that changes nothing keeps changed_at.
  hash text not null,
  fetched_at timestamptz not null default now(),
  changed_at timestamptz not null default now(),
  primary key (connector, kind, key)
);
create index raw_record_day on raw_record (connector, day);

-- Each completed vendor read: the days it covered. The union is what the raw store holds; the newest `to_day`
-- is the high-water mark the next read starts from (less the connector's settlement lookback).
create table raw_fetch (
  id bigserial primary key,
  connector text not null,
  from_day date not null,
  to_day date not null,
  -- Kinds read completely for those days: stored records of these kinds the read no longer has were removed.
  kinds text[] not null,
  records integer not null,
  mode text not null,
  fetched_at timestamptz not null default now()
);
create index raw_fetch_connector on raw_fetch (connector, to_day desc);
