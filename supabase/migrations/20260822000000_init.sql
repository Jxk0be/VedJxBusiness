-- ===========================================================================
-- LeadLine - initial schema
--
-- Tenancy model
-- -------------
-- Every table carries tenant_id and has RLS enabled with a single policy
-- scoping rows to current_setting('app.tenant_id').
--
-- The API connects with an owner-level role but immediately does, inside a
-- transaction:
--     SET LOCAL ROLE app_api;            -- non-owner, no BYPASSRLS
--     SELECT set_tenant_context($1);     -- transaction-local app.tenant_id
-- so RLS is live for every request-scoped query. Admin work (migrations,
-- seeding, cross-tenant reporting) runs as the owner and bypasses RLS on
-- purpose. RLS is the seatbelt, not the steering.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Least-privilege role the API runs as
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_api') then
    create role app_api nologin noinherit;
  end if;
end
$$;

do $$
begin
  execute format('grant app_api to %I', current_user);
exception when others then null;
end
$$;

grant usage on schema public to app_api;

-- ---------------------------------------------------------------------------
-- Tenant context helpers
-- ---------------------------------------------------------------------------
create or replace function public.set_tenant_context(p_tenant_id uuid)
returns void language sql volatile as $$
  select set_config('app.tenant_id', p_tenant_id::text, true);
$$;

comment on function public.set_tenant_context(uuid) is
  'Sets app.tenant_id for the current transaction. Must be called inside one.';

create or replace function public.current_tenant_id()
returns uuid language sql stable as $$
  select nullif(current_setting('app.tenant_id', true), '')::uuid;
$$;

create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end
$$;

-- ---------------------------------------------------------------------------
-- tenants
-- ---------------------------------------------------------------------------
create table public.tenants (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  slug        text not null unique,
  domain      text unique,
  site_key    text not null unique default encode(gen_random_bytes(18), 'hex'),
  status      text not null default 'active'
                check (status in ('active', 'paused', 'onboarding', 'cancelled')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

comment on column public.tenants.site_key is
  'Public key embedded in the client site snippet; maps a form post to a tenant.';

-- ---------------------------------------------------------------------------
-- business_profiles - the derived config that makes onboarding 10 minutes
-- ---------------------------------------------------------------------------
create table public.business_profiles (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null unique references public.tenants(id) on delete cascade,
  services            jsonb not null default '[]'::jsonb,
  service_area        jsonb not null default '{}'::jsonb,
  business_hours      jsonb not null default '{}'::jsonb,
  timezone            text  not null default 'America/New_York',
  tone_notes          text,
  faq                 jsonb not null default '[]'::jsonb,
  emergency_criteria  jsonb not null default '[]'::jsonb,
  pricing_language    text,
  owner_emails        jsonb not null default '[]'::jsonb,
  ai_replies_enabled  boolean not null default true,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- leads
-- ---------------------------------------------------------------------------
create table public.leads (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          uuid not null references public.tenants(id) on delete cascade,
  source             text not null default 'web_form'
                       check (source in ('web_form', 'phone', 'manual', 'import')),
  name               text,
  email              text,
  phone              text,
  message            text,
  page_url           text,
  consent_text       text,
  user_agent         text,
  ip_hash            text,
  service_type       text,
  urgency            text check (urgency in ('emergency','urgent','routine','price_shopping')),
  est_value_cents    bigint,
  status             text not null default 'new'
                       check (status in ('new', 'contacted', 'won', 'lost', 'spam')),
  received_at        timestamptz not null default now(),
  first_response_at  timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- messages
-- ---------------------------------------------------------------------------
create table public.messages (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references public.tenants(id) on delete cascade,
  lead_id              uuid references public.leads(id) on delete cascade,
  direction            text not null check (direction in ('inbound', 'outbound')),
  channel              text not null default 'email'
                         check (channel in ('email', 'sms', 'web')),
  subject              text,
  body                 text,
  body_html            text,
  provider_message_id  text,
  in_reply_to          text,
  idempotency_key      text,
  sent_at              timestamptz,
  created_at           timestamptz not null default now()
);

create unique index messages_idempotency_key_uniq
  on public.messages (tenant_id, idempotency_key)
  where idempotency_key is not null;

-- ---------------------------------------------------------------------------
-- quotes
-- ---------------------------------------------------------------------------
create table public.quotes (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references public.tenants(id) on delete cascade,
  lead_id         uuid references public.leads(id) on delete set null,
  customer_name   text,
  customer_email  text,
  amount_cents    bigint,
  service         text,
  sent_at         timestamptz,
  status          text not null default 'open'
                    check (status in ('open', 'won', 'lost', 'expired')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- follow_ups
-- ---------------------------------------------------------------------------
create table public.follow_ups (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references public.tenants(id) on delete cascade,
  quote_id       uuid not null references public.quotes(id) on delete cascade,
  scheduled_for  timestamptz not null,
  sent_at        timestamptz,
  sequence_step  smallint not null check (sequence_step between 1 and 5),
  status         text not null default 'pending'
                   check (status in ('pending','sent','skipped','cancelled','failed')),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (quote_id, sequence_step)
);

-- ---------------------------------------------------------------------------
-- jobs - everything slow is a row in here
-- ---------------------------------------------------------------------------
create table public.jobs (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references public.tenants(id) on delete cascade,
  type         text not null,
  payload      jsonb not null default '{}'::jsonb,
  status       text not null default 'pending'
                 check (status in ('pending', 'running', 'done', 'failed')),
  attempts     int not null default 0,
  max_attempts int not null default 5,
  run_after    timestamptz not null default now(),
  started_at   timestamptz,
  finished_at  timestamptz,
  last_error   text,
  dedupe_key   text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create unique index jobs_dedupe_key_uniq
  on public.jobs (tenant_id, dedupe_key)
  where dedupe_key is not null and status in ('pending', 'running');

-- ---------------------------------------------------------------------------
-- events - the audit trail every report reads from
-- ---------------------------------------------------------------------------
create table public.events (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references public.tenants(id) on delete cascade,
  type        text not null,
  entity_id   uuid,
  meta        jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------
create index leads_tenant_received_idx on public.leads (tenant_id, received_at desc);
create index leads_tenant_status_idx   on public.leads (tenant_id, status);
create index jobs_claim_idx            on public.jobs (status, run_after);
create index jobs_tenant_type_idx      on public.jobs (tenant_id, type);
create index follow_ups_due_idx        on public.follow_ups (status, scheduled_for);
create index messages_lead_idx         on public.messages (tenant_id, lead_id, created_at);
create index messages_provider_id_idx  on public.messages (provider_message_id);
create index quotes_tenant_status_idx  on public.quotes (tenant_id, status);
create index events_tenant_created_idx on public.events (tenant_id, created_at desc);
create index events_tenant_type_idx    on public.events (tenant_id, type);

-- ---------------------------------------------------------------------------
-- updated_at triggers
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['tenants','business_profiles','leads','quotes','follow_ups','jobs']
  loop
    execute format(
      'create trigger %I before update on public.%I
         for each row execute function public.set_updated_at()',
      t || '_set_updated_at', t);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- Row level security - every table, no exceptions
-- ---------------------------------------------------------------------------
alter table public.tenants           enable row level security;
alter table public.business_profiles enable row level security;
alter table public.leads             enable row level security;
alter table public.messages          enable row level security;
alter table public.quotes            enable row level security;
alter table public.follow_ups        enable row level security;
alter table public.jobs              enable row level security;
alter table public.events            enable row level security;

create policy tenant_isolation on public.tenants
  for all to public
  using (id = public.current_tenant_id())
  with check (id = public.current_tenant_id());

do $$
declare t text;
begin
  foreach t in array array['business_profiles','leads','messages','quotes',
                           'follow_ups','jobs','events']
  loop
    execute format(
      'create policy tenant_isolation on public.%I
         for all to public
         using (tenant_id = public.current_tenant_id())
         with check (tenant_id = public.current_tenant_id())', t);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- Grants for the request-scoped role
-- ---------------------------------------------------------------------------
grant select, insert, update, delete on all tables in schema public to app_api;
grant usage, select on all sequences in schema public to app_api;
grant execute on function public.set_tenant_context(uuid) to app_api;
grant execute on function public.current_tenant_id() to app_api;

alter default privileges in schema public
  grant select, insert, update, delete on tables to app_api;
alter default privileges in schema public
  grant usage, select on sequences to app_api;
