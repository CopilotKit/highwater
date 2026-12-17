-- Parts of a good read that failed (one Railway project's month): "<what> <from>..<to>: <error>", joined by "; ".
-- Null when the read had none. The digest and the dashboard's source health show it; the next run reads those days again.
alter table collector_run add column if not exists gaps text;
