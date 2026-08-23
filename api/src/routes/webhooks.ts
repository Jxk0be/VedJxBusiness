import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env, logger, withAdmin, recordEvent, enforceBounceThreshold } from '@leadline/shared';

/** Resend event types we act on. The rest are recorded and ignored. */
const STATUS_BY_EVENT: Record<string, string> = {
  'email.sent': 'sent',
  'email.delivered': 'delivered',
  'email.delivery_delayed': 'delivery_delayed',
  'email.bounced': 'bounced',
  'email.complained': 'complained',
};

interface ResendWebhookBody {
  type: string;
  created_at?: string;
  data?: {
    email_id?: string;
    to?: string[];
    subject?: string;
    bounce?: { type?: string; subType?: string; message?: string };
  };
}

/**
 * Verifies a Svix-style signature, which is what Resend sends.
 * Signed payload is `${id}.${timestamp}.${body}`, HMAC-SHA256 with the secret
 * after the `whsec_` prefix, base64. The header may carry several versioned
 * signatures; any match is good.
 */
export function verifySignature(
  secret: string,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
): boolean {
  const id = headers['svix-id'] ?? headers['webhook-id'];
  const timestamp = headers['svix-timestamp'] ?? headers['webhook-timestamp'];
  const signature = headers['svix-signature'] ?? headers['webhook-signature'];
  if (typeof id !== 'string' || typeof timestamp !== 'string' || typeof signature !== 'string') {
    return false;
  }

  // Reject anything older than five minutes so a captured request cannot be replayed.
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > 300) return false;

  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
  const expectedBuf = Buffer.from(expected);

  return signature
    .split(' ')
    .map((part) => part.split(',')[1] ?? '')
    .filter(Boolean)
    .some((candidate) => {
      const buf = Buffer.from(candidate);
      return buf.length === expectedBuf.length && timingSafeEqual(buf, expectedBuf);
    });
}

export default async function webhookRoutes(app: FastifyInstance) {
  app.post('/webhooks/resend', async (req: FastifyRequest, reply) => {
    if (!env.RESEND_WEBHOOK_SECRET) {
      req.log.error('resend webhook received but RESEND_WEBHOOK_SECRET is not set');
      return reply.code(503).send({ error: 'webhook_not_configured' });
    }

    const rawBody = (req as { rawBody?: string }).rawBody ?? '';
    if (!verifySignature(env.RESEND_WEBHOOK_SECRET, req.headers, rawBody)) {
      req.log.warn('resend webhook signature rejected');
      return reply.code(401).send({ error: 'bad_signature' });
    }

    const body = req.body as ResendWebhookBody;
    const providerId = body.data?.email_id;
    const status = STATUS_BY_EVENT[body.type];

    if (!providerId || !status) {
      // Opens and clicks land here. Nothing to do, but do not make Resend retry.
      return { ok: true, ignored: body.type };
    }

    const tenantId = await withAdmin(async (db) => {
      const { rows } = await db.query<{ tenant_id: string; id: string }>(
        `update messages
            set delivery_status = $2,
                delivered_at = case when $2 = 'delivered' then now() else delivered_at end,
                failed_reason = $3
          where provider_message_id = $1
          returning tenant_id, id`,
        [providerId, status, body.data?.bounce?.message ?? null],
      );
      return rows[0]?.tenant_id ?? null;
    });

    if (!tenantId) {
      // A message we never recorded — almost always a test send from the
      // Resend dashboard. Acknowledge so it is not retried forever.
      req.log.info({ providerId, type: body.type }, 'webhook for unknown message');
      return { ok: true, unknown: true };
    }

    await recordEvent(tenantId, `email.${status}`, null, {
      providerMessageId: providerId,
      to: body.data?.to,
      subject: body.data?.subject,
      bounce: body.data?.bounce ?? null,
    });

    if (status === 'bounced' || status === 'complained') {
      const paused = await enforceBounceThreshold(tenantId);
      if (paused) logger.error({ tenant: tenantId }, 'tenant paused by webhook');
    }

    return { ok: true };
  });
}
