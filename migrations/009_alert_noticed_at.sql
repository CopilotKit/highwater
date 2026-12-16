-- When the collector run that planned an alert's digest notice ran: "opened" on a digest-only check (week over week,
-- new spender), "closed" on any other (src/spend/notices.ts). The daily digest lists the alerts noticed since the
-- previous digest, so each change is listed once, by the digest after the run that noticed it, whatever its data day.
-- Written only by the collector (alert-store.ts markNoticed); null on an alert with no digest notice.
alter table alert add column if not exists noticed_at timestamptz;

-- Alerts from before this column: what the digest after the upgrade would have listed by the old date rule. An
-- announced alert closed on the last two vendor days with a reason that says it was fixed (not merged, aged out, or a
-- person's own close), at its close, and a digest-only alert opened in the last two days, when its row was made. The
-- previous digest bounds both, so neither is listed twice.
update alert set noticed_at = case
    when state = 'closed' then least(updated_at, (closed_on + 1)::timestamp at time zone 'UTC')
    else created_at
  end
where noticed_at is null
  and (
    (state = 'closed' and sent_level > 0 and closed_on >= current_date - 1
      and close_reason not in ('merged into the one alert for this payment problem', 'no new attempt for 7 days; not known to be fixed', 'closed', 're-baselined'))
    or (state in ('open', 'acknowledged') and check_name in ('week_over_week', 'new_spender') and created_at >= now() - interval '2 days')
  );
