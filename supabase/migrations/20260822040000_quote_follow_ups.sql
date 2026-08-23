-- ===========================================================================
-- Phase 06: quote follow-up by BCC.
--
-- The owner adds one address to the BCC field of the estimate they were
-- already sending. That is the entire integration, and it is why this phase
-- has the highest dollar value per hour of work in the build.
--
-- Everything here exists to answer three questions safely:
--   which tenant did this mail arrive for   -> tenants.inbound_address
--   is this a replay of one we already have -> quotes.source_email_id
--   should the next nudge still go out      -> quotes.stopped_at
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- The per-tenant inbound address.
--
-- A subdomain address per tenant rather than plus-addressing: it is cleaner to
-- authenticate, and it means one tenant's address cannot be derived from
-- another's by editing a suffix. Stored rather than derived from the slug so a
-- leaked or abused address can be rotated without renaming the tenant.
--
-- This is not a secret. The security boundary is the owner_emails allowlist
-- checked on every inbound message; anyone who learns the address still cannot
-- inject a quote.
-- ---------------------------------------------------------------------------
alter table public.tenants add column inbound_address text;

create unique index tenants_inbound_address_uniq
  on public.tenants (lower(inbound_address))
  where inbound_address is not null;

comment on column public.tenants.inbound_address is
  'Where the owner BCCs estimates, e.g. joes-heating@quotes.frontedesk.com. '
  'Public by design; the owner_emails allowlist is what authenticates senders.';

-- ---------------------------------------------------------------------------
-- What we learned from the BCC'd estimate.
-- ---------------------------------------------------------------------------
alter table public.quotes
  -- Resend's id for the received message. The idempotency key for ingestion:
  -- a redelivered webhook must not create a second quote or a second sequence.
  add column source_email_id    text,
  -- RFC 5322 Message-ID of the owner's original email, plus its References
  -- chain. Without these the follow-up starts a new thread and instantly reads
  -- as automated, which is the one thing it must not do.
  add column source_message_id  text,
  add column thread_references  text,
  add column subject            text,
  -- The model's own confidence. Below the floor we ask the owner instead of
  -- guessing: a wrong customer name on a $12k estimate is worse than a
  -- question.
  add column confidence         numeric(3,2),
  add column needs_review       boolean not null default false,
  -- Raw model output, kept for the first months of reading these by hand.
  add column extracted          jsonb,
  -- Set when the sequence is halted. Separate from status because a customer
  -- replying stops the chase without the job being won or lost yet.
  add column stopped_at         timestamptz,
  add column stop_reason        text;

create unique index quotes_source_email_uniq
  on public.quotes (tenant_id, source_email_id)
  where source_email_id is not null;

create index quotes_open_idx
  on public.quotes (tenant_id, status)
  where stopped_at is null;

comment on column public.quotes.stopped_at is
  'Sequence halted. Checked at send time, not just at schedule time - a '
  'customer who replies on day 6 must not receive the day 7 nudge.';

-- ---------------------------------------------------------------------------
-- What actually happened to each step.
-- ---------------------------------------------------------------------------
alter table public.follow_ups
  add column message_id     uuid references public.messages(id) on delete set null,
  add column skipped_reason text;

-- ---------------------------------------------------------------------------
-- Inbound mail we accepted, so a replay is visible and a rejected sender is
-- auditable. Rejections deliberately store no body: mail from a stranger is
-- not something to retain.
-- ---------------------------------------------------------------------------
create table public.inbound_emails (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid references public.tenants(id) on delete cascade,
  provider_id    text not null,
  from_address   text,
  to_addresses   jsonb not null default '[]'::jsonb,
  received_for   jsonb not null default '[]'::jsonb,
  message_id     text,
  subject        text,
  outcome        text not null
                   check (outcome in ('accepted', 'unknown_address',
                                      'sender_not_allowed', 'duplicate', 'failed')),
  quote_id       uuid references public.quotes(id) on delete set null,
  created_at     timestamptz not null default now()
);

create unique index inbound_emails_provider_uniq on public.inbound_emails (provider_id);
create index inbound_emails_tenant_idx on public.inbound_emails (tenant_id, created_at desc);

alter table public.inbound_emails enable row level security;

create policy tenant_isolation on public.inbound_emails
  for all to public
  using (tenant_id = public.current_tenant_id())
  with check (tenant_id = public.current_tenant_id());

grant select, insert, update, delete on public.inbound_emails to app_api;
