/**
 * Talking to /app.
 *
 * No token handling anywhere in here on purpose: the session is an httpOnly
 * cookie, which this code cannot read and a script injected into the page
 * cannot steal. `credentials: 'include'` is the whole of the auth story on
 * this side.
 */
import { ref } from 'vue';

const BASE = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:3000';

/** Flips the moment the API says the session is gone, so the shell can react. */
export const signedOut = ref(false);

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
    credentials: 'include',
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });

  if (res.status === 401) {
    signedOut.value = true;
    throw new ApiError(401, 'Signed out');
  }
  if (!res.ok) {
    let message = `Something went wrong (${res.status})`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      message = body.message ?? body.error ?? message;
    } catch {
      // Not JSON. The status is the best there is.
    }
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as T;
}

const viewed = new Set<string>();

const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });

export const api = {
  me: () => request<Me>('/app/me'),
  requestLink: (email: string) => post<{ ok: true }>('/app/request-link', { email }),
  logout: () => post<{ ok: true }>('/app/logout'),
  summary: () => request<Summary>('/app/summary'),
  leads: (status?: string) =>
    request<{ leads: LeadRow[] }>(`/app/leads${status ? `?status=${status}` : ''}`),
  lead: (id: string) => request<LeadDetail>(`/app/leads/${id}`),
  setLeadStatus: (id: string, status: string, valueCents?: number) =>
    post<{ ok: true }>(`/app/leads/${id}/status`, {
      status,
      ...(valueCents === undefined ? {} : { valueCents }),
    }),
  quotes: () => request<{ quotes: QuoteRow[] }>('/app/quotes'),
  setQuoteStatus: (id: string, status: 'won' | 'lost') =>
    post<{ ok: true }>(`/app/quotes/${id}/status`, { status }),
  followUps: (id: string, action: 'stop' | 'send-next') =>
    post<{ ok: true }>(`/app/quotes/${id}/follow-ups`, { action }),
  settings: () => request<Settings>('/app/settings'),
  saveSettings: (patch: SettingsPatch) =>
    request<{ ok: true; settings: Settings }>('/app/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  /**
   * Fire and forget: this is telemetry, never worth blocking a tap on.
   *
   * Once per section per page load. A component that remounts after every
   * state change would otherwise log a "view" per tap, and the churn signal
   * this feeds would read as heavy use by somebody who opened it once.
   */
  view: (section: string) => {
    if (viewed.has(section)) return;
    viewed.add(section);
    void post('/app/view', { section }).catch(() => {});
  },
};

// ---------------------------------------------------------------------------

export interface Me {
  user: { email: string; name: string | null; role: 'owner' | 'staff' };
  business: {
    name: string;
    brandColor: string | null;
    logoUrl: string | null;
    timezone: string;
  };
  canSeeMoney: boolean;
}

export interface ActionLead {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  serviceType: string | null;
  urgency: string | null;
  receivedAt: string;
  replied: boolean;
  afterHours: boolean | null;
}

export interface ActionQuote {
  id: string;
  customerName: string | null;
  amountCents: number | null;
  service: string | null;
  sentAt: string | null;
  daysSince: number;
  stepsSent: number;
  nextAt: string | null;
  chaseFinished: boolean;
}

export interface Stats {
  attributedRevenueCents: number;
  attributedJobs: number;
  leadsThisMonth: number;
  leadsLastMonth: number;
  medianResponseSeconds: number | null;
  afterHoursCaught: number;
  answeredFast: number;
  answeredTotal: number;
  since: string | null;
  hidden?: boolean;
}

export interface Summary {
  queue: { leads: ActionLead[]; quotes: ActionQuote[] };
  stats: Stats;
}

export interface LeadRow {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  serviceType: string | null;
  urgency: string | null;
  status: string;
  receivedAt: string;
  firstResponseAt: string | null;
  replied: boolean;
  afterHours: boolean | null;
  intakeCompleted: boolean;
  valueCents: number | null;
}

export interface ThreadMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  subject: string | null;
  body: string | null;
  createdAt: string;
  deliveryStatus: string | null;
}

export interface LeadDetail {
  lead: Record<string, unknown> & {
    id: string;
    name: string | null;
    phone: string | null;
    email: string | null;
    message: string | null;
    status: string;
    service_type: string | null;
    urgency: string | null;
    received_at: string;
    first_response_at: string | null;
    service_address: string | null;
    equipment: { make?: string; model?: string; age?: string } | null;
    intake_notes: string | null;
    callback_window: string | null;
    est_value_cents: number | null;
    after_hours: boolean | null;
  };
  thread: ThreadMessage[];
  photos: { path: string; url: string | null; uploadedAt: string | null }[];
}

export interface QuoteRow {
  id: string;
  customerName: string | null;
  customerEmail: string | null;
  amountCents: number | null;
  service: string | null;
  status: string;
  sentAt: string | null;
  daysSince: number;
  stepsSent: number;
  stepsPending: number;
  nextAt: string | null;
  stoppedAt: string | null;
  stopReason: string | null;
  needsReview: boolean;
  replied: boolean;
}

export interface Settings {
  businessName: string;
  services: string[];
  serviceArea: { base?: string; towns?: string[] };
  businessHours: Record<string, { open: string; close: string } | null>;
  timezone: string;
  notificationEmails: string[];
  aiRepliesEnabled: boolean;
  followUpsEnabled: boolean;
  afterHoursEnabled: boolean;
  brandColor: string | null;
  logoUrl: string | null;
}

export interface SettingsPatch {
  services?: string[];
  serviceArea?: { base?: string | null; towns: string[] };
  businessHours?: Record<string, { open: string; close: string } | null>;
  notificationEmails?: string[];
  aiRepliesEnabled?: boolean;
  followUpsEnabled?: boolean;
  afterHoursEnabled?: boolean;
}

// ---------------------------------------------------------------------------
// Words, not numbers
// ---------------------------------------------------------------------------

/** "20 minutes ago" beats a timestamp on a phone held in one hand. */
export function ago(iso: string | null): string {
  if (!iso) return '';
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (seconds < 90) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86_400) {
    const hours = Math.round(seconds / 3600);
    return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  }
  const days = Math.round(seconds / 86_400);
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`;
  return new Date(iso).toLocaleDateString();
}

export function inWords(iso: string | null): string {
  if (!iso) return '';
  const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
  if (seconds < 0) return 'due now';
  if (seconds < 3600) return 'within the hour';
  if (seconds < 86_400) return 'tomorrow';
  return `in ${Math.round(seconds / 86_400)} days`;
}

export function money(cents: number | null): string {
  if (cents === null || cents === undefined) return '—';
  return `$${Math.round(cents / 100).toLocaleString('en-US')}`;
}

export function duration(seconds: number | null): string {
  if (seconds === null) return '—';
  if (seconds < 90) return `${Math.round(seconds)}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${Math.round(seconds / 3600)} hours`;
}

/** tel: works from every phone browser and is the highest-value tap here. */
export function telHref(phone: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/[^\d+]/g, '');
  return digits.length >= 7 ? `tel:${digits}` : null;
}
