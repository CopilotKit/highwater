-- Services model: a service is what we pay for; a card is only how we pay. Card charges that belong to no
-- service (excluded non-operational spend, or a merchant no rule maps yet) are held here, never counted.
create table held_charge (
  connector text not null,
  external_id text not null,
  day date not null,
  merchant text not null,
  mcc text,
  card text,
  amount numeric(18, 6) not null,
  currency text not null default 'USD',
  disposition text not null check (disposition in ('excluded', 'unclassified')),
  reason text,
  collected_at timestamptz not null default now(),
  primary key (connector, external_id)
);
create index held_charge_day on held_charge (disposition, day);

-- Card charges were stored as card > merchant under a catch-all service. Those rows are re-read from the
-- card vendor in the new shape: drop them and their connectors' run history, so the next collect backfills
-- them from collect.backfill_from (the vendor keeps every charge; nothing is lost). Idempotent.
create temporary table old_card_node on commit drop as
  select id from contributor where kind = 'card'
  union
  select id from contributor where parent_id in (select id from contributor where kind = 'card');

delete from collector_run where connector in (select distinct connector from spend_fact where contributor_id in (select id from old_card_node));
delete from spend_fact where contributor_id in (select id from old_card_node);
delete from contributor where id in (select id from old_card_node) and kind <> 'card';
delete from contributor where kind = 'card';
-- Services only the old rows made (never declared in config) and now empty.
delete from service s
where not s.declared
  and not exists (select 1 from spend_fact f where f.service_id = s.id)
  and not exists (select 1 from contributor c where c.service_id = s.id)
  and not exists (select 1 from card k where k.service_id = s.id);
