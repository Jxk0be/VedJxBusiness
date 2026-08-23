import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { env, logger, leadIntakeSchema, withTenant, enqueue, recordEvent } from '@leadline/shared';
import { tenantBySiteKey } from '../plugins/tenant.js';
import { hit, sweep } from '../lib/rate-limit.js';
import { verifyTurnstile } from '../lib/turnstile.js';

const MINUTE = 60_000;
const HOUR = 3_600_000;

function hashIp(ip: string): string {
  return createHash('sha256').update(env.IP_HASH_SALT + ip).digest('hex').slice(0, 32);
}

function clientIp(req: FastifyRequest): string {
  return req.ip || 'unknown';
}

export default async function leadRoutes(app: FastifyInstance) {
  app.post('/v1/leads', async (req, reply) => {
    const ip = clientIp(req);

    // --- rate limit by IP first: cheapest check, no parsing needed ---------
    const perIp = hit(`ip:${hashIp(ip)}`, env.RATE_LIMIT_PER_IP_PER_MIN, MINUTE);
    if (!perIp.allowed) {
      reply.header('retry-after', String(perIp.retryAfterSeconds));
      return reply.code(429).send({ ok: false, error: 'rate_limited' });
    }

    // --- shape ------------------------------------------------------------
    const parsed = leadIntakeSchema.safeParse(req.body);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return reply.code(400).send({
        ok: false,
        error: 'invalid_submission',
        message: first?.message ?? 'Check the form and try again',
        field: first?.path?.[0] ?? null,
      });
    }
    const input = parsed.data;

    // --- honeypot ---------------------------------------------------------
    // Answer 200 so the bot believes it succeeded and does not retry with a
    // different shape. Nothing is written.
    if (input.website && input.website.trim() !== '') {
      logger.info({ ip: hashIp(ip) }, 'honeypot triggered');
      return { ok: true };
    }

    // --- tenant -----------------------------------------------------------
    const tenant = await tenantBySiteKey(input.siteKey);
    if (!tenant) {
      req.log.warn({ siteKey: input.siteKey.slice(0, 8) }, 'lead posted with unknown site key');
      return reply.code(401).send({ ok: false, error: 'unknown_site_key' });
    }

    // --- rate limit by site key -------------------------------------------
    const perSite = hit(`site:${tenant.id}`, env.RATE_LIMIT_PER_SITE_PER_HOUR, HOUR);
    if (!perSite.allowed) {
      logger.warn({ tenant: tenant.id }, 'site key hourly rate limit hit');
      reply.header('retry-after', String(perSite.retryAfterSeconds));
      return reply.code(429).send({ ok: false, error: 'rate_limited' });
    }

    // --- turnstile --------------------------------------------------------
    const verdict = await verifyTurnstile(input.turnstileToken, ip);
    if (verdict === 'fail') {
      return reply.code(400).send({ ok: false, error: 'challenge_failed' });
    }

    // --- write ------------------------------------------------------------
    const leadId = await withTenant(tenant.id, async (db) => {
      const { rows } = await db.query<{ id: string }>(
        `insert into leads (tenant_id, source, name, email, phone, message,
                            page_url, consent_text, user_agent, ip_hash, received_at)
         values ($1, 'web_form', $2, $3, $4, $5, $6, $7, $8, $9, now())
         returning id`,
        [
          tenant.id,
          input.name ?? null,
          input.email ?? null,
          input.phone ?? null,
          input.message ?? null,
          input.pageUrl ?? null,
          input.consentText ?? null,
          String(req.headers['user-agent'] ?? '').slice(0, 500),
          hashIp(ip),
        ],
      );
      const id = rows[0]!.id;

      // Enqueued in the same transaction as the lead: either both land or
      // neither does, so no lead can exist with nothing scheduled to answer it.
      await enqueue(tenant.id, 'answer_lead', { leadId: id }, { dedupeKey: `answer:${id}`, db });
      await recordEvent(tenant.id, 'lead.received', id, { source: 'web_form', turnstile: verdict }, db);
      return id;
    });

    logger.info({ tenant: tenant.id, leadId, turnstile: verdict }, 'lead captured');
    sweep();

    // Answer immediately. Everything slow is now a row in jobs.
    return { ok: true };
  });
}
