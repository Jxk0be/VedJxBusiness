import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  env,
  logger,
  withAdmin,
  enqueue,
  recordEvent,
  normalizeAddress,
} from '@leadline/shared';
import { verifySignature } from './webhooks.js';

/**
 * Mail the owner BCC'd us.
 *
 * Resend's `email.received` payload is metadata only — no body, no headers, no
 * attachment content. So this route does the three things that must happen
 * synchronously and nothing else:
 *
 *   1. is the signature real
 *   2. which tenant was this delivered for
 *   3. is the sender allowed to create quotes for that tenant
 *
 * Then it enqueues. Fetching the message, reading a PDF and calling a model
 * are all slow, and slow work is a row in jobs — a webhook endpoint that does
 * them inline times out and Resend retries, which is how you end up chasing
 * one customer twice.
 */

interface InboundBody {
  type: string;
  data?: {
    email_id?: string;
    from?: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    /** The address it was actually delivered to. For a BCC, this is us. */
    received_for?: string[];
    message_id?: string;
    subject?: string;
    attachments?: { id: string; filename?: string; content_type?: string }[];
  };
}

interface TenantMatch {
  id: string;
  slug: string;
  status: string;
  owner_emails: string[];
}

/**
 * Which tenant owns one of these addresses.
 *
 * `received_for` is the field that matters. On a BCC the recipient never
 * appears in `to` — `to` is the customer — so matching on `to` would silently
 * ingest nothing at all.
 */
async function tenantForAddresses(addresses: string[]): Promise<TenantMatch | null> {
  const normalized = addresses.map(normalizeAddress).filter(Boolean);
  if (normalized.length === 0) return null;

  return withAdmin(async (db) => {
    const { rows } = await db.query<TenantMatch>(
      `select t.id, t.slug, t.status,
              coalesce(bp.owner_emails, '[]'::jsonb) as owner_emails
         from tenants t
         left join business_profiles bp on bp.tenant_id = t.id
        where lower(t.inbound_address) = any($1::text[])
        limit 1`,
      [normalized],
    );
    return rows[0] ?? null;
  });
}

async function record(
  outcome: string,
  body: InboundBody['data'],
  tenantId: string | null,
): Promise<void> {
  await withAdmin((db) =>
    db.query(
      `insert into inbound_emails (tenant_id, provider_id, from_address, to_addresses,
                                   received_for, message_id, subject, outcome)
       values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)
       on conflict (provider_id) do nothing`,
      [
        tenantId,
        body?.email_id ?? 'unknown',
        // The address only. A display name is attacker-controlled text and
        // there is no reason to keep it.
        normalizeAddress(body?.from) || null,
        JSON.stringify(body?.to ?? []),
        JSON.stringify(body?.received_for ?? []),
        body?.message_id ?? null,
        body?.subject ?? null,
        outcome,
      ],
    ),
  );
}

export default async function inboundRoutes(app: FastifyInstance) {
  app.post('/webhooks/resend/inbound', async (req: FastifyRequest, reply) => {
    // Resend issues one signing secret per webhook, and inbound is a separate
    // webhook from delivery events. Falls back when they share one.
    const secret = env.RESEND_INBOUND_WEBHOOK_SECRET ?? env.RESEND_WEBHOOK_SECRET;
    if (!secret) {
      req.log.error(
        'inbound mail received but neither RESEND_INBOUND_WEBHOOK_SECRET nor ' +
          'RESEND_WEBHOOK_SECRET is set',
      );
      return reply.code(503).send({ error: 'webhook_not_configured' });
    }

    const rawBody = (req as { rawBody?: string }).rawBody ?? '';
    if (!verifySignature(secret, req.headers, rawBody)) {
      req.log.warn('inbound webhook signature rejected');
      return reply.code(401).send({ error: 'bad_signature' });
    }

    const body = req.body as InboundBody;
    if (body.type !== 'email.received') {
      return { ok: true, ignored: body.type };
    }

    const data = body.data ?? {};
    const emailId = data.email_id;
    if (!emailId) {
      req.log.warn('email.received with no email_id');
      return { ok: true, ignored: 'no_email_id' };
    }

    // --- which tenant ------------------------------------------------------
    const candidates = [...(data.received_for ?? []), ...(data.to ?? []), ...(data.bcc ?? [])];
    const tenant = await tenantForAddresses(candidates);

    if (!tenant) {
      // Mail to an address we do not recognise. Record it and stop; answering
      // 200 keeps Resend from retrying something that will never succeed.
      await record('unknown_address', data, null);
      req.log.warn({ receivedFor: data.received_for }, 'inbound mail for an unknown address');
      return { ok: true, ignored: 'unknown_address' };
    }

    // --- is this sender allowed to create quotes for them ------------------
    //
    // Without this, anyone who learns the address can inject a fake estimate
    // into a real customer's pipeline, and the follow-ups go out over the
    // owner's name. The address is public; this check is the security boundary.
    const from = normalizeAddress(data.from);
    const allowed = (tenant.owner_emails ?? []).map((e) => normalizeAddress(e));

    if (!from || !allowed.includes(from)) {
      await record('sender_not_allowed', data, tenant.id);
      await recordEvent(tenant.id, 'inbound.rejected', null, {
        reason: 'sender_not_allowed',
        from,
        providerId: emailId,
      });
      req.log.warn({ tenant: tenant.id, from }, 'inbound mail from a sender not on the allowlist');
      return { ok: true, ignored: 'sender_not_allowed' };
    }

    if (tenant.status !== 'active' && tenant.status !== 'onboarding') {
      await record('failed', data, tenant.id);
      req.log.warn({ tenant: tenant.id, status: tenant.status }, 'inbound mail for a paused tenant');
      return { ok: true, ignored: 'tenant_not_active' };
    }

    // --- accept ------------------------------------------------------------
    await record('accepted', data, tenant.id);
    await enqueue(
      tenant.id,
      'ingest_quote',
      { emailId, messageId: data.message_id ?? null, subject: data.subject ?? null },
      { dedupeKey: `ingest_quote:${emailId}` },
    );

    logger.info(
      { tenant: tenant.id, slug: tenant.slug, providerId: emailId },
      'inbound estimate accepted, queued for extraction',
    );

    return { ok: true };
  });
}
