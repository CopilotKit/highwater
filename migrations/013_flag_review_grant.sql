-- The review login (docs/deploy.md "Database logins": highwater_review) stores the finance reviewers' digest
-- decisions in flag_review (012). Where that login exists, give it flag_review here, so no grant is run by hand; where
-- it does not, nothing. A login created later still gets the grant from docs/deploy.md.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'highwater_review') then
    grant select, insert, update on flag_review to highwater_review;
  end if;
end
$$;
