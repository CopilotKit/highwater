-- The MCP server (src/mcp): OAuth clients, codes, grants, tokens, the audit log and operate action requests.
-- The web service reads and writes them as the highwater_mcp login (docs/deploy.md), which only inserts into mcp_audit
-- and never deletes; the collector (the schema owner) updates mcp_action_request and deletes old rows.
-- Time columns have no now() default: the app writes its clock's time.

create table mcp_client (
  client_id text primary key,
  name text not null check (length(name) <= 64),  -- given by the client; shown escaped, as unverified
  redirect_uris text[] not null,
  grant_types text[] not null default '{authorization_code,refresh_token}',  -- as registered; /oauth/token and /oauth/device_authorization refuse any other, except refresh_token, which every grant's client may use
  registered_ip_hash text,
  created_at timestamptz not null,
  last_used_at timestamptz              -- set at token issue and refresh
);

-- One-use authorization code, written at consent, consumed at /oauth/token. No grant exists until exchange.
create table mcp_auth_code (
  hash bytea primary key,               -- sha256 of the code
  client_id text not null references mcp_client (client_id),
  person text not null,                 -- normalized email
  domain text not null,                 -- hosted domain from the sealed session (set from the verified ID token at sign-in)
  scopes text[] not null,
  code_challenge text not null,         -- S256 only
  redirect_uri text not null,           -- must match exactly at exchange
  resource text not null,               -- RFC 8707; must equal this server's /mcp URL
  expires_at timestamptz not null,      -- 60 seconds after consent
  used_at timestamptz
);

-- Device authorization grant (RFC 8628). Pending until the owner approves on /oauth/device; then claimed once, like mcp_auth_code.
create table mcp_device_code (
  hash bytea primary key,               -- sha256 of the device code
  user_code text not null unique,       -- short code the person types
  client_id text not null references mcp_client (client_id),
  scopes text[] not null,               -- requested; replaced by the approved scopes at consent
  resource text not null,
  expires_at timestamptz not null,
  person text,                          -- set at approval
  domain text,                          -- set at approval, from the sealed session
  approved_at timestamptz,
  denied_at timestamptz,
  last_polled_at timestamptz,           -- for slow_down
  used_at timestamptz
);

-- Created at code or device-code exchange, active from creation.
create table mcp_grant (
  id bigserial primary key,
  client_id text not null references mcp_client (client_id),
  person text not null,                 -- normalized email
  domain text not null,                 -- re-checked with denialFor on every call
  scopes text[] not null,
  resource text not null,               -- audience; tokens of this grant work only there
  created_at timestamptz not null,
  expires_at timestamptz not null,      -- created_at + grant_max_days; never extended
  last_used_at timestamptz not null,    -- set at creation, each refresh, and each /mcp call (at most once a minute); idle expiry: last_used_at + idle_grant_days
  revoked_at timestamptz,
  revoked_reason text                   -- user, admin, client, refresh_reuse
);

create table mcp_token (
  hash bytea primary key,               -- sha256 of the token
  grant_id bigint not null references mcp_grant (id),
  kind text not null check (kind in ('access', 'refresh')),  -- every lookup filters on it
  expires_at timestamptz not null,      -- never past the grant's expires_at
  used_at timestamptz                   -- refresh: one use only
);
create index mcp_token_grant on mcp_token (grant_id);

create table mcp_audit (
  id bigserial primary key,
  -- One tools/call (or per-grant 429; the per-address and global 429s write no row): the app's uuid, shared by its
  -- first row and the follow-up row (delivered false) written when the answer's release fails after the first row;
  -- the app always sets it (the default only covers hand-written rows).
  call_id uuid not null default gen_random_uuid(),
  at timestamptz not null,
  grant_id bigint,
  client_id text,
  person text,
  tool text not null,
  args jsonb not null default '{}',
  outcome text not null,
  rows integer not null default 0,      -- the rows the tool produced, on every path (also an error after the run, and a result over max_rows); not what reached the client
  admin boolean not null default false,
  ran boolean not null,                 -- the tool ran (an operate tool may have committed), whatever reached the client
  delivered boolean not null,           -- written before the answer leaves: true, the answer this row records was released to the connection; false, the client left first, it was cut off, or the fixed 500 went instead. A later row with the same call_id and delivered false: the release failed after this row was written
  ms integer not null
);
create index mcp_audit_at on mcp_audit (at);

-- Operate actions. Written by highwater_mcp, applied by the collector.
create table mcp_action_request (
  id bigserial primary key,
  at timestamptz not null,
  grant_id bigint not null references mcp_grant (id),  -- the requester; no person column (who acted is in mcp_audit)
  action text not null check (action in ('collect', 'acknowledge')),
  connector text,                       -- collect: optional connector id
  alert_id bigint,                      -- acknowledge: the numeric alert id
  state text not null check (state in ('queued', 'running', 'done', 'failed')),
  result text,                          -- a fixed code, never vendor text
  started_at timestamptz,
  finished_at timestamptz
);
create index mcp_action_request_state on mcp_action_request (state, at);

-- The default privileges in production give highwater_ro select on every new table; take it back, in this same
-- transaction, so the grant never exists. Only when the role exists: an install without it still migrates.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'highwater_ro') then
    revoke all on mcp_client, mcp_auth_code, mcp_device_code, mcp_grant, mcp_token, mcp_audit, mcp_action_request from highwater_ro;
  end if;
end $$;
