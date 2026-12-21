-- A finance reviewer's decision on a personal-looking charge, from the buttons on their private Slack digest
-- (personal-review.ts): "Looks fine" (cleared) or "Follow up" (follow_up). A charge with a decision is never listed
-- again. It does not change how the charge is counted: "Mark as company" on the dashboard (charge_review) does that.
-- The web writes it through its review login; reviewed_by is the reviewer's Slack user id.
create table if not exists flag_review (
  id text primary key,
  decision text not null check (decision in ('cleared', 'follow_up')),
  reviewed_by text not null,
  reviewed_at timestamptz not null default now()
);

-- Each personal-looking charge a reviewer digest has listed, and when it was first listed: the digest goes out only
-- on a day with a charge it has not listed before.
create table if not exists flag_digest_item (
  id text primary key,
  first_sent_at timestamptz not null default now()
);
