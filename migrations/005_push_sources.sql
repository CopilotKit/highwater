-- Push sources (Connector.receive): sources that send to the web service instead of being read, today Claude Code's
-- OpenTelemetry usage metrics (POST /otlp/v1/metrics; metrics only, so no prompt, response or event content is ever
-- stored). Each push is a raw_record of its connector. The web service writes through its own ingest login, limited to
-- its connector's rows (deploy/README.md, "Push ingest login").

-- What a receiver keeps between pushes, per connector: e.g. the last point of each cumulative OTLP series, so a
-- running total is stored as its increment.
create table push_state (
  connector text not null,
  key text not null,
  value jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (connector, key)
);

-- Usage a source reports per local day (org time zone), person ('' when it named nobody), model, metric and type
-- ('' for cost): cost is USD at the source's own price, tokens are counts. Never money counted in spend_fact: what it
-- costs is billed elsewhere (Claude Code's usage, against the claude.ai Team plan's extra usage).
create table reported_usage (
  connector text not null,
  day date not null,
  person text not null,
  model text not null,
  metric text not null check (metric in ('cost', 'tokens')),
  type text not null,
  value numeric(24, 6) not null,
  updated_at timestamptz not null default now(),
  primary key (connector, day, person, model, metric, type)
);
create index reported_usage_day on reported_usage (day);
