-- ===========================================================================
-- Phase 09: the owner's dashboard.
--
-- One table. Everything the app shows already exists — leads, quotes,
-- follow_ups, events — and the whole phase is a second way to look at it, so
-- the only genuinely new fact is "who is allowed to log in, and what may they
-- see".
--
-- Two things are deliberately NOT here:
--
--   No sessions table. The session is a signed token in an httpOnly cookie,
--   the same mechanism as the report links, with the expiry inside the
--   signature. A session row would be a write on every request to a page
--   opened in a truck on bad signal, and a cleanup job forever.
--
--   No app_events table. Login frequency and which sections get opened are
--   already the shape of `events` — tenant_id, type, entity_id, meta — and a
--   second audit table would mean two places to look when a client goes quiet.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- owner_users - who may open the dashboard
-- ---------------------------------------------------------------------------
create table public.owner_users (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references public.tenants(id) on delete cascade,
  email         text not null,
  -- staff is the office manager. Same work queue, no revenue totals: what a
  -- business made last quarter is not something the owner necessarily wants
  -- on the screen when somebody borrows the tablet.
  role          text not null default 'owner' check (role in ('owner', 'staff')),
  name          text,
  -- Revoking access has to be instant, so the role and this flag are read from
  -- the row on every request rather than baked into the session token.
  disabled_at   timestamptz,
  last_login_at timestamptz,
  login_count   int not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- Case-insensitive: people type Ray@ and ray@ on different days and expect to
-- be the same person.
create unique index owner_users_tenant_email_uniq
  on public.owner_users (tenant_id, lower(email));

create index owner_users_email_idx on public.owner_users (lower(email));

comment on table public.owner_users is
  'The access list for the owner dashboard. business_profiles.owner_emails '
  'stays the notification list - who gets told about a lead is a different '
  'question from who may log in and read every customer phone number.';

create trigger owner_users_updated_at
  before update on public.owner_users
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Everyone already receiving lead notifications gets access
-- ---------------------------------------------------------------------------
-- They are already trusted with the contents of every lead — that is what the
-- notification email contains — so requiring a second, manual grant would be
-- ceremony rather than security.
insert into public.owner_users (tenant_id, email, role)
select bp.tenant_id, lower(email_value), 'owner'
  from public.business_profiles bp
  cross join lateral jsonb_array_elements_text(coalesce(bp.owner_emails, '[]'::jsonb))
       as t(email_value)
 where email_value is not null and email_value <> ''
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Tenancy
-- ---------------------------------------------------------------------------
alter table public.owner_users enable row level security;

create policy tenant_isolation on public.owner_users
  for all to public
  using (tenant_id = public.current_tenant_id())
  with check (tenant_id = public.current_tenant_id());

grant select, insert, update, delete on public.owner_users to app_api;
