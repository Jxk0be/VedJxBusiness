import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import {
  env,
  logger,
  withTenant,
  recordEvent,
  verifyToken,
  InvalidTokenError,
  TokenSecretMissingError,
  stopSequence,
  type Db,
  type Lead,
} from '@leadline/shared';
import { hit } from '../lib/rate-limit.js';
import {
  leadPage,
  quotePage,
  messagePage,
  type LeadPageData,
  type QuotePageData,
} from '../views/lead-page.js';

/**
 * The passwordless lead page linked from every row of the Monday report.
 *
 * Two rules shape this file:
 *
 *   GET never mutates. Email clients, link scanners and corporate mail
 *   gateways fetch every URL in a message before a human sees it. A
 *   "mark won" GET would have every lead won by Monday lunchtime.
 *
 *   The token is the only credential, so it is verified before anything else
 *   and the tenant it names is the tenant the query runs as — the lead is then
 *   loaded through withTenant, so RLS, not a WHERE clause, is what stops a
 *   token for one business reaching another's leads.
 */

const MAX_VALUE_CENTS = 100_000_000; // $1M — a typo past this poisons the number
const HOUR = 3_600_000;

interface LoadedLead {
  lead: Lead;
  businessName: string;
  timezone: string;
  brandColor: string | null;
  reply: string | null;
  attributedRevenueCents: number;
  attributedJobs: number;
}

async function loadLead(db: Db, leadId: string): Promise<LoadedLead | null> {
  const { rows } = await db.query<LoadedLead>(
    `select to_jsonb(l.*)                            as lead,
            t.name                                   as "businessName",
            coalesce(bp.timezone, 'America/New_York') as timezone,
            bp.brand_color                           as "brandColor",
            (select m.body
               from messages m
              where m.lead_id = l.id and m.direction = 'outbound'
              order by m.created_at
              limit 1)                               as reply
       from leads l
       join tenants t on t.id = l.tenant_id
       left join business_profiles bp on bp.tenant_id = l.tenant_id
      where l.id = $1`,
    [leadId],
  );
  const row = rows[0];
  if (!row) return null;

  // Only jobs a person explicitly marked. Recomputed on every view so the
  // number on the page and the number in the next report cannot disagree.
  const { rows: totals } = await db.query<{ cents: number; jobs: number }>(
    `select coalesce(sum(est_value_cents), 0)::bigint as cents,
            count(*)::int                             as jobs
       from leads
      where status = 'won' and outcome_marked_at is not null`,
  );

  return {
    ...row,
    // to_jsonb hands back ISO strings; the views want real Dates.
    lead: {
      ...row.lead,
      received_at: new Date(row.lead.received_at),
      first_response_at: row.lead.first_response_at
        ? new Date(row.lead.first_response_at)
        : null,
    },
    attributedRevenueCents: totals[0]?.cents ?? 0,
    attributedJobs: totals[0]?.jobs ?? 0,
  };
}

async function loadQuote(db: Db, quoteId: string): Promise<QuotePageData | null> {
  const { rows } = await db.query<QuotePageData & { amountCents: number | null }>(
    `select t.name                                   as "businessName",
            coalesce(bp.timezone, 'America/New_York') as timezone,
            bp.brand_color                           as "brandColor",
            q.customer_name                          as "customerName",
            q.customer_email                         as "customerEmail",
            q.service,
            q.amount_cents                           as "amountCents",
            q.status,
            (q.stopped_at is not null)               as stopped,
            greatest(0, extract(day from now() - coalesce(q.sent_at, q.created_at))::int)
              as "daysSince",
            (select count(*)::int from follow_ups f
              where f.quote_id = q.id and f.status = 'sent')    as "sentSteps",
            (select min(f.scheduled_for) from follow_ups f
              where f.quote_id = q.id and f.status = 'pending') as "nextAt"
       from quotes q
       join tenants t on t.id = q.tenant_id
       left join business_profiles bp on bp.tenant_id = q.tenant_id
      where q.id = $1`,
    [quoteId],
  );
  const row = rows[0];
  if (!row) return null;

  const { rows: totals } = await db.query<{ cents: number; jobs: number }>(
    `select coalesce(sum(est_value_cents), 0)::bigint as cents,
            count(*)::int                             as jobs
       from leads
      where status = 'won' and outcome_marked_at is not null`,
  );

  return {
    ...row,
    nextAt: row.nextAt ? new Date(row.nextAt) : null,
    attributedRevenueCents: totals[0]?.cents ?? 0,
    attributedJobs: totals[0]?.jobs ?? 0,
  };
}

/** "$12,400.50" -> 1240050. Null when there is no sensible number in there. */
export function parseAmountToCents(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, '').trim();
  if (cleaned === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const cents = Math.round(Number(cleaned) * 100);
  if (!Number.isFinite(cents) || cents <= 0 || cents > MAX_VALUE_CENTS) return null;
  return cents;
}

const OUTCOMES: Record<string, { status: string; flash: string; kind: 'won' | 'lost' | 'contacted' }> = {
  won: { status: 'won', flash: 'Marked won. Nice one.', kind: 'won' },
  lost: { status: 'lost', flash: 'Marked lost.', kind: 'lost' },
  contacted: { status: 'contacted', flash: 'Marked as still working.', kind: 'contacted' },
};

function pageHeaders(reply: FastifyReply): FastifyReply {
  return reply
    .header('content-type', 'text/html; charset=utf-8')
    .header('cache-control', 'no-store, max-age=0')
    .header('referrer-policy', 'no-referrer')
    .header('x-robots-tag', 'noindex, nofollow');
}

function ipKey(req: FastifyRequest): string {
  return createHash('sha256').update(env.IP_HASH_SALT + (req.ip || 'unknown')).digest('hex').slice(0, 32);
}

export default async function leadLinkRoutes(app: FastifyInstance) {
  /** Verify the token, or answer with a page explaining why not. */
  const resolve = (
    req: FastifyRequest<{ Params: { token: string } }>,
    reply: FastifyReply,
  ): { tenantId: string; leadId: string; purpose: 'lead' | 'quote' } | null => {
    // 60 page loads an hour per IP. The token is a 256-bit HMAC so this is not
    // what stops a guess; it stops one broken client hammering the endpoint.
    const limit = hit(`leadlink:${ipKey(req)}`, 60, HOUR);
    if (!limit.allowed) {
      reply.header('retry-after', String(limit.retryAfterSeconds));
      void pageHeaders(reply)
        .code(429)
        .send(messagePage('Slow down a moment', 'Too many requests. Try again shortly.'));
      return null;
    }

    try {
      const payload = verifyToken(req.params.token, ['lead', 'quote']);
      // verifyToken already rejected every other purpose, including 'intake',
      // which has its own route and its own page.
      return {
        tenantId: payload.t,
        leadId: payload.e,
        purpose: payload.p as 'lead' | 'quote',
      };
    } catch (err) {
      if (err instanceof TokenSecretMissingError) {
        req.log.error({ err: err.message }, 'lead link opened but LEAD_LINK_SECRET is not set');
        void pageHeaders(reply)
          .code(503)
          .send(
            messagePage(
              'Not available',
              'This link cannot be checked right now. Please try again later.',
            ),
          );
        return null;
      }
      const reason = err instanceof InvalidTokenError ? err.reason : 'malformed';
      req.log.warn({ reason }, 'lead link rejected');
      const expired = reason === 'expired';
      void pageHeaders(reply)
        .code(expired ? 410 : 404)
        .send(
          expired
            ? messagePage(
                'This link has expired',
                'Links in the weekly report work for 30 days. Open the most recent report, or reply to it and we will send you a fresh one.',
              )
            : messagePage(
                'Link not found',
                'This link is not valid. Check you opened it from your weekly report.',
              ),
        );
      return null;
    }
  };

  // --- the page ------------------------------------------------------------
  app.get<{ Params: { token: string } }>('/r/:token', async (req, reply) => {
    const resolved = resolve(req, reply);
    if (!resolved) return reply;

    if (resolved.purpose === 'quote') {
      const quote = await withTenant(resolved.tenantId, (db) =>
        loadQuote(db, resolved.leadId),
      );
      if (!quote) {
        return pageHeaders(reply)
          .code(404)
          .send(messagePage('Estimate not found', 'This estimate is no longer in your account.'));
      }
      return pageHeaders(reply).send(quotePage(quote, `/r/${req.params.token}`));
    }

    const data = await withTenant(resolved.tenantId, (db) => loadLead(db, resolved.leadId));
    if (!data) {
      return pageHeaders(reply)
        .code(404)
        .send(messagePage('Lead not found', 'This lead is no longer in your account.'));
    }

    return pageHeaders(reply).send(leadPage(data, `/r/${req.params.token}`));
  });

  // --- the one tap ---------------------------------------------------------
  app.post<{ Params: { token: string }; Body: Record<string, string> }>(
    '/r/:token',
    async (req, reply) => {
      const resolved = resolve(req, reply);
      if (!resolved) return reply;

      const body = (req.body ?? {}) as Record<string, string>;
      const outcome = typeof body.outcome === 'string' ? OUTCOMES[body.outcome] : undefined;
      const action = typeof body.action === 'string' ? body.action : null;

      // --- an estimate ------------------------------------------------------
      // Marking it either way also ends the chase, which is the other half of
      // "stop when the owner marks it won or lost from the weekly report".
      if (resolved.purpose === 'quote') {
        const quote = await withTenant(resolved.tenantId, async (db) => {
          if (outcome && (outcome.status === 'won' || outcome.status === 'lost')) {
            await db.query(`update quotes set status = $2 where id = $1 and status = 'open'`, [
              resolved.leadId,
              outcome.status,
            ]);
            await stopSequence(
              db,
              resolved.leadId,
              outcome.status === 'won' ? 'marked_won' : 'marked_lost',
            );
            await recordEvent(
              resolved.tenantId,
              'quote.outcome_marked',
              resolved.leadId,
              { status: outcome.status, source: 'owner_link' },
              db,
            );
          }
          return loadQuote(db, resolved.leadId);
        });

        if (!quote) {
          return pageHeaders(reply)
            .code(404)
            .send(messagePage('Estimate not found', 'This estimate is no longer in your account.'));
        }

        logger.info(
          { tenant: resolved.tenantId, quoteId: resolved.leadId, outcome: body.outcome },
          'quote outcome marked from report link',
        );

        return pageHeaders(reply).send(
          quotePage(
            {
              ...quote,
              flash:
                outcome && (outcome.status === 'won' || outcome.status === 'lost')
                  ? {
                      kind: outcome.status,
                      message:
                        outcome.status === 'won'
                          ? 'Marked won. Follow-ups stopped.'
                          : 'Marked lost. Follow-ups stopped.',
                    }
                  : null,
            },
            `/r/${req.params.token}`,
          ),
        );
      }

      const result = await withTenant(resolved.tenantId, async (db) => {
        const before = await loadLead(db, resolved.leadId);
        if (!before) return null;

        // --- second step: the optional job value --------------------------
        if (action === 'value' || action === 'skip') {
          if (action === 'skip') {
            return { data: await loadLead(db, resolved.leadId), flash: null, error: null };
          }
          const cents = parseAmountToCents(String(body.amount ?? ''));
          if (cents === null) {
            return { data: before, flash: null, error: 'Enter the job value in dollars, like 12,400.' };
          }
          await db.query(
            `update leads
                set est_value_cents = $2, outcome_marked_at = now(), outcome_source = 'owner_link'
              where id = $1 and status = 'won'`,
            [resolved.leadId, cents],
          );
          await recordEvent(
            resolved.tenantId,
            'lead.value_recorded',
            resolved.leadId,
            { cents, source: 'owner_link' },
            db,
          );
          return {
            data: await loadLead(db, resolved.leadId),
            flash: { kind: 'value' as const, message: 'Saved. It is in your running total now.' },
            error: null,
          };
        }

        // --- first step: the outcome --------------------------------------
        if (!outcome) {
          return { data: before, flash: null, error: null };
        }

        await db.query(
          `update leads
              set status = $2, outcome_marked_at = now(), outcome_source = 'owner_link'
            where id = $1`,
          [resolved.leadId, outcome.status],
        );
        await recordEvent(
          resolved.tenantId,
          'lead.outcome_marked',
          resolved.leadId,
          { status: outcome.status, source: 'owner_link' },
          db,
        );

        return {
          data: await loadLead(db, resolved.leadId),
          flash: { kind: outcome.kind, message: outcome.flash },
          error: null,
        };
      });

      if (!result?.data) {
        return pageHeaders(reply)
          .code(404)
          .send(messagePage('Lead not found', 'This lead is no longer in your account.'));
      }

      logger.info(
        { tenant: resolved.tenantId, leadId: resolved.leadId, outcome: body.outcome ?? action },
        'lead outcome updated from report link',
      );

      const page: LeadPageData = {
        ...result.data,
        flash: result.flash,
        // Ask for the value straight after a win, and again if the entry was
        // unreadable. Never before, and never as a required step.
        askValue:
          (result.flash?.kind === 'won' && !result.data.lead.est_value_cents) ||
          Boolean(result.error),
      };

      return pageHeaders(reply).send(
        leadPage(page, `/r/${req.params.token}`, result.error ?? undefined),
      );
    },
  );
}
