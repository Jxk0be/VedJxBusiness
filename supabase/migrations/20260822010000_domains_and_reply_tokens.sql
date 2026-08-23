-- ===========================================================================
-- Phase 02: sending domains, and per-lead reply tokens.
--
-- One row per tenant sending domain. Mail is refused until spf/dkim/dmarc all
-- pass, because a client's first impression of this product is whether their
-- customer's reply lands in an inbox or a spam folder.
-- ===========================================================================

create table public.domains (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references public.tenants(id) on delete cascade,
  domain            text not null,
  resend_domain_id  text,
  region            text not null default 'us-east-1',
  spf_ok            boolean not null default false,
  dkim_ok           boolean not null default false,
  dmarc_ok          boolean not null default false,
  status            text not null default 'pending'
                      check (status in ('pending', 'verified', 'failed', 'disabled')),
  records           jsonb not null default '[]'::jsonb,
  last_checked_at   timestamptz,
  verified_at       timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (tenant_id, domain)
);

create unique index domains_domain_uniq on public.domains (lower(domain));
create index domains_tenant_status_idx on public.domains (tenant_id, status);

create trigger domains_set_updated_at
  before update on public.domains
  for each row execute function public.set_updated_at();

alter table public.domains enable row level security;

create policy tenant_isolation on public.domains
  for all to public
  using (tenant_id = public.current_tenant_id())
  with check (tenant_id = public.current_tenant_id());

grant select, insert, update, delete on public.domains to app_api;

-- ---------------------------------------------------------------------------
-- Per-lead reply token.
--
-- Becomes reply+<token>@inbound.frontedesk.com, so an inbound reply maps back
-- to exactly one lead without trusting anything the sender controls. Random
-- and unguessable: anyone who learns the pattern must not be able to inject
-- mail into another customer's thread.
-- ---------------------------------------------------------------------------
alter table public.leads
  add column reply_token text not null default encode(gen_random_bytes(12), 'hex');

create unique index leads_reply_token_uniq on public.leads (reply_token);

-- ---------------------------------------------------------------------------
-- Delivery outcome on outbound mail, fed by the Resend webhook.
-- ---------------------------------------------------------------------------
alter table public.messages
  add column delivery_status text not null default 'queued'
    check (delivery_status in ('queued', 'sent', 'delivered', 'bounced',
                               'complained', 'delivery_delayed', 'failed')),
  add column delivered_at timestamptz,
  add column failed_reason text;

create index messages_delivery_status_idx
  on public.messages (tenant_id, delivery_status, created_at desc);
