import { sql, withAdmin, type Db } from './db.js';
import { isAfterHours, hasBusinessHours, type BusinessHours } from './hours.js';
import type { LeadStatus, Urgency } from './types.js';

/**
 * What the Monday report is made of.
 *
 * The owner opens one email a week. Everything in here has to survive the
 * question "so what?": lead count and after-hours count are the product
 * working, median response time is the promise being kept, "still waiting on
 * you" is his to-do list, and attributed revenue is why the card keeps getting
 * charged in month seven.
 */

/** Week boundaries, computed in the recipient's own timezone. */
export interface ReportPeriod {
  timezone: string;
  /** Local Monday of the reported week, 'YYYY-MM-DD'. Unique key for a run. */
  weekStart: string;
  periodStart: Date;
  /** Exclusive. */
  periodEnd: Date;
  prevStart: Date;
  prevEnd: Date;
}

export interface ReportLead {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  message: string | null;
  service_type: string | null;
  urgency: Urgency | null;
  status: LeadStatus;
  ai_status: string;
  received_at: Date;
  first_response_at: Date | null;
  est_value_cents: number | null;
  afterHours: boolean;
  /** Started the intake page, whether or not they finished. */
  intakeStarted: boolean;
  intakeCompleted: boolean;
  /** Seconds from arrival to the first reply, null if never answered. */
  responseSeconds: number | null;
}

export interface ReportQuote {
  id: string;
  customer_name: string | null;
  amount_cents: number | null;
  service: string | null;
  sent_at: Date | null;
  daysSince: number;
  /** How many nudges have gone out so far. */
  sentSteps: number;
  /** When the next one fires, null once the sequence is done or stopped. */
  nextAt: Date | null;
  stopped: boolean;
}

export interface WeeklyStats {
  period: ReportPeriod;
  businessName: string;
  leads: ReportLead[];
  /** Real leads. Spam is excluded everywhere and reported separately. */
  total: number;
  spam: number;
  afterHours: number;
  answered: number;
  /** Null when nothing was answered, or when it cannot be computed honestly. */
  medianResponseSeconds: number | null;
  /** Leads nothing has happened to since the automatic reply. His to-do list. */
  awaiting: number;
  byService: { service: string; count: number }[];
  previousTotal: number;
  /** total - previousTotal. */
  weekOverWeek: number;
  /** Only jobs a person explicitly marked won. Cents. */
  attributedRevenueCents: number;
  attributedJobs: number;
  wonThisPeriod: number;
  /** False when the profile has no hours configured, so afterHours means nothing. */
  hoursConfigured: boolean;
  /** Estimates still out with no answer. The column that makes them money. */
  openQuotes: ReportQuote[];
  openQuoteValueCents: number;
  /** Of the after-hours leads, how many filled in the intake page. */
  intakeStarted: number;
  intakeCompleted: number;
}

/**
 * Week boundaries for `at`, in `timezone`, covering the *previous* local week
 * (Monday 00:00 through the following Monday 00:00, exclusive).
 *
 * Done in Postgres rather than JS because this is the hard direction — a local
 * wall clock turned back into an instant — and `at time zone` gets the DST
 * edges right without us owning a tz database.
 */
export async function reportPeriod(
  timezone: string,
  at: Date = new Date(),
  db?: Db,
): Promise<ReportPeriod> {
  const query = `
    with local as (
      select date_trunc('week', ($2::timestamptz at time zone $1)) as this_week
    )
    select (this_week - interval '7 days')::date::text            as "weekStart",
           ((this_week - interval '7 days')  at time zone $1)     as "periodStart",
           ( this_week                       at time zone $1)     as "periodEnd",
           ((this_week - interval '14 days') at time zone $1)     as "prevStart",
           ((this_week - interval '7 days')  at time zone $1)     as "prevEnd"
      from local`;

  const rows = db
    ? (await db.query<Omit<ReportPeriod, 'timezone'>>(query, [timezone, at])).rows
    : await sql<Omit<ReportPeriod, 'timezone'>>(query, [timezone, at]);

  return { timezone, ...rows[0]! };
}

interface LeadRow {
  id: string;
  after_hours: boolean | null;
  intake_started_at: Date | null;
  intake_completed_at: Date | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  message: string | null;
  service_type: string | null;
  urgency: Urgency | null;
  status: LeadStatus;
  ai_status: string;
  received_at: Date;
  first_response_at: Date | null;
  est_value_cents: number | null;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export interface GatherOptions {
  db: Db;
  tenantId: string;
  businessName: string;
  timezone: string;
  businessHours: BusinessHours | null | undefined;
  period: ReportPeriod;
}

/**
 * Everything one tenant's report needs, in three queries.
 *
 * Runs on a tenant-scoped connection, so the WHERE clauses here are for
 * selecting the week, not for isolation — RLS already did that.
 */
export async function gatherWeeklyStats(opts: GatherOptions): Promise<WeeklyStats> {
  const { db, period } = opts;

  const { rows } = await db.query<LeadRow>(
    `select id, name, email, phone, message, service_type, urgency, status,
            ai_status, received_at, first_response_at, est_value_cents,
            after_hours, intake_started_at, intake_completed_at
       from leads
      where received_at >= $1 and received_at < $2
      order by received_at`,
    [period.periodStart, period.periodEnd],
  );

  const { rows: prevRows } = await db.query<{ n: number }>(
    `select count(*)::int as n
       from leads
      where received_at >= $1 and received_at < $2 and status <> 'spam'`,
    [period.prevStart, period.prevEnd],
  );

  // The renewal number. Gated on outcome_marked_at so nothing a model or an
  // import produced can ever inflate it.
  const { rows: revenueRows } = await db.query<{ cents: number; jobs: number }>(
    `select coalesce(sum(est_value_cents), 0)::bigint as cents,
            count(*)::int                             as jobs
       from leads
      where status = 'won' and outcome_marked_at is not null`,
  );

  // Every estimate still open, not just ones from this week - an $8k quote
  // sent three weeks ago and never answered is the most valuable line in the
  // email, and it does not belong to any single week.
  const { rows: quoteRows } = await db.query<ReportQuote>(
    `select q.id,
            q.customer_name,
            q.amount_cents,
            q.service,
            q.sent_at,
            greatest(0, extract(day from now() - coalesce(q.sent_at, q.created_at))::int)
              as "daysSince",
            (select count(*)::int from follow_ups f
              where f.quote_id = q.id and f.status = 'sent')          as "sentSteps",
            (select min(f.scheduled_for) from follow_ups f
              where f.quote_id = q.id and f.status = 'pending')       as "nextAt",
            (q.stopped_at is not null)                                as stopped
       from quotes q
      where q.status = 'open' and q.needs_review = false
      order by q.amount_cents desc nulls last, q.sent_at desc`,
  );

  const hoursConfigured = hasBusinessHours(opts.businessHours);

  const leads: ReportLead[] = rows.map((row) => ({
    ...row,
    // Prefer what was decided when the lead was answered. Recomputing it now
    // would let an owner who edited their hours in November rewrite what
    // September's report said. Older leads have no stored value, so they fall
    // back to the computation that produced their original report.
    afterHours:
      row.after_hours ??
      (hoursConfigured && isAfterHours(row.received_at, opts.timezone, opts.businessHours)),
    intakeStarted: row.intake_started_at !== null,
    intakeCompleted: row.intake_completed_at !== null,
    responseSeconds: row.first_response_at
      ? Math.max(
          0,
          Math.round((row.first_response_at.getTime() - row.received_at.getTime()) / 1000),
        )
      : null,
  }));

  const real = leads.filter((l) => l.status !== 'spam');
  const responded = real.filter((l) => l.responseSeconds !== null);

  const services = new Map<string, number>();
  for (const lead of real) {
    const key = lead.service_type?.trim() || 'Not classified';
    services.set(key, (services.get(key) ?? 0) + 1);
  }

  const previousTotal = prevRows[0]?.n ?? 0;
  const total = real.length;

  return {
    period,
    businessName: opts.businessName,
    leads: real,
    total,
    spam: leads.length - total,
    afterHours: real.filter((l) => l.afterHours).length,
    answered: responded.length,
    medianResponseSeconds: median(responded.map((l) => l.responseSeconds!)),
    // "No owner reply yet" with no inbound mail wired up means: nothing has
    // happened to this lead since the automatic reply went out.
    awaiting: real.filter((l) => l.status === 'new').length,
    byService: [...services.entries()]
      .map(([service, count]) => ({ service, count }))
      .sort((a, b) => b.count - a.count || a.service.localeCompare(b.service)),
    previousTotal,
    weekOverWeek: total - previousTotal,
    attributedRevenueCents: revenueRows[0]?.cents ?? 0,
    attributedJobs: revenueRows[0]?.jobs ?? 0,
    wonThisPeriod: real.filter((l) => l.status === 'won').length,
    hoursConfigured,
    openQuotes: quoteRows,
    openQuoteValueCents: quoteRows.reduce((n, q) => n + (q.amount_cents ?? 0), 0),
    intakeStarted: real.filter((l) => l.intakeStarted).length,
    intakeCompleted: real.filter((l) => l.intakeCompleted).length,
  };
}

// ---------------------------------------------------------------------------
// The internal digest — one email to me, covering every tenant.
// ---------------------------------------------------------------------------

export interface TenantDigestRow {
  tenantId: string;
  name: string;
  slug: string;
  status: string;
  leads: number;
  previousLeads: number;
  answered: number;
  blocked: number;
  failedJobs: number;
  sent: number;
  bounced: number;
  bounceRate: number;
  lastLeadAt: Date | null;
  /** Last time anyone opened the owner dashboard. Null means never. */
  lastLoginAt: Date | null;
  /** Whether that is long enough ago to be a churn signal. */
  dormant: boolean;
}

export interface InternalDigest {
  periodStart: Date;
  periodEnd: Date;
  weekStart: string;
  tenants: TenantDigestRow[];
  totals: {
    leads: number;
    previousLeads: number;
    failedJobs: number;
    silent: number;
    /** Tenants nobody has logged into in 30 days. */
    dormant: number;
  };
}

/**
 * Cross-tenant, so it runs as the owner role deliberately.
 *
 * The column that matters is `leads`: a tenant at zero for two weeks is a
 * cancellation forming, and the only way I find out in time is if this email
 * says so on a Monday morning rather than a support ticket in November.
 */
export async function gatherInternalDigest(period: {
  periodStart: Date;
  periodEnd: Date;
  prevStart: Date;
  prevEnd: Date;
  weekStart: string;
}): Promise<InternalDigest> {
  const tenants = await withAdmin(async (db) => {
    const { rows } = await db.query<TenantDigestRow>(
      `select t.id                                             as "tenantId",
              t.name,
              t.slug,
              t.status,
              coalesce(cur.n, 0)                               as leads,
              coalesce(prev.n, 0)                              as "previousLeads",
              coalesce(cur.answered, 0)                        as answered,
              coalesce(cur.blocked, 0)                         as blocked,
              coalesce(j.failed, 0)                            as "failedJobs",
              coalesce(m.sent, 0)                              as sent,
              coalesce(m.bounced, 0)                           as bounced,
              cur.last_lead_at                                 as "lastLeadAt",
              app.last_login_at                                as "lastLoginAt"
         from tenants t
         left join lateral (
           select count(*) filter (where status <> 'spam')::int          as n,
                  count(*) filter (where first_response_at is not null)::int as answered,
                  count(*) filter (where ai_status = 'blocked')::int     as blocked,
                  max(received_at)                                       as last_lead_at
             from leads
            where tenant_id = t.id and received_at >= $1 and received_at < $2
         ) cur on true
         left join lateral (
           select count(*) filter (where status <> 'spam')::int as n
             from leads
            where tenant_id = t.id and received_at >= $3 and received_at < $4
         ) prev on true
         left join lateral (
           select count(*)::int as failed
             from jobs
            where tenant_id = t.id and status = 'failed' and updated_at >= $1
         ) j on true
         left join lateral (
           -- Nobody opening the dashboard is a churn signal, and the guide is
           -- explicit that it belongs here rather than being quietly ignored.
           select max(last_login_at) as last_login_at
             from owner_users where tenant_id = t.id
         ) app on true
         left join lateral (
           select count(*) filter (where delivery_status <> 'queued')::int              as sent,
                  count(*) filter (where delivery_status in ('bounced','complained'))::int as bounced
             from messages
            where tenant_id = t.id and direction = 'outbound' and created_at >= $1
         ) m on true
        where t.status <> 'cancelled'
        order by coalesce(cur.n, 0) desc, t.name`,
      [period.periodStart, period.periodEnd, period.prevStart, period.prevEnd],
    );
    return rows;
  });

  const dormantBefore = new Date(period.periodEnd.getTime() - 30 * 86_400_000);

  const withRates = tenants.map((t) => ({
    ...t,
    bounceRate: t.sent === 0 ? 0 : t.bounced / t.sent,
    lastLeadAt: t.lastLeadAt ?? null,
    lastLoginAt: t.lastLoginAt ? new Date(t.lastLoginAt) : null,
    // A client who has not opened the dashboard in a month is either fine with
    // the Monday email being the whole product, or on their way out. Both are
    // worth knowing; neither is visible from lead volume alone.
    dormant: !t.lastLoginAt || new Date(t.lastLoginAt) < dormantBefore,
  }));

  return {
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    weekStart: period.weekStart,
    tenants: withRates,
    totals: {
      leads: withRates.reduce((n, t) => n + t.leads, 0),
      previousLeads: withRates.reduce((n, t) => n + t.previousLeads, 0),
      failedJobs: withRates.reduce((n, t) => n + t.failedJobs, 0),
      silent: withRates.filter((t) => t.leads === 0).length,
      dormant: withRates.filter((t) => t.dormant).length,
    },
  };
}
