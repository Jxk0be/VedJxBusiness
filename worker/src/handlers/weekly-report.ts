import {
  sendEmail,
  idempotencyKeyFor,
  recordEvent,
  gatherWeeklyStats,
  renderWeeklyReport,
  leadLinkUrl,
  quoteLinkUrl,
  appLoginUrl,
  TOKEN_TTL_DAYS,
  type BusinessProfile,
  type ReportPeriod,
  type Db,
} from '@leadline/shared';
import type { JobHandler } from '../registry.js';

/**
 * The Monday report.
 *
 * Scheduled by worker/src/scheduler.ts once the tenant's local Monday 7am has
 * passed. Everything about this handler assumes it will run more than once for
 * the same week — a retry, a replay, two workers — and that sending the same
 * owner two copies of his week would look worse than sending none.
 *
 * Three layers stop that:
 *   report_runs   unique on (tenant_id, kind, week_start), claimed up front
 *   sent_at       set only after the send, so a crashed run resumes
 *   sendEmail     idempotency key, which is the one that actually guarantees it
 */

interface Payload {
  weekStart: string;
  periodStart: string;
  periodEnd: string;
  prevStart: string;
  prevEnd: string;
}

interface TenantRow {
  businessName: string;
  profile: BusinessProfile | null;
}

async function loadTenant(db: Db, tenantId: string): Promise<TenantRow | null> {
  const { rows } = await db.query<TenantRow>(
    `select t.name as "businessName", to_jsonb(bp.*) as profile
       from tenants t
       left join business_profiles bp on bp.tenant_id = t.id
      where t.id = $1`,
    [tenantId],
  );
  return rows[0] ?? null;
}

export interface WeeklyReportDeps {
  send: typeof sendEmail;
  /** Injected so tests can render links without a signing secret. */
  leadUrl: (tenantId: string, leadId: string) => string;
  quoteUrl: (tenantId: string, quoteId: string) => string;
}

export function createWeeklyReport(deps: Partial<WeeklyReportDeps> = {}): JobHandler<Payload> {
  const send = deps.send ?? sendEmail;
  const leadUrl = deps.leadUrl ?? ((tenantId, leadId) => leadLinkUrl(tenantId, leadId));
  const quoteUrl = deps.quoteUrl ?? ((tenantId, quoteId) => quoteLinkUrl(tenantId, quoteId));

  return async ({ db, job, log }) => {
    const tenantId = job.tenant_id;
    const period: ReportPeriod = {
      timezone: 'UTC', // replaced below from the profile
      weekStart: job.payload.weekStart,
      periodStart: new Date(job.payload.periodStart),
      periodEnd: new Date(job.payload.periodEnd),
      prevStart: new Date(job.payload.prevStart),
      prevEnd: new Date(job.payload.prevEnd),
    };

    const tenant = await loadTenant(db, tenantId);
    if (!tenant) {
      log.warn({ tenantId }, 'tenant vanished before its report could be built');
      return;
    }
    if (!tenant.profile) {
      throw new Error(`Tenant ${tenantId} has no business_profile; cannot build a report`);
    }
    period.timezone = tenant.profile.timezone;

    // --- claim the week ---------------------------------------------------
    const { rows: claimRows } = await db.query<{ id: string; sent_at: Date | null }>(
      `insert into report_runs (tenant_id, kind, week_start, period_start, period_end)
       values ($1, 'weekly_owner', $2::date, $3, $4)
       on conflict (tenant_id, kind, week_start) where tenant_id is not null
       do update set updated_at = now()
       returning id, sent_at`,
      [tenantId, period.weekStart, period.periodStart, period.periodEnd],
    );
    const run = claimRows[0]!;

    if (run.sent_at) {
      log.info({ tenantId, weekStart: period.weekStart }, 'report already sent for this week');
      return;
    }

    const recipients = tenant.profile.owner_emails ?? [];
    if (recipients.length === 0) {
      // Nobody to tell. Record it rather than retrying forever — this is an
      // onboarding gap, not a transient failure.
      log.error({ tenantId }, 'no owner_emails on profile; weekly report has no recipient');
      await db.query(
        `update report_runs set skipped_reason = $2 where id = $1`,
        [run.id, 'no owner_emails on the business profile'],
      );
      return;
    }

    // --- build ------------------------------------------------------------
    const stats = await gatherWeeklyStats({
      db,
      tenantId,
      businessName: tenant.businessName,
      timezone: tenant.profile.timezone,
      businessHours: tenant.profile.business_hours,
      period,
    });

    // --- the dashboard button ---------------------------------------------
    //
    // One email goes to every owner_email, so the link it carries is minted
    // for whichever of them has a dashboard account, first match wins. That
    // makes the login event attribute to one person even if another opens it
    // — worth knowing when reading the churn signal, and not worth splitting
    // this into one email per recipient to fix, because everyone on that list
    // can already read every lead in the message itself.
    const { rows: appUsers } = await db.query<{ id: string; email: string }>(
      `select id, email from owner_users
        where disabled_at is null and lower(email) = any($1::text[])
        order by created_at asc
        limit 1`,
      [recipients.map((r) => r.toLowerCase())],
    );
    const appUser = appUsers[0];

    const email = renderWeeklyReport(stats, {
      leadUrl: (leadId) => leadUrl(tenantId, leadId),
      quoteUrl: (quoteId) => quoteUrl(tenantId, quoteId),
      brandColor: tenant.profile.brand_color,
      logoUrl: tenant.profile.logo_url,
      // The report's other links live 30 days; a login link that died sooner
      // than the email it sits in would be a support call.
      appUrl: appUser ? appLoginUrl(tenantId, appUser.id, { ttlDays: TOKEN_TTL_DAYS }) : null,
    });

    // --- send -------------------------------------------------------------
    const result = await send({
      tenantId,
      to: recipients,
      subject: email.subject,
      html: email.html,
      text: email.text,
      idempotencyKey: idempotencyKeyFor(['weekly_report', tenantId, period.weekStart]),
      tags: { kind: 'weekly_report' },
      db,
    });

    await db.query(
      `update report_runs
          set sent_at = now(), stats = $2::jsonb, recipients = $3::jsonb, message_id = $4
        where id = $1`,
      [
        run.id,
        JSON.stringify({
          total: stats.total,
          spam: stats.spam,
          afterHours: stats.afterHours,
          answered: stats.answered,
          medianResponseSeconds: stats.medianResponseSeconds,
          awaiting: stats.awaiting,
          previousTotal: stats.previousTotal,
          weekOverWeek: stats.weekOverWeek,
          attributedRevenueCents: stats.attributedRevenueCents,
          attributedJobs: stats.attributedJobs,
          byService: stats.byService,
        }),
        JSON.stringify(recipients),
        result.messageId,
      ],
    );

    await recordEvent(
      tenantId,
      'report.sent',
      run.id,
      { weekStart: period.weekStart, total: stats.total, afterHours: stats.afterHours },
      db,
    );

    log.info(
      {
        tenantId,
        weekStart: period.weekStart,
        leads: stats.total,
        afterHours: stats.afterHours,
        skipped: result.skipped,
      },
      'weekly report sent',
    );
  };
}

export const weeklyReport = createWeeklyReport();
