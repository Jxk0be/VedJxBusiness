import { describe, it, expect, afterAll } from 'vitest';
import { createTestTenant, dropTestTenant } from '../../tests/helpers.js';
import { withAdmin, withTenant, sql } from '../../shared/src/db.js';
import { logger } from '../../shared/src/logger.js';
import { reportPeriod } from '../../shared/src/report.js';
import { createWeeklyReport } from '../src/handlers/weekly-report.js';
import { dueTenants, enqueueDueReports, sendInternalDigestIfDue } from '../src/scheduler.js';
import type { Job } from '../../shared/src/types.js';
import type { SendEmailInput, SendEmailResult } from '../../shared/src/email.js';

const TZ = 'America/New_York';
const NOW = new Date('2026-08-19T15:00:00Z'); // a Wednesday
const HOURS = {
  mon: { open: '07:30', close: '17:00' },
  sat: { open: '08:00', close: '12:00' },
  sun: null,
};

const tenants: string[] = [];

interface Sent {
  to: string | string[];
  subject: string;
  idempotencyKey: string;
}

/** Collects sends and honours the idempotency contract the real one provides. */
function recorder() {
  const sent: Sent[] = [];
  const keys = new Set<string>();
  const send = async (input: SendEmailInput): Promise<SendEmailResult> => {
    if (keys.has(input.idempotencyKey)) {
      return { messageId: null, providerMessageId: null, skipped: true };
    }
    keys.add(input.idempotencyKey);
    sent.push({ to: input.to, subject: input.subject, idempotencyKey: input.idempotencyKey });
    return { messageId: null, providerMessageId: null, skipped: false };
  };
  return { sent, send };
}

async function scenario(
  opts: { ownerEmails?: string[]; leads?: number; createdAt?: Date; status?: string } = {},
) {
  const tenant = await createTestTenant('weekly');
  tenants.push(tenant.id);
  const period = await reportPeriod(TZ, NOW);

  await withAdmin(async (db) => {
    await db.query(
      `update tenants set created_at = $2, status = $3 where id = $1`,
      [tenant.id, opts.createdAt ?? new Date('2026-01-01T00:00:00Z'), opts.status ?? 'active'],
    );
    await db.query(
      `insert into business_profiles (tenant_id, timezone, business_hours, owner_emails)
       values ($1, $2, $3::jsonb, $4::jsonb)`,
      [
        tenant.id, TZ, JSON.stringify(HOURS),
        JSON.stringify(opts.ownerEmails ?? ['owner@example.com']),
      ],
    );
    for (let i = 0; i < (opts.leads ?? 2); i++) {
      const receivedAt = new Date(period.periodStart.getTime() + (9 + i * 24) * 3_600_000);
      await db.query(
        `insert into leads (tenant_id, name, message, service_type, status,
                            received_at, first_response_at)
         values ($1, $2, 'test lead', 'AC repair', 'new', $3, $4)`,
        [tenant.id, `Lead ${i}`, receivedAt, new Date(receivedAt.getTime() + 45_000)],
      );
    }
  });

  return { tenantId: tenant.id, period };
}

function makeJob(tenantId: string, period: Awaited<ReturnType<typeof reportPeriod>>): Job {
  return {
    id: '00000000-0000-0000-0000-000000000009',
    tenant_id: tenantId,
    type: 'weekly_report',
    payload: {
      weekStart: period.weekStart,
      periodStart: period.periodStart.toISOString(),
      periodEnd: period.periodEnd.toISOString(),
      prevStart: period.prevStart.toISOString(),
      prevEnd: period.prevEnd.toISOString(),
    },
    status: 'running',
    attempts: 1,
    max_attempts: 5,
    run_after: new Date(),
    last_error: null,
    created_at: new Date(),
  };
}

const run = (tenantId: string, job: Job, send: ReturnType<typeof recorder>['send']) =>
  withTenant(tenantId, (db) =>
    createWeeklyReport({
      send,
      leadUrl: (t, l) => `https://api.test/r/${t}.${l}`,
    })({ db, job: job as never, log: logger } as never),
  );

afterAll(async () => {
  for (const id of tenants) await dropTestTenant(id);
});

describe('the weekly_report handler', () => {
  it('sends one report and records what went out', async () => {
    const { tenantId, period } = await scenario();
    const { sent, send } = recorder();

    await run(tenantId, makeJob(tenantId, period), send);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual(['owner@example.com']);
    expect(sent[0]!.subject).toContain('2 leads last week');

    const [row] = await sql<{
      sent_at: Date | null; week_start: string; stats: { total: number }; recipients: string[];
    }>(`select sent_at, week_start::text, stats, recipients from report_runs where tenant_id = $1`,
      [tenantId]);
    expect(row!.sent_at).not.toBeNull();
    expect(row!.week_start).toBe(period.weekStart);
    expect(row!.stats.total).toBe(2);
    expect(row!.recipients).toEqual(['owner@example.com']);
  });

  // A replay is normal: a crash after the send, a manual requeue, two workers.
  // Sending an owner two copies of his week would look worse than sending none.
  it('never sends the same week twice, however many times it runs', async () => {
    const { tenantId, period } = await scenario();
    const { sent, send } = recorder();
    const job = makeJob(tenantId, period);

    await run(tenantId, job, send);
    await run(tenantId, job, send);
    await run(tenantId, job, send);

    expect(sent).toHaveLength(1);
    const rows = await sql(`select id from report_runs where tenant_id = $1`, [tenantId]);
    expect(rows).toHaveLength(1);
  });

  // The report_runs row is claimed before the send. If the process died there,
  // the retry must still send rather than believing the week is done.
  it('finishes a run that was claimed but never sent', async () => {
    const { tenantId, period } = await scenario();
    await withAdmin((db) =>
      db.query(
        `insert into report_runs (tenant_id, kind, week_start, period_start, period_end)
         values ($1, 'weekly_owner', $2::date, $3, $4)`,
        [tenantId, period.weekStart, period.periodStart, period.periodEnd],
      ),
    );

    const { sent, send } = recorder();
    await run(tenantId, makeJob(tenantId, period), send);

    expect(sent).toHaveLength(1);
    const [row] = await sql<{ sent_at: Date | null }>(
      `select sent_at from report_runs where tenant_id = $1`, [tenantId]);
    expect(row!.sent_at).not.toBeNull();
  });

  it('records a skip instead of retrying forever when nobody can receive it', async () => {
    const { tenantId, period } = await scenario({ ownerEmails: [] });
    const { sent, send } = recorder();

    await run(tenantId, makeJob(tenantId, period), send);

    expect(sent).toHaveLength(0);
    const [row] = await sql<{ sent_at: Date | null; skipped_reason: string | null }>(
      `select sent_at, skipped_reason from report_runs where tenant_id = $1`, [tenantId]);
    expect(row!.sent_at).toBeNull();
    expect(row!.skipped_reason).toContain('owner_emails');
  });

  // A silent week is information the owner is paying for, not something to hide.
  it('still sends on a week with no leads', async () => {
    const { tenantId, period } = await scenario({ leads: 0 });
    const { sent, send } = recorder();

    await run(tenantId, makeJob(tenantId, period), send);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toContain('no new leads last week');
  });
});

describe('the report scheduler', () => {
  it('queues a due tenant once, and not again while the job is pending', async () => {
    const { tenantId } = await scenario();

    const due = await dueTenants(7, NOW);
    expect(due.map((t) => t.tenantId)).toContain(tenantId);

    await enqueueDueReports(7, NOW);
    await enqueueDueReports(7, NOW);

    const jobs = await sql(
      `select id from jobs where tenant_id = $1 and type = 'weekly_report'`, [tenantId]);
    expect(jobs).toHaveLength(1);
  });

  it('waits until the local hour has actually arrived', async () => {
    const { tenantId } = await scenario();
    // Monday 06:30 Eastern — half an hour early, so nothing should go out yet.
    const early = new Date('2026-08-17T10:30:00Z');
    const due = await dueTenants(7, early);
    expect(due.map((t) => t.tenantId)).not.toContain(tenantId);

    // Monday 07:05 Eastern — now it is due.
    const onTime = new Date('2026-08-17T11:05:00Z');
    expect((await dueTenants(7, onTime)).map((t) => t.tenantId)).toContain(tenantId);
  });

  it('skips a tenant who was not a customer during the week being reported', async () => {
    const { tenantId } = await scenario({ createdAt: new Date('2026-08-18T00:00:00Z') });
    expect((await dueTenants(7, NOW)).map((t) => t.tenantId)).not.toContain(tenantId);
  });

  it('skips paused tenants', async () => {
    const { tenantId } = await scenario({ status: 'paused' });
    expect((await dueTenants(7, NOW)).map((t) => t.tenantId)).not.toContain(tenantId);
  });

  it('does not re-queue a week that already went out', async () => {
    const { tenantId, period } = await scenario();
    await run(tenantId, makeJob(tenantId, period), recorder().send);

    expect((await dueTenants(7, NOW)).map((t) => t.tenantId)).not.toContain(tenantId);
  });

  // Without an alert address there is nothing to send to. Recording that is
  // what stops the scheduler rebuilding and re-warning every five minutes.
  it('records an undelivered digest as skipped rather than sent', async () => {
    const week = '2019-01-07'; // a week nothing else in the suite touches
    await withAdmin((db) =>
      db.query(`delete from report_runs where tenant_id is null and week_start = $1::date`, [week]),
    );

    const delivered = await sendInternalDigestIfDue(7, new Date('2019-01-16T15:00:00Z'));

    const [row] = await sql<{ sent_at: Date | null; skipped_reason: string | null }>(
      `select sent_at, skipped_reason from report_runs
        where tenant_id is null and week_start = $1::date`, [week]);

    if (delivered) {
      // INTERNAL_ALERT_EMAIL is configured in this environment.
      expect(row!.sent_at).not.toBeNull();
      expect(row!.skipped_reason).toBeNull();
    } else {
      expect(row!.sent_at).toBeNull();
      expect(row!.skipped_reason).toContain('INTERNAL_ALERT_EMAIL');
    }

    // Either way the week is settled, so the next tick does nothing.
    expect(await sendInternalDigestIfDue(7, new Date('2019-01-16T15:00:00Z'))).toBe(false);
    await withAdmin((db) =>
      db.query(`delete from report_runs where tenant_id is null and week_start = $1::date`, [week]),
    );
  });

  it('gives each tenant their own local week boundaries', async () => {
    const { tenantId } = await scenario();
    await withAdmin((db) =>
      db.query(`update business_profiles set timezone = 'America/Phoenix' where tenant_id = $1`, [
        tenantId,
      ]),
    );

    const due = await dueTenants(7, NOW);
    const phoenix = due.find((t) => t.tenantId === tenantId)!;
    expect(phoenix.timezone).toBe('America/Phoenix');
    expect(phoenix.periodStart.toISOString()).toBe('2026-08-10T07:00:00.000Z');
  });
});
