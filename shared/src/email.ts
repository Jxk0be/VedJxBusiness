import { Resend } from 'resend';
import { createHash } from 'node:crypto';
import { env } from './env.js';
import { logger } from './logger.js';
import { withAdmin, type Db } from './db.js';

let client: Resend | null = null;
let adminClient: Resend | null = null;

/** Sending client. A sending-only Resend key is enough — and safer — here. */
export function resend(): Resend {
  if (!env.RESEND_API_KEY) {
    throw new EmailNotConfiguredError(
      'RESEND_API_KEY is not set. Create a key at https://resend.com/api-keys and add it to .env.',
    );
  }
  client ??= new Resend(env.RESEND_API_KEY);
  return client;
}

/**
 * Client for managing domains, used only by the onboard/verify CLIs.
 *
 * Resend keys are either "Sending access" or "Full access" and the permission
 * cannot be changed after creation. Keep the servers on a sending-only key so
 * a leaked one cannot touch your domains, and hand the full-access key to the
 * CLI you run by hand.
 */
export function resendAdmin(): Resend {
  const key = env.RESEND_ADMIN_API_KEY ?? env.RESEND_API_KEY;
  if (!key) {
    throw new EmailNotConfiguredError(
      'No Resend key set. Add RESEND_ADMIN_API_KEY to .env.',
    );
  }
  adminClient ??= new Resend(key);
  return adminClient;
}

export class EmailNotConfiguredError extends Error {
  override readonly name = 'EmailNotConfiguredError';
}

/** Thrown when a tenant's sending domain has not passed SPF + DKIM + DMARC. */
export class DomainNotVerifiedError extends Error {
  override readonly name = 'DomainNotVerifiedError';
}

export interface SendEmailInput {
  tenantId: string;
  to: string | string[];
  subject: string;
  html: string;
  text: string;
  cc?: string[];
  /** Overrides the computed Reply-To. Rarely what you want. */
  replyTo?: string;
  leadId?: string;
  /** leads.reply_token — turns replies into a tracked, per-lead address. */
  replyToken?: string;
  inReplyTo?: string;
  references?: string[];
  tags?: Record<string, string>;
  /**
   * Required. Two jobs with the same key send once, ever. The row is claimed
   * before the provider call, so a replay after a crash cannot double-send.
   */
  idempotencyKey: string;
  /** Reuse an open tenant transaction. */
  db?: Db;
}

export interface SendEmailResult {
  messageId: string | null;
  providerMessageId: string | null;
  skipped: boolean;
}

export class TenantPausedError extends Error {
  override readonly name = 'TenantPausedError';
}

/**
 * The recipient will never accept mail — retrying cannot help.
 *
 * Distinct from every other send failure on purpose. A Resend outage or a
 * rate limit must retry, because a dropped lead costs the client a job; an
 * address that is structurally undeliverable must not, because five attempts
 * mean five model calls and the owner still never hears about the lead.
 */
export class UnsendableRecipientError extends Error {
  override readonly name = 'UnsendableRecipientError';
}

export interface SendContext {
  businessName: string;
  domain: string;
  ownerEmails: string[];
}

/** Loads the from-domain and owner details, refusing unverified domains. */
async function loadSendContext(db: Db, tenantId: string): Promise<SendContext> {
  const { rows } = await db.query<{
    business_name: string;
    status: string;
    domain: string | null;
    owner_emails: string[] | null;
  }>(
    `select t.name as business_name,
            t.status,
            d.domain,
            coalesce(bp.owner_emails, '[]'::jsonb) as owner_emails
       from tenants t
       left join domains d
              on d.tenant_id = t.id and d.status = 'verified'
       left join business_profiles bp on bp.tenant_id = t.id
      where t.id = $1
      order by d.verified_at desc nulls last
      limit 1`,
    [tenantId],
  );

  const row = rows[0];
  if (!row) throw new DomainNotVerifiedError(`Tenant ${tenantId} not found`);

  // A paused tenant sends nothing. This is the other half of the bounce
  // threshold: pausing is only a safety valve if it actually stops mail.
  if (row.status !== 'active' && row.status !== 'onboarding') {
    throw new TenantPausedError(
      `Tenant ${tenantId} is ${row.status}; refusing to send. Set status back to 'active' to resume.`,
    );
  }
  if (!row.domain) {
    throw new DomainNotVerifiedError(
      `Tenant ${tenantId} has no verified sending domain. ` +
        `Run: pnpm onboard:domain <slug> <domain>, add the DNS records, then pnpm verify:domain <slug>`,
    );
  }

  return {
    businessName: row.business_name,
    domain: row.domain,
    ownerEmails: Array.isArray(row.owner_emails) ? row.owner_emails : [],
  };
}

/**
 * Where a customer's reply goes.
 *
 * The tracked address only works once inbound mail is wired up: an MX record
 * on INBOUND_DOMAIN pointing at Resend. Until then, pointing replies there
 * would bounce a real customer's message — so the fallback is the owner's own
 * inbox, which is worse for tracking and completely fine for the customer.
 *
 * Gated on an explicit flag rather than on "is some webhook secret set",
 * because a secret proves a webhook exists, not that a mailbox does. Those are
 * different facts, and guessing wrong costs a customer's reply.
 */
export function replyAddress(
  ctx: SendContext,
  replyToken?: string,
  opts: { inboundEnabled?: boolean } = {},
): string {
  const inboundEnabled = opts.inboundEnabled ?? env.INBOUND_REPLIES_ENABLED;
  if (replyToken && inboundEnabled) {
    return `reply+${replyToken}@${env.INBOUND_DOMAIN}`;
  }
  return ctx.ownerEmails[0] ?? `noreply@${ctx.domain}`;
}

export function fromAddress(ctx: SendContext): string {
  // Quote the display name so a business name with a comma cannot break the header.
  const safeName = ctx.businessName.replace(/["\\]/g, '');
  return `"${safeName}" <noreply@${ctx.domain}>`;
}

/** Stable key for a logical send, so callers do not have to invent one. */
export function idempotencyKeyFor(parts: (string | number)[]): string {
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 40);
}

/**
 * Send one email as the tenant, from the tenant's own verified domain.
 *
 * Order of operations matters: the messages row is claimed (unique on
 * idempotency_key) *before* the provider call. A crash between claim and send
 * leaves a row with no provider id, which the retry can re-claim; a crash
 * after the send cannot produce a second one.
 */
export async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const run = async (db: Db): Promise<SendEmailResult> => {
    const ctx = await loadSendContext(db, input.tenantId);
    const to = Array.isArray(input.to) ? input.to : [input.to];
    const replyTo = input.replyTo ?? replyAddress(ctx, input.replyToken);

    // --- claim -------------------------------------------------------------
    const claim = await db.query<{ id: string }>(
      `insert into messages (tenant_id, lead_id, direction, channel, subject,
                             body, body_html, in_reply_to, idempotency_key,
                             recipients, delivery_status)
       values ($1, $2, 'outbound', 'email', $3, $4, $5, $6, $7, $8::jsonb, 'queued')
       on conflict (tenant_id, idempotency_key) where idempotency_key is not null
       do nothing
       returning id`,
      [
        input.tenantId,
        input.leadId ?? null,
        input.subject,
        input.text,
        input.html,
        input.inReplyTo ?? null,
        input.idempotencyKey,
        // Stored so the ops dashboard can re-send a message to the people who
        // actually got it, rather than re-deriving them from the lead.
        JSON.stringify({ to, ...(input.cc?.length ? { cc: input.cc } : {}) }),
      ],
    );

    const messageId = claim.rows[0]?.id;
    if (!messageId) {
      logger.info(
        { tenant: input.tenantId, idempotencyKey: input.idempotencyKey },
        'email already sent for this idempotency key, skipping',
      );
      return { messageId: null, providerMessageId: null, skipped: true };
    }

    // --- send --------------------------------------------------------------
    try {
      const { data, error } = await resend().emails.send({
        from: fromAddress(ctx),
        to,
        cc: input.cc,
        subject: input.subject,
        html: input.html,
        text: input.text,
        replyTo,
        headers: {
          ...(input.inReplyTo ? { 'In-Reply-To': input.inReplyTo } : {}),
          ...(input.references?.length ? { References: input.references.join(' ') } : {}),
        },
        tags: input.tags
          ? Object.entries(input.tags).map(([name, value]) => ({ name, value }))
          : undefined,
      });

      if (error) {
        // A validation error naming a recipient field is about the address,
        // not about us — no number of retries will change the answer. Any
        // other validation error (a bad `from`, a missing subject) is our bug
        // and stays a plain Error so it fails loudly instead of being filed
        // under "that customer has a funny email".
        const aboutRecipient =
          error.name === 'validation_error' && /\b(to|cc|bcc)\b/i.test(error.message);
        if (aboutRecipient) {
          throw new UnsendableRecipientError(`${error.name}: ${error.message}`);
        }
        throw new Error(`${error.name}: ${error.message}`);
      }

      await db.query(
        `update messages
            set provider_message_id = $2, sent_at = now(), delivery_status = 'sent'
          where id = $1`,
        [messageId, data?.id ?? null],
      );

      logger.info(
        {
          tenant: input.tenantId,
          messageId,
          providerMessageId: data?.id,
          to: to.length,
          domain: ctx.domain,
        },
        'email sent',
      );

      return { messageId, providerMessageId: data?.id ?? null, skipped: false };
    } catch (err) {
      // Release the idempotency claim so a retry can send, but keep the row as
      // a record of the attempt.
      const reason = err instanceof Error ? err.message : String(err);
      await db.query(
        `update messages
            set delivery_status = 'failed', failed_reason = $2, idempotency_key = null
          where id = $1`,
        [messageId, reason.slice(0, 1000)],
      );
      throw err;
    }
  };

  return input.db ? run(input.db) : withAdmin(run);
}
