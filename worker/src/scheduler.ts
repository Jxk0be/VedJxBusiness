import {
  env,
  logger,
  withAdmin,
  enqueue,
  gatherInternalDigest,
  renderInternalDigest,
  sendInternalAlert,
} from '@leadline/shared';

/**
 * Monday, 7am, in each tenant's own timezone.
 *
 * There is no external cron. A tenant in Knoxville and one in Phoenix have
 * different Mondays, and a single UTC cron would mail one of them at 2am — so
 * the schedule is a query, not a crontab: every few minutes, ask Postgres
 * which tenants' local Monday 7am has passed without a report going out. That
 * also means a worker that was down all Monday morning still sends the report
 * when it comes back, instead of missing the tick and skipping the week.
 *
 * `at time zone` does the local-wall-clock arithmetic, DST included, against
 * the timezone on each tenant's profile.
 */

export interface DueTenant {
  tenantId: string;
  slug: string;
  timezone: string;
  weekStart: string;
  periodStart: Date;
  periodEnd: Date;
  prevStart: Date;
  prevEnd: Date;
}

/**
 * Tenants whose report for last week is due and has not gone out.
 *
 * Excluded: paused and cancelled tenants, tenants with no profile, tenants
 * created after the week being reported on (a client onboarded on Thursday
 * should not open with an email about a week he was not a customer for), and
 * any week already sent or explicitly skipped.
 */
export async function dueTenants(hour: number, at?: Date): Promise<DueTenant[]> {
  return withAdmin(async (db) => {
    const { rows } = await db.query<DueTenant>(
      `with base as (
         select t.id, t.slug, t.created_at, bp.timezone as tz,
                date_trunc('week', (coalesce($2::timestamptz, now()) at time zone bp.timezone))
                  as this_week
           from tenants t
           join business_profiles bp on bp.tenant_id = t.id
          where t.status in ('active', 'onboarding')
       )
       select id                                                  as "tenantId",
              slug,
              tz                                                  as timezone,
              (this_week - interval '7 days')::date::text          as "weekStart",
              ((this_week - interval '7 days')  at time zone tz)   as "periodStart",
              ( this_week                       at time zone tz)   as "periodEnd",
              ((this_week - interval '14 days') at time zone tz)   as "prevStart",
              ((this_week - interval '7 days')  at time zone tz)   as "prevEnd"
         from base
        where (coalesce($2::timestamptz, now()) at time zone tz)
                >= this_week + make_interval(hours => $1::int)
          and created_at < (this_week at time zone tz)
          and not exists (
                select 1 from report_runs r
                 where r.tenant_id = base.id
                   and r.kind = 'weekly_owner'
                   and r.week_start = (this_week - interval '7 days')::date
                   and (r.sent_at is not null or r.skipped_reason is not null)
              )
        order by slug`,
      [hour, at ?? null],
    );
    return rows;
  });
}

/** Enqueue one weekly_report job per due tenant. Safe to call repeatedly. */
export async function enqueueDueReports(hour: number, at?: Date): Promise<number> {
  const due = await dueTenants(hour, at);
  let queued = 0;

  for (const tenant of due) {
    const id = await enqueue(
      tenant.tenantId,
      'weekly_report',
      {
        weekStart: tenant.weekStart,
        periodStart: tenant.periodStart.toISOString(),
        periodEnd: tenant.periodEnd.toISOString(),
        prevStart: tenant.prevStart.toISOString(),
        prevEnd: tenant.prevEnd.toISOString(),
      },
      { dedupeKey: `weekly_report:${tenant.weekStart}` },
    );
    if (id) {
      queued++;
      logger.info(
        { tenant: tenant.tenantId, slug: tenant.slug, weekStart: tenant.weekStart },
        'weekly report queued',
      );
    }
  }

  return queued;
}

// ---------------------------------------------------------------------------
// The internal digest
// ---------------------------------------------------------------------------

interface InternalPeriod {
  weekStart: string;
  periodStart: Date;
  periodEnd: Date;
  prevStart: Date;
  prevEnd: Date;
}

async function internalPeriodIfDue(hour: number, at?: Date): Promise<InternalPeriod | null> {
  return withAdmin(async (db) => {
    const { rows } = await db.query<InternalPeriod>(
      `with base as (
         select date_trunc('week', (coalesce($3::timestamptz, now()) at time zone $1)) as this_week
       )
       select (this_week - interval '7 days')::date::text          as "weekStart",
              ((this_week - interval '7 days')  at time zone $1)   as "periodStart",
              ( this_week                       at time zone $1)   as "periodEnd",
              ((this_week - interval '14 days') at time zone $1)   as "prevStart",
              ((this_week - interval '7 days')  at time zone $1)   as "prevEnd"
         from base
        where (coalesce($3::timestamptz, now()) at time zone $1)
                >= this_week + make_interval(hours => $2::int)
          and not exists (
                select 1 from report_runs r
                 where r.tenant_id is null
                   and r.kind = 'internal_digest'
                   and r.week_start = (this_week - interval '7 days')::date
                   and (r.sent_at is not null or r.skipped_reason is not null)
              )`,
      [env.INTERNAL_REPORT_TZ, hour, at ?? null],
    );
    return rows[0] ?? null;
  });
}

/**
 * One email to me covering every tenant. Its job is to make a silent client
 * impossible to miss: zero leads for two weeks is a cancellation forming, and
 * it should reach me on a Monday rather than as a support ticket in November.
 *
 * Not a job row, because jobs belong to a tenant and this belongs to all of
 * them. The row is stamped after the attempt either way — sent_at when it went
 * out, skipped_reason when it could not — so one unconfigured setting produces
 * one warning a week rather than one every tick.
 */
export async function sendInternalDigestIfDue(hour: number, at?: Date): Promise<boolean> {
  const period = await internalPeriodIfDue(hour, at);
  if (!period) return false;

  const digest = await gatherInternalDigest(period);
  const email = renderInternalDigest(digest);

  // If it did not actually go out, record why rather than stamping sent_at —
  // an unconfigured INTERNAL_ALERT_EMAIL must not look like a delivered digest.
  const delivered = await sendInternalAlert(email.subject, email.text, email.html);

  await withAdmin((db) =>
    db.query(
      `insert into report_runs (tenant_id, kind, week_start, period_start, period_end,
                                stats, sent_at, skipped_reason)
       values (null, 'internal_digest', $1::date, $2, $3, $4::jsonb, $5, $6)
       on conflict (kind, week_start) where tenant_id is null
       do update set sent_at = excluded.sent_at,
                     stats = excluded.stats,
                     skipped_reason = excluded.skipped_reason`,
      [
        period.weekStart,
        period.periodStart,
        period.periodEnd,
        JSON.stringify(digest.totals),
        delivered ? new Date() : null,
        delivered ? null : 'INTERNAL_ALERT_EMAIL or RESEND_API_KEY is not set',
      ],
    ),
  );

  logger[delivered ? 'info' : 'warn'](
    { weekStart: period.weekStart, delivered, ...digest.totals },
    delivered ? 'internal digest sent' : 'internal digest built but not delivered',
  );
  return delivered;
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

export interface SchedulerOptions {
  tickMs?: number;
  /** Local hour reports go out. Defaults to REPORT_HOUR. */
  hour?: number;
  name?: string;
}

export interface Scheduler {
  tick(at?: Date): Promise<{ queued: number; digest: boolean }>;
  start(): void;
  stop(): Promise<void>;
}

export function createReportScheduler(opts: SchedulerOptions = {}): Scheduler {
  const tickMs = opts.tickMs ?? env.REPORT_TICK_MS;
  const hour = opts.hour ?? env.REPORT_HOUR;
  const name = opts.name ?? 'report-scheduler';

  let timer: NodeJS.Timeout | null = null;
  let stopping = false;
  let inFlight: Promise<unknown> = Promise.resolve();

  async function tick(at?: Date): Promise<{ queued: number; digest: boolean }> {
    const queued = await enqueueDueReports(hour, at);
    // A failure here must not stop tenant reports from being queued next tick.
    let digest = false;
    try {
      digest = await sendInternalDigestIfDue(hour, at);
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'internal digest failed; will retry next tick',
      );
    }
    return { queued, digest };
  }

  async function loop(): Promise<void> {
    if (stopping) return;
    try {
      inFlight = tick();
      await inFlight;
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err), name },
        'report scheduler tick failed',
      );
    } finally {
      if (!stopping) timer = setTimeout(() => void loop(), tickMs);
    }
  }

  return {
    tick,
    start() {
      if (timer) return;
      stopping = false;
      logger.info({ name, tickMs, hour, tz: env.INTERNAL_REPORT_TZ }, 'report scheduler started');
      void loop();
    },
    async stop() {
      stopping = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await inFlight.catch(() => {});
      logger.info({ name }, 'report scheduler stopped');
    },
  };
}
