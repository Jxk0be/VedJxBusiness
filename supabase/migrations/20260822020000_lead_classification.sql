-- ===========================================================================
-- Phase 04: what the classifier writes back onto a lead.
--
-- est_value_band is the model's guess and stays separate from est_value_cents,
-- which only ever holds a number the owner typed in himself when marking a job
-- won. Attributed revenue is the renewal argument; it must never contain
-- anything a model estimated.
-- ===========================================================================

alter table public.leads
  add column est_value_band text
    check (est_value_band in ('low', 'mid', 'high')),
  add column ai_status text not null default 'pending'
    check (ai_status in ('pending', 'replied', 'notified', 'spam', 'blocked', 'disabled')),
  add column ai_notes text;

comment on column public.leads.ai_status is
  'How the lead was answered: replied = AI reply sent, notified = plain owner '
  'notification instead, blocked = guardrail tripped, disabled = kill switch off.';

create index leads_ai_status_idx on public.leads (tenant_id, ai_status);
