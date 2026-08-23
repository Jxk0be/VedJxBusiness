-- ===========================================================================
-- Phase 07: after hours, and the intake page.
--
-- Mostly a routing rule on phase 04, which is why it is cheap to build and
-- sounds expensive. The parts that need storage:
--
--   holidays        so "closed" means closed on Christmas, not just Sundays
--   after_hours     decided once, at answer time, and never recomputed
--   intake_*        what the customer told us at 9pm while nobody was awake
-- ===========================================================================

alter table public.business_profiles
  -- ['2026-12-25', '2026-07-04'] - dates the office is shut regardless of the
  -- weekly pattern. Without these, the one lead that arrives on Christmas gets
  -- a cheerful "we are open" reply.
  add column holidays jsonb not null default '[]'::jsonb,
  -- What we promise an after-hours caller. Left null, the reply falls back to
  -- the next opening time computed from business_hours.
  add column after_hours_promise text,
  -- Kill switch, matching ai_replies_enabled. Off means every out-of-hours
  -- lead takes the ordinary daytime path.
  add column after_hours_enabled boolean not null default true;

comment on column public.business_profiles.holidays is
  'ISO dates the business is closed. Checked before the weekly hours pattern.';

-- ---------------------------------------------------------------------------
-- What the lead itself carries.
-- ---------------------------------------------------------------------------
alter table public.leads
  -- Decided when the lead was answered, against the hours in force at that
  -- moment. Storing it means an owner editing their hours in November cannot
  -- silently rewrite what September's report said.
  add column after_hours boolean,

  -- Everything the intake page collects. Each one is written the moment it is
  -- answered, so a customer who gives up halfway still leaves something useful
  -- behind - which is the whole reason the page saves as it goes.
  add column service_address    text,
  add column equipment          jsonb,
  add column intake_notes       text,
  add column callback_window    text,
  add column photos             jsonb not null default '[]'::jsonb,
  add column intake_started_at   timestamptz,
  add column intake_completed_at timestamptz,

  -- Set when the [URGENT] alert goes out, so a replayed job cannot send a
  -- second one at 3am.
  add column urgent_alert_sent_at timestamptz;

create index leads_after_hours_idx
  on public.leads (tenant_id, received_at desc)
  where after_hours = true;

create index leads_intake_idx
  on public.leads (tenant_id, intake_completed_at)
  where intake_started_at is not null;

comment on column public.leads.after_hours is
  'Null for leads answered before phase 07; the report falls back to computing '
  'it from business_hours for those.';
