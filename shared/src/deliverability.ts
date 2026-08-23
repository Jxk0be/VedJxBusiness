import { env } from './env.js';
import { logger } from './logger.js';
import { withAdmin, sql, type Db } from './db.js';
import { resend } from './email.js';
import { recordEvent } from './jobs.js';

/**
 * Below this many sends in the window, a bounce rate is noise — one bad address
 * out of three is 33% and means nothing.
 */
const MIN_VOLUME_FOR_PAUSE = 20;
const WINDOW_DAYS = 7;

export interface BounceStats {
  sent: number;
  bounced: number;
  complained: number;
  rate: number;
}

export async function bounceStats(tenantId: string, db?: Db): Promise<BounceStats> {
  const query = `
    select count(*) filter (where delivery_status <> 'queued')::int          as sent,
           count(*) filter (where delivery_status = 'bounced')::int          as bounced,
           count(*) filter (where delivery_status = 'complained')::int       as complained
      from messages
     where tenant_id = $1
       and direction = 'outbound'
       and created_at > now() - make_interval(days => $2::int)`;

  const rows = db
    ? (await db.query<BounceStats>(query, [tenantId, WINDOW_DAYS])).rows
    : await sql<BounceStats>(query, [tenantId, WINDOW_DAYS]);

  const row = rows[0] ?? { sent: 0, bounced: 0, complained: 0, rate: 0 };
  const bad = row.bounced + row.complained;
  return { ...row, rate: row.sent === 0 ? 0 : bad / row.sent };
}

/**
 * One tenant's bad list can sink deliverability for every other client on the
 * same Resend account. Pause aggressively; an angry client is cheaper than a
 * domain reputation you cannot buy back.
 */
export async function enforceBounceThreshold(tenantId: string): Promise<boolean> {
  const stats = await bounceStats(tenantId);
  if (stats.sent < MIN_VOLUME_FOR_PAUSE) return false;
  if (stats.rate < env.BOUNCE_PAUSE_THRESHOLD) return false;

  const paused = await withAdmin(async (db) => {
    const { rows } = await db.query<{ name: string; slug: string }>(
      `update tenants set status = 'paused'
        where id = $1 and status <> 'paused'
        returning name, slug`,
      [tenantId],
    );
    return rows[0] ?? null;
  });

  if (!paused) return false;

  await recordEvent(tenantId, 'tenant.paused', tenantId, {
    reason: 'bounce_rate',
    ...stats,
  });

  logger.error(
    { tenant: tenantId, slug: paused.slug, ...stats },
    'tenant paused: bounce rate above threshold',
  );

  await sendInternalAlert(
    `[LeadLine] Paused ${paused.name} — ${(stats.rate * 100).toFixed(1)}% bounce rate`,
    [
      `${paused.name} (${paused.slug}) has been paused.`,
      ``,
      `Window:      last ${WINDOW_DAYS} days`,
      `Sent:        ${stats.sent}`,
      `Bounced:     ${stats.bounced}`,
      `Complaints:  ${stats.complained}`,
      `Rate:        ${(stats.rate * 100).toFixed(1)}%  (threshold ${(env.BOUNCE_PAUSE_THRESHOLD * 100).toFixed(0)}%)`,
      ``,
      `Nothing will send for this tenant until you set status back to 'active'.`,
      `Check their lead sources before you unpause: a spike like this is usually`,
      `either form spam or a bad address on the owner's side.`,
    ].join('\n'),
  );

  return true;
}

/**
 * Internal alerts to you, not to a client. Sends from the platform domain, so
 * it needs frontedesk.com verified in Resend; logs loudly and gives up
 * otherwise rather than failing the caller.
 *
 * Returns whether anything actually went out, so a caller that records "sent"
 * cannot record it for an alert that was only ever logged.
 */
export async function sendInternalAlert(
  subject: string,
  text: string,
  html?: string,
): Promise<boolean> {
  if (!env.INTERNAL_ALERT_EMAIL || !env.RESEND_API_KEY) {
    logger.warn({ subject }, 'internal alert not sent: INTERNAL_ALERT_EMAIL or RESEND_API_KEY unset');
    return false;
  }
  try {
    const { error } = await resend().emails.send({
      from: `LeadLine <alerts@${env.APP_DOMAIN}>`,
      to: env.INTERNAL_ALERT_EMAIL,
      subject,
      text,
      ...(html ? { html } : {}),
    });
    if (error) throw new Error(`${error.name}: ${error.message}`);
    return true;
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err), subject },
      'internal alert failed to send',
    );
    return false;
  }
}
