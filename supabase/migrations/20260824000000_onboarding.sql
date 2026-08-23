-- ===========================================================================
-- Phase 08: ten-minute onboarding, and the internal ops dashboard.
--
-- Two ideas here.
--
--   1. A crawled profile is a *draft*. The model reads thirty pages of
--      someone's website and guesses at their hours, their trade and their
--      voice. That guess drives every reply the business sends for the next
--      year, so it lands in profile_drafts and the tenant row points at it
--      until a person has read it. Nothing crawled is ever live on arrival.
--
--   2. Onboarding state is mostly derived, not stored. Domain verified, DNS
--      passing and first lead round-tripped are already facts in other tables;
--      copying them into a checklist table would just create a second version
--      of the truth that can drift. Only the snippet check needs a column,
--      because "we fetched their homepage and saw the tag" is not recorded
--      anywhere else.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- profile_drafts - what the crawler thinks the business is
-- ---------------------------------------------------------------------------
create table public.profile_drafts (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references public.tenants(id) on delete cascade,
  -- The site this was read off. Kept per draft: re-crawling after a redesign
  -- should not silently overwrite what the previous crawl found.
  source_domain text not null,
  status        text not null default 'draft'
                  check (status in ('draft', 'approved', 'rejected')),
  -- The proposed business_profiles payload, same shape as the live row.
  profile       jsonb not null default '{}'::jsonb,
  -- One entry per crawled page: url, title, chars, text. The dashboard shows
  -- the draft beside these, because "where did it get 'we service Maryville'
  -- from" is the only question worth asking while reviewing one.
  sources       jsonb not null default '[]'::jsonb,
  -- What the model said about its own work: which fields it guessed at, what
  -- it could not find. Read it before trusting the hours.
  model_notes   text,
  model         text,
  pages_crawled int not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  reviewed_at   timestamptz
);

create index profile_drafts_tenant_idx
  on public.profile_drafts (tenant_id, created_at desc);

comment on table public.profile_drafts is
  'Crawled business profiles awaiting review. Never read at send time - the '
  'live config is always business_profiles.';

create trigger profile_drafts_updated_at
  before update on public.profile_drafts
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- What the tenant row carries
-- ---------------------------------------------------------------------------
alter table public.tenants
  -- The draft awaiting review. Null once approved, so "is this tenant still
  -- half-configured" is one column and not a join.
  add column draft_profile_id uuid references public.profile_drafts(id) on delete set null,
  -- Last time we fetched their live site and found the capture snippet, and
  -- the last time we looked at all. Both matter: a site that used to have the
  -- tag and now does not is a broken client, not an unfinished one.
  add column snippet_seen_at    timestamptz,
  add column snippet_checked_at timestamptz;

-- ---------------------------------------------------------------------------
-- What the profile carries
-- ---------------------------------------------------------------------------
alter table public.business_profiles
  -- Set when a person has read the profile end to end. A crawled profile that
  -- has never been approved is the single most likely cause of a reply that
  -- embarrasses the client, so the dashboard leads with this.
  add column approved_at timestamptz,
  -- The third toggle. ai_replies_enabled and after_hours_enabled already
  -- exist; the quote sequence had no switch at all, which meant the only way
  -- to stop a chase for one client was to cancel their follow_up rows by hand.
  add column follow_ups_enabled boolean not null default true;

comment on column public.business_profiles.approved_at is
  'Null means nobody has reviewed this profile. Crawled drafts start null.';

-- ---------------------------------------------------------------------------
-- What the message carries
-- ---------------------------------------------------------------------------
alter table public.messages
  -- Who it actually went to. Needed by the dashboard's resend action: without
  -- it, re-sending a message means re-deriving the recipients from the lead,
  -- which is not necessarily who received the original.
  add column recipients jsonb not null default '{}'::jsonb;

comment on column public.messages.recipients is
  '{ "to": [...], "cc": [...] } as sent. Empty on rows written before phase 08.';

-- ---------------------------------------------------------------------------
-- Tenancy
-- ---------------------------------------------------------------------------
alter table public.profile_drafts enable row level security;

create policy tenant_isolation on public.profile_drafts
  for all to public
  using (tenant_id = public.current_tenant_id())
  with check (tenant_id = public.current_tenant_id());

grant select, insert, update, delete on public.profile_drafts to app_api;
