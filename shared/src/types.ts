export type TenantStatus = 'active' | 'paused' | 'onboarding' | 'cancelled';
export type LeadSource = 'web_form' | 'phone' | 'manual' | 'import';
export type LeadStatus = 'new' | 'contacted' | 'won' | 'lost' | 'spam';
export type Urgency = 'emergency' | 'urgent' | 'routine' | 'price_shopping';
export type JobStatus = 'pending' | 'running' | 'done' | 'failed';

export interface Tenant {
  id: string;
  name: string;
  slug: string;
  domain: string | null;
  site_key: string;
  /** Where the owner BCCs estimates. Public; the allowlist is the real guard. */
  inbound_address: string | null;
  status: TenantStatus;
  created_at: Date;
  updated_at: Date;
}

export interface BusinessProfile {
  id: string;
  tenant_id: string;
  services: string[];
  service_area: { towns?: string[]; radius_miles?: number; base?: string };
  business_hours: Record<string, { open: string; close: string } | null>;
  timezone: string;
  tone_notes: string | null;
  faq: { q: string; a: string }[];
  emergency_criteria: string[];
  pricing_language: string | null;
  owner_emails: string[];
  ai_replies_enabled: boolean;
  follow_ups_enabled: boolean;
  /** Null until a person has read the profile end to end. */
  approved_at: Date | null;
  /** Optional, so the weekly report can look like their site. */
  brand_color: string | null;
  logo_url: string | null;
  /** ISO dates the business is closed, checked before the weekly pattern. */
  holidays: string[];
  after_hours_promise: string | null;
  after_hours_enabled: boolean;
}

export interface Lead {
  id: string;
  tenant_id: string;
  source: LeadSource;
  name: string | null;
  email: string | null;
  phone: string | null;
  message: string | null;
  page_url: string | null;
  consent_text: string | null;
  user_agent: string | null;
  ip_hash: string | null;
  service_type: string | null;
  urgency: Urgency | null;
  est_value_cents: number | null;
  status: LeadStatus;
  received_at: Date;
  first_response_at: Date | null;
  /** Becomes reply+<token>@inbound.<domain> on outbound mail. */
  reply_token: string;
  est_value_band: 'low' | 'mid' | 'high' | null;
  ai_status: 'pending' | 'replied' | 'notified' | 'spam' | 'blocked' | 'disabled';
  ai_notes: string | null;
  /** Set only when a person marked the outcome. Gates attributed revenue. */
  outcome_marked_at: Date | null;
  outcome_source: 'owner_link' | 'dashboard' | 'api' | null;
  /** Decided at answer time against the hours in force then. */
  after_hours: boolean | null;
  service_address: string | null;
  equipment: { make?: string; model?: string; age?: string } | null;
  intake_notes: string | null;
  callback_window: string | null;
  photos: { path: string; url?: string; uploaded_at?: string }[];
  intake_started_at: Date | null;
  intake_completed_at: Date | null;
  urgent_alert_sent_at: Date | null;
}

export interface Job<P = Record<string, unknown>> {
  id: string;
  tenant_id: string;
  type: string;
  payload: P;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  run_after: Date;
  last_error: string | null;
  created_at: Date;
}

export interface EventRow {
  id: string;
  tenant_id: string;
  type: string;
  entity_id: string | null;
  meta: Record<string, unknown>;
  created_at: Date;
}

export type ReportKind = 'weekly_owner' | 'internal_digest';

export interface ReportRun {
  id: string;
  /** Null on the internal digest, which covers every tenant at once. */
  tenant_id: string | null;
  kind: ReportKind;
  /** Local Monday of the reported week, 'YYYY-MM-DD'. */
  week_start: string;
  period_start: Date;
  period_end: Date;
  stats: Record<string, unknown>;
  recipients: string[];
  message_id: string | null;
  sent_at: Date | null;
  skipped_reason: string | null;
  created_at: Date;
}

export type QuoteStatus = 'open' | 'won' | 'lost' | 'expired';
export type FollowUpStatus = 'pending' | 'sent' | 'skipped' | 'cancelled' | 'failed';

export interface Quote {
  id: string;
  tenant_id: string;
  lead_id: string | null;
  customer_name: string | null;
  customer_email: string | null;
  amount_cents: number | null;
  service: string | null;
  sent_at: Date | null;
  status: QuoteStatus;
  /** Resend's id for the received message. Idempotency key for ingestion. */
  source_email_id: string | null;
  /** For threading the follow-ups under the owner's original email. */
  source_message_id: string | null;
  thread_references: string | null;
  subject: string | null;
  confidence: number | null;
  needs_review: boolean;
  extracted: Record<string, unknown> | null;
  /** Set when the sequence is halted, separately from won/lost. */
  stopped_at: Date | null;
  stop_reason: string | null;
  created_at: Date;
}

export interface FollowUp {
  id: string;
  tenant_id: string;
  quote_id: string;
  scheduled_for: Date;
  sent_at: Date | null;
  sequence_step: number;
  status: FollowUpStatus;
  message_id: string | null;
  skipped_reason: string | null;
}

export type InboundOutcome =
  | 'accepted'
  | 'unknown_address'
  | 'sender_not_allowed'
  | 'duplicate'
  | 'failed';
