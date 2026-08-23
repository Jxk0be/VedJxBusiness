/**
 * What the owner's dashboard is made of.
 *
 * Every query here runs inside `withTenant()`, so RLS — not a WHERE clause —
 * is what stops one business reading another's customers. The session token
 * names a tenant; that tenant is the transaction's context; the queries below
 * are then written as if there were only one business in the database, which
 * is the point of doing tenancy at the database.
 *
 * The shape is dictated by the guide's one rule about this screen: it opens on
 * a work queue, not on analytics. `actionQueue()` is the first thing the API
 * answers with and the first thing the app draws — "3 leads need a callback"
 * before any chart, because the owner wants to know what to do next, not how
 * last quarter went.
 */
import type { Db } from './db.js';
import { signedPhotoUrl } from './storage.js';
import type { Lead, Urgency } from './types.js';

// ---------------------------------------------------------------------------
// The work queue
// ---------------------------------------------------------------------------

export interface ActionLead {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  serviceType: string | null;
  urgency: Urgency | null;
  receivedAt: Date;
  replied: boolean;
  afterHours: boolean | null;
}

export interface ActionQuote {
  id: string;
  customerName: string | null;
  customerEmail: string | null;
  amountCents: number | null;
  service: string | null;
  sentAt: Date | null;
  daysSince: number;
  stepsSent: number;
  nextAt: Date | null;
  /** True once every scheduled nudge has gone and nobody has answered. */
  chaseFinished: boolean;
}

export interface ActionQueue {
  leads: ActionLead[];
  quotes: ActionQuote[];
}

/**
 * The two things that need a person today.
 *
 * Leads nobody has marked as contacted, newest urgent first — a lead we
 * answered in sixty seconds is still an unmade phone call.
 *
 * Quotes about to run out of road: the sequence has finished, or its last
 * nudge fires within the week, and the customer has not replied. After that
 * nothing else in the system will chase it, so if the owner does not, it is
 * simply lost.
 */
export async function actionQueue(db: Db): Promise<ActionQueue> {
  const { rows: leads } = await db.query<ActionLead>(
    `select id,
            name,
            phone,
            email,
            service_type                        as "serviceType",
            urgency,
            received_at                         as "receivedAt",
            (first_response_at is not null)     as replied,
            after_hours                         as "afterHours"
       from leads
      where status = 'new'
        and received_at > now() - interval '60 days'
      order by case urgency
                 when 'emergency' then 0
                 when 'urgent' then 1
                 when 'routine' then 2
                 else 3
               end,
               received_at desc
      limit 25`,
  );

  const { rows: quotes } = await db.query<ActionQuote>(
    `select q.id,
            q.customer_name                                      as "customerName",
            q.customer_email                                     as "customerEmail",
            q.amount_cents                                       as "amountCents",
            q.service,
            q.sent_at,
            greatest(0, extract(day from now() - coalesce(q.sent_at, q.created_at)))::int
                                                                 as "daysSince",
            coalesce(f.sent, 0)::int                             as "stepsSent",
            f.next_at                                            as "nextAt",
            (coalesce(f.pending, 0) = 0)                         as "chaseFinished"
       from quotes q
       left join lateral (
         select count(*) filter (where status = 'sent')::int    as sent,
                count(*) filter (where status = 'pending')::int as pending,
                min(scheduled_for) filter (where status = 'pending') as next_at
           from follow_ups where quote_id = q.id
       ) f on true
      where q.status = 'open'
        and q.stopped_at is null
        and (coalesce(f.pending, 0) = 0 or f.next_at < now() + interval '7 days')
      order by q.sent_at asc nulls last
      limit 25`,
  );

  return {
    leads: leads.map((l) => ({ ...l, receivedAt: new Date(l.receivedAt) })),
    quotes: quotes.map((q) => ({
      ...q,
      sentAt: q.sentAt ? new Date(q.sentAt) : null,
      nextAt: q.nextAt ? new Date(q.nextAt) : null,
    })),
  };
}

// ---------------------------------------------------------------------------
// The number
// ---------------------------------------------------------------------------

export interface OwnerStats {
  /** Only what a person explicitly marked won. Never a model's guess. */
  attributedRevenueCents: number;
  attributedJobs: number;
  leadsThisMonth: number;
  leadsLastMonth: number;
  medianResponseSeconds: number | null;
  afterHoursCaught: number;
  /** Answered by us within five minutes. The claim being sold, measured. */
  answeredFast: number;
  answeredTotal: number;
  since: Date | null;
}

export async function ownerStats(db: Db): Promise<OwnerStats> {
  const { rows } = await db.query<OwnerStats>(
    `select coalesce(rev.cents, 0)::bigint                as "attributedRevenueCents",
            coalesce(rev.jobs, 0)::int                    as "attributedJobs",
            coalesce(m.this_month, 0)::int                as "leadsThisMonth",
            coalesce(m.last_month, 0)::int                as "leadsLastMonth",
            m.median_seconds::int                         as "medianResponseSeconds",
            coalesce(m.after_hours, 0)::int               as "afterHoursCaught",
            coalesce(m.fast, 0)::int                      as "answeredFast",
            coalesce(m.answered, 0)::int                  as "answeredTotal",
            t.created_at                                  as since
       from tenants t
       left join lateral (
         -- Gated on outcome_marked_at, not status alone: the number that
         -- renews the subscription must contain nothing a model decided.
         select coalesce(sum(est_value_cents), 0)::bigint as cents,
                count(*)::int                             as jobs
           from leads
          where status = 'won' and outcome_marked_at is not null
       ) rev on true
       left join lateral (
         select count(*) filter (
                  where received_at >= date_trunc('month', now()) and status <> 'spam'
                )::int as this_month,
                count(*) filter (
                  where received_at >= date_trunc('month', now()) - interval '1 month'
                    and received_at <  date_trunc('month', now())
                    and status <> 'spam'
                )::int as last_month,
                count(*) filter (where after_hours and status <> 'spam')::int as after_hours,
                count(*) filter (
                  where first_response_at is not null
                    and first_response_at - received_at < interval '5 minutes'
                )::int as fast,
                count(*) filter (where first_response_at is not null)::int as answered,
                percentile_cont(0.5) within group (
                  order by extract(epoch from first_response_at - received_at)
                ) filter (where first_response_at is not null) as median_seconds
           from leads
       ) m on true
      where t.id = public.current_tenant_id()`,
  );

  const row = rows[0];
  if (!row) {
    return {
      attributedRevenueCents: 0,
      attributedJobs: 0,
      leadsThisMonth: 0,
      leadsLastMonth: 0,
      medianResponseSeconds: null,
      afterHoursCaught: 0,
      answeredFast: 0,
      answeredTotal: 0,
      since: null,
    };
  }
  return { ...row, since: row.since ? new Date(row.since) : null };
}

// ---------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------

export interface OwnerLeadRow {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  serviceType: string | null;
  urgency: Urgency | null;
  status: string;
  receivedAt: Date;
  firstResponseAt: Date | null;
  replied: boolean;
  afterHours: boolean | null;
  intakeCompleted: boolean;
  valueCents: number | null;
}

export interface LeadFilter {
  status?: 'new' | 'contacted' | 'won' | 'lost';
  limit?: number;
}

export async function ownerLeads(db: Db, filter: LeadFilter = {}): Promise<OwnerLeadRow[]> {
  const { rows } = await db.query<OwnerLeadRow>(
    `select id,
            name,
            phone,
            email,
            service_type                          as "serviceType",
            urgency,
            status,
            received_at                           as "receivedAt",
            first_response_at                     as "firstResponseAt",
            (first_response_at is not null)       as replied,
            after_hours                           as "afterHours",
            (intake_completed_at is not null)     as "intakeCompleted",
            est_value_cents                       as "valueCents"
       from leads
      where status <> 'spam'
        and ($1::text is null or status = $1::text)
      order by received_at desc
      limit $2`,
    [filter.status ?? null, filter.limit ?? 100],
  );
  return rows.map((r) => ({
    ...r,
    receivedAt: new Date(r.receivedAt),
    firstResponseAt: r.firstResponseAt ? new Date(r.firstResponseAt) : null,
  }));
}

export interface ThreadMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  subject: string | null;
  body: string | null;
  createdAt: Date;
  deliveryStatus: string | null;
}

export interface OwnerLeadDetail {
  lead: Lead;
  thread: ThreadMessage[];
  photos: { path: string; url: string | null; uploadedAt: string | null }[];
}

/**
 * One lead, everything the owner might want before picking up the phone.
 *
 * The intake answers and the photographs matter most here: they are what a
 * customer typed at 9pm about the inside of their house, and they are the
 * difference between arriving ready and arriving to look.
 */
export async function ownerLeadDetail(
  db: Db,
  leadId: string,
): Promise<OwnerLeadDetail | null> {
  const { rows } = await db.query<{ lead: Lead }>(
    `select to_jsonb(l.*) as lead from leads l where l.id = $1`,
    [leadId],
  );
  const found = rows[0];
  if (!found) return null;

  // to_jsonb hands back ISO strings; anything doing date arithmetic on these
  // throws on a string, so they are normalised at the load boundary.
  const lead: Lead = {
    ...found.lead,
    received_at: new Date(found.lead.received_at),
    first_response_at: found.lead.first_response_at
      ? new Date(found.lead.first_response_at)
      : null,
  };

  const { rows: thread } = await db.query<ThreadMessage>(
    `select id, direction, subject, body,
            created_at      as "createdAt",
            delivery_status as "deliveryStatus"
       from messages
      where lead_id = $1
      order by created_at asc`,
    [leadId],
  );

  // Signed on read, never stored: these are photographs of the inside of
  // somebody's house, and a permanent public link is one that gets forwarded
  // in two years.
  const photos = await Promise.all(
    (lead.photos ?? []).map(async (photo) => ({
      path: photo.path,
      url: await signedPhotoUrl(photo.path).catch(() => null),
      uploadedAt: photo.uploaded_at ?? null,
    })),
  );

  return {
    lead,
    thread: thread.map((m) => ({ ...m, createdAt: new Date(m.createdAt) })),
    photos,
  };
}

// ---------------------------------------------------------------------------
// Quotes
// ---------------------------------------------------------------------------

export interface OwnerQuoteRow {
  id: string;
  customerName: string | null;
  customerEmail: string | null;
  amountCents: number | null;
  service: string | null;
  status: string;
  sentAt: Date | null;
  daysSince: number;
  stepsSent: number;
  stepsPending: number;
  nextAt: Date | null;
  stoppedAt: Date | null;
  stopReason: string | null;
  needsReview: boolean;
  /** Did the customer ever write back on this thread. */
  replied: boolean;
}

export async function ownerQuotes(db: Db, limit = 50): Promise<OwnerQuoteRow[]> {
  const { rows } = await db.query<OwnerQuoteRow>(
    `select q.id,
            q.customer_name                        as "customerName",
            q.customer_email                       as "customerEmail",
            q.amount_cents                         as "amountCents",
            q.service,
            q.status,
            q.sent_at                              as "sentAt",
            greatest(0, extract(day from now() - coalesce(q.sent_at, q.created_at)))::int
                                                   as "daysSince",
            coalesce(f.sent, 0)::int               as "stepsSent",
            coalesce(f.pending, 0)::int            as "stepsPending",
            f.next_at                              as "nextAt",
            q.stopped_at                           as "stoppedAt",
            q.stop_reason                          as "stopReason",
            q.needs_review                         as "needsReview",
            (q.stop_reason = 'customer_replied')   as replied
       from quotes q
       left join lateral (
         select count(*) filter (where status = 'sent')::int    as sent,
                count(*) filter (where status = 'pending')::int as pending,
                min(scheduled_for) filter (where status = 'pending') as next_at
           from follow_ups where quote_id = q.id
       ) f on true
      order by (q.status = 'open') desc, q.sent_at desc nulls last
      limit $1`,
    [limit],
  );
  return rows.map((q) => ({
    ...q,
    sentAt: q.sentAt ? new Date(q.sentAt) : null,
    nextAt: q.nextAt ? new Date(q.nextAt) : null,
    stoppedAt: q.stoppedAt ? new Date(q.stoppedAt) : null,
    replied: Boolean(q.replied),
  }));
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface OwnerSettings {
  businessName: string;
  services: string[];
  serviceArea: { base?: string; towns?: string[]; radius_miles?: number };
  businessHours: Record<string, { open: string; close: string } | null>;
  timezone: string;
  notificationEmails: string[];
  aiRepliesEnabled: boolean;
  followUpsEnabled: boolean;
  afterHoursEnabled: boolean;
  brandColor: string | null;
  logoUrl: string | null;
}

export async function ownerSettings(db: Db): Promise<OwnerSettings | null> {
  const { rows } = await db.query<OwnerSettings>(
    `select t.name                                     as "businessName",
            coalesce(bp.services, '[]'::jsonb)         as services,
            coalesce(bp.service_area, '{}'::jsonb)     as "serviceArea",
            coalesce(bp.business_hours, '{}'::jsonb)   as "businessHours",
            coalesce(bp.timezone, 'America/New_York')  as timezone,
            coalesce(bp.owner_emails, '[]'::jsonb)     as "notificationEmails",
            coalesce(bp.ai_replies_enabled, true)      as "aiRepliesEnabled",
            coalesce(bp.follow_ups_enabled, true)      as "followUpsEnabled",
            coalesce(bp.after_hours_enabled, true)     as "afterHoursEnabled",
            bp.brand_color                             as "brandColor",
            bp.logo_url                                as "logoUrl"
       from tenants t
       left join business_profiles bp on bp.tenant_id = t.id
      where t.id = public.current_tenant_id()`,
  );
  return rows[0] ?? null;
}
