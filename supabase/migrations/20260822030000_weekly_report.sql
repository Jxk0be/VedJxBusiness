-- ===========================================================================
-- Phase 05: the Monday report.
--
-- Three things land here:
--   report_runs   one row per report per week, so a report cannot be sent
--                 twice and so "did they get last Monday's?" is answerable
--   leads.outcome_*  proof that a human, not a model, decided a job was won
--   business_profiles.brand_*  enough of the client's visual language that
--                 the email does not look like it came from a vendor
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- report_runs
--
-- tenant_id is nullable on purpose: the internal digest is one row covering
-- every tenant at once. RLS then hides those rows from every tenant, since
-- `null = current_tenant_id()` is null, never true.
-- ---------------------------------------------------------------------------
create table public.report_runs (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid references public.tenants(id) on delete cascade,
  kind            text not null default 'weekly_owner'
                    check (kind in ('weekly_owner', 'internal_digest')),
  /** Monday of the reported week, in the recipient's local timezone. */
  week_start      date not null,
  period_start    timestamptz not null,
  period_end      timestamptz not null,
  stats           jsonb not null default '{}'::jsonb,
  recipients      jsonb not null default '[]'::jsonb,
  message_id      uuid references public.messages(id) on delete set null,
  sent_at         timestamptz,
  skipped_reason  text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

comment on table public.report_runs is
  'One row per report per week. Claimed before the send, stamped sent_at after, '
  'so a replayed job finds the claim and a crashed one can finish it.';

-- Two partial indexes rather than one with NULLS NOT DISTINCT, which needs PG15.
create unique index report_runs_tenant_week_uniq
  on public.report_runs (tenant_id, kind, week_start)
  where tenant_id is not null;

create unique index report_runs_internal_week_uniq
  on public.report_runs (kind, week_start)
  where tenant_id is null;

create index report_runs_tenant_sent_idx
  on public.report_runs (tenant_id, sent_at desc);

create trigger report_runs_set_updated_at
  before update on public.report_runs
  for each row execute function public.set_updated_at();

alter table public.report_runs enable row level security;

create policy tenant_isolation on public.report_runs
  for all to public
  using (tenant_id = public.current_tenant_id())
  with check (tenant_id = public.current_tenant_id());

grant select, insert, update, delete on public.report_runs to app_api;

-- ---------------------------------------------------------------------------
-- Who decided this job was won.
--
-- Attributed revenue is the entire renewal argument, so the number must only
-- ever contain jobs a human explicitly marked. est_value_cents alone is not
-- enough proof: a bad import or a future dashboard bug could fill it. The sum
-- reads `where status = 'won' and outcome_marked_at is not null`, which no
-- code path can satisfy by accident.
-- ---------------------------------------------------------------------------
alter table public.leads
  add column outcome_marked_at timestamptz,
  add column outcome_source text
    check (outcome_source in ('owner_link', 'dashboard', 'api'));

comment on column public.leads.outcome_marked_at is
  'Set only when a person marked the outcome. Gates attributed revenue.';

create index leads_attributed_revenue_idx
  on public.leads (tenant_id, status)
  where outcome_marked_at is not null;

-- ---------------------------------------------------------------------------
-- Enough branding that the report reads as the client's, not the vendor's.
-- Both optional; the report falls back to a neutral palette.
-- ---------------------------------------------------------------------------
alter table public.business_profiles
  add column brand_color text
    check (brand_color is null or brand_color ~ '^#[0-9a-fA-F]{6}$'),
  add column logo_url text;
