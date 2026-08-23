/**
 * Talking to /admin.
 *
 * The token is held in localStorage and sent as a bearer header. That is the
 * whole auth story: one internal user, one secret, no login flow — see the
 * note on ADMIN_TOKEN in shared/src/env.ts for why this is not Supabase auth.
 */
import { ref } from 'vue';

const BASE = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:3000';
const TOKEN_KEY = 'leadline.admin.token';

export const token = ref<string>(localStorage.getItem(TOKEN_KEY) ?? '');
/** Set when the API answered 401, so the shell can ask for the token again. */
export const unauthorized = ref(false);

export function setToken(value: string): void {
  token.value = value.trim();
  localStorage.setItem(TOKEN_KEY, token.value);
  unauthorized.value = false;
}

export function clearToken(): void {
  token.value = '';
  localStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      authorization: `Bearer ${token.value}`,
      ...(init.headers ?? {}),
    },
  });

  if (res.status === 401) {
    unauthorized.value = true;
    throw new ApiError(401, 'Token rejected');
  }
  // A 404 on /admin means the API booted without ADMIN_TOKEN and registered no
  // routes at all — an older build than the one that answers 503 with the
  // reason. Either way the fix is the same and it is worth saying plainly.
  if (res.status === 404 || res.status === 503) {
    throw new ApiError(
      res.status,
      'The API is not serving /admin. It is most likely running without ADMIN_TOKEN — ' +
        'add it to .env and restart pnpm dev:api, since env is read once at boot.',
    );
  }
  if (!res.ok) {
    const body = await res.text();
    let message = body;
    try {
      const parsed = JSON.parse(body) as { error?: string; message?: string };
      message = parsed.message ?? parsed.error ?? body;
    } catch {
      // Not JSON. The raw body is the best message available.
    }
    throw new ApiError(res.status, message || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const api = {
  tenants: () => request<{ tenants: Tenant[]; totals: Totals }>('/admin/tenants'),
  tenant: (id: string) => request<TenantDetail>(`/admin/tenants/${id}`),
  patchTenant: (id: string, patch: TogglePatch) =>
    request<{ ok: true; tenant: Tenant | null }>(`/admin/tenants/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  snippetCheck: (id: string) =>
    request<{ found: boolean; reason: string; checklist: ChecklistItem[] }>(
      `/admin/tenants/${id}/snippet-check`,
      { method: 'POST' },
    ),
  saveDraft: (draftId: string, profile: ProfileDraft) =>
    request<{ ok: true }>(`/admin/drafts/${draftId}`, {
      method: 'PUT',
      body: JSON.stringify({ profile }),
    }),
  approveDraft: (draftId: string, profile: ProfileDraft) =>
    request<{ ok: true; tenantId: string; checklist: ChecklistItem[] }>(
      `/admin/drafts/${draftId}/approve`,
      { method: 'POST', body: JSON.stringify({ profile }) },
    ),
  leads: (params: Record<string, string> = {}) =>
    request<{ leads: LeadRow[] }>(`/admin/leads?${new URLSearchParams(params)}`),
  lead: (id: string) => request<LeadDetail>(`/admin/leads/${id}`),
  regenerate: (id: string) =>
    request<{ ok: true; jobId: string | null }>(`/admin/leads/${id}/regenerate`, {
      method: 'POST',
    }),
  resend: (messageId: string) =>
    request<{ ok: true; skipped: boolean }>(`/admin/messages/${messageId}/resend`, {
      method: 'POST',
    }),
  failedJobs: () => request<{ jobs: FailedJob[] }>('/admin/jobs/failed'),
  retryJob: (id: string) => request<{ ok: true }>(`/admin/jobs/${id}/retry`, { method: 'POST' }),
};

// ---------------------------------------------------------------------------
// Shapes, mirroring api/src/routes/admin.ts
// ---------------------------------------------------------------------------

export interface Tenant {
  id: string;
  name: string;
  slug: string;
  domain: string | null;
  siteKey: string;
  status: string;
  inboundAddress: string | null;
  createdAt: string;
  leads: number;
  previousLeads: number;
  answered: number;
  blocked: number;
  afterHours: number;
  failedJobs: number;
  sent: number;
  bounced: number;
  bounceRate: number;
  lastLeadAt: string | null;
  aiRepliesEnabled: boolean | null;
  followUpsEnabled: boolean | null;
  afterHoursEnabled: boolean | null;
  ownerEmails: string[] | null;
  approvedAt: string | null;
  draftProfileId: string | null;
  snippetSeenAt: string | null;
  verifiedDomain: string | null;
}

export interface Totals {
  tenants: number;
  leads: number;
  failedJobs: number;
  silent: number;
  unconfigured: number;
}

export interface ChecklistItem {
  key: string;
  label: string;
  done: boolean;
  detail: string;
}

export interface ProfileDraft {
  business_name: string;
  phone: string | null;
  services: string[];
  service_area: { base: string | null; towns: string[]; radius_miles: number | null };
  business_hours: Record<string, { open: string; close: string } | null>;
  timezone: string;
  tone_notes: string;
  faq: { q: string; a: string }[];
  emergency_criteria: string[];
  pricing_language: string;
  unknown_fields: string[];
  notes: string;
}

export interface SourcePage {
  url: string;
  title: string | null;
  chars: number;
  text: string;
}

export interface Draft {
  id: string;
  status: string;
  sourceDomain: string;
  profile: ProfileDraft;
  sources: SourcePage[];
  modelNotes: string | null;
  pagesCrawled: number;
  createdAt: string;
}

export interface LeadRow {
  id: string;
  tenantId: string;
  tenantName: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  serviceType: string | null;
  urgency: string | null;
  status: string;
  aiStatus: string;
  afterHours: boolean | null;
  receivedAt: string;
  firstResponseAt: string | null;
  intakeCompletedAt: string | null;
}

export interface MessageRow {
  id: string;
  direction: string;
  subject: string | null;
  body: string | null;
  body_html: string | null;
  recipients: { to?: string[]; cc?: string[] };
  delivery_status: string;
  provider_message_id: string | null;
  failed_reason: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  created_at: string;
}

export interface EventRow {
  type: string;
  meta: Record<string, unknown>;
  created_at: string;
}

export interface JobRow {
  id: string;
  type: string;
  status: string;
  attempts: number;
  last_error: string | null;
  run_after: string;
  created_at: string;
  updated_at: string;
}

export interface LeadDetail {
  lead: Record<string, unknown> & { id: string; tenant_name: string };
  messages: MessageRow[];
  events: EventRow[];
  jobs: JobRow[];
  guardrail: EventRow | null;
}

export interface QuoteRow {
  id: string;
  customer_name: string | null;
  customer_email: string | null;
  amount_cents: number | null;
  service: string | null;
  status: string;
  sent_at: string | null;
  stopped_at: string | null;
  stop_reason: string | null;
  needs_review: boolean;
  pending_follow_ups: number;
}

export interface DomainRow {
  domain: string;
  status: string;
  spf_ok: boolean | null;
  dkim_ok: boolean | null;
  dmarc_ok: boolean | null;
  verified_at: string | null;
}

export interface TenantDetail {
  tenant: Tenant;
  profile: Record<string, unknown> | null;
  draft: Draft | null;
  domains: DomainRow[];
  leads: LeadRow[];
  quotes: QuoteRow[];
  checklist: ChecklistItem[];
  snippet: string;
}

export interface TogglePatch {
  ai_replies_enabled?: boolean;
  follow_ups_enabled?: boolean;
  after_hours_enabled?: boolean;
  owner_emails?: string[];
  paused?: boolean;
}

export interface FailedJob {
  id: string;
  tenant_id: string;
  tenant_name: string;
  type: string;
  payload: Record<string, unknown>;
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function ago(iso: string | null): string {
  if (!iso) return '—';
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  const days = Math.round(seconds / 86_400);
  return days < 30 ? `${days}d ago` : new Date(iso).toISOString().slice(0, 10);
}

export function money(cents: number | null): string {
  if (cents == null) return '—';
  return `$${(cents / 100).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}
