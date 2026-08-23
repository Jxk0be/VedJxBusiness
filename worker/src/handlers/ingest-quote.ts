import {
  env,
  sendEmail,
  idempotencyKeyFor,
  recordEvent,
  enqueue,
  fetchReceivedEmail,
  readEmailBody,
  extractQuote,
  scheduleFollowUps,
  normalizeAddress,
  customerRecipients,
  firstValidDate,
  type ReceivedEmail,
  type QuoteExtraction,
  type ExtractQuoteInput,
  type BusinessProfile,
  type Db,
} from '@leadline/shared';
import type { JobHandler } from '../registry.js';

/**
 * Turn a BCC'd estimate into a quote and a follow-up sequence.
 *
 * The two failure modes worth designing around are not crashes:
 *
 *   Guessing. If the model is not confident it read the right customer and the
 *   right total, we ask the owner instead of inventing them. A clarifying
 *   email costs one email. A follow-up addressed to the wrong person about the
 *   wrong number costs the client.
 *
 *   Chasing twice. The whole handler is keyed on the provider's email id, so a
 *   redelivered webhook or a replayed job finds the quote already there and
 *   stops rather than starting a second sequence at the same customer.
 */

interface Payload {
  emailId: string;
  messageId?: string | null;
  subject?: string | null;
}

interface Context {
  businessName: string;
  profile: BusinessProfile | null;
}

async function loadTenant(db: Db, tenantId: string): Promise<Context | null> {
  const { rows } = await db.query<Context>(
    `select t.name as "businessName", to_jsonb(bp.*) as profile
       from tenants t
       left join business_profiles bp on bp.tenant_id = t.id
      where t.id = $1`,
    [tenantId],
  );
  return rows[0] ?? null;
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ESCAPES[c]!);

const money = (cents: number | null) =>
  cents === null ? '(no total found)' : `$${(cents / 100).toLocaleString('en-US')}`;

/**
 * What the owner gets when the model was not sure.
 *
 * Deliberately shows what it *did* read, so confirming is a glance rather than
 * an investigation. No links to click yet — a wrong quote confirmed by one tap
 * is worse than a wrong quote nobody acted on.
 */
function reviewBody(
  businessName: string,
  subject: string | null,
  extraction: QuoteExtraction,
  reason: string,
) {
  const lines = [
    `We saw an estimate go out from ${businessName} but could not read it confidently, so no follow-ups have been scheduled.`,
    '',
    `Subject:   ${subject ?? '(none)'}`,
    `Customer:  ${extraction.customer_name ?? '(not found)'}`,
    `Email:     ${extraction.customer_email ?? '(not found)'}`,
    `Service:   ${extraction.service ?? '(not found)'}`,
    `Total:     ${money(extraction.amount_cents)}`,
    `Certainty: ${Math.round(extraction.confidence * 100)}%`,
    '',
    reason ? `What was unclear: ${reason}` : '',
    '',
    'If that looks right, reply to this email and we will start the follow-ups.',
    'If it does not, ignore this — nothing has been sent to your customer.',
  ].filter((l) => l !== undefined);

  const html =
    '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.6">' +
    `<p>We saw an estimate go out from <strong>${esc(businessName)}</strong> but could not read it ` +
    'confidently, so <strong>no follow-ups have been scheduled</strong>.</p>' +
    `<p><strong>Subject:</strong> ${esc(subject ?? '(none)')}<br>` +
    `<strong>Customer:</strong> ${esc(extraction.customer_name ?? '(not found)')}<br>` +
    `<strong>Email:</strong> ${esc(extraction.customer_email ?? '(not found)')}<br>` +
    `<strong>Service:</strong> ${esc(extraction.service ?? '(not found)')}<br>` +
    `<strong>Total:</strong> ${esc(money(extraction.amount_cents))}<br>` +
    `<strong>Certainty:</strong> ${Math.round(extraction.confidence * 100)}%</p>` +
    (reason ? `<p style="color:#8a5b00">What was unclear: ${esc(reason)}</p>` : '') +
    '<p>If that looks right, reply to this email and we will start the follow-ups.<br>' +
    'If it does not, ignore this — nothing has been sent to your customer.</p></div>';

  return { text: lines.join('\n'), html };
}

export interface IngestQuoteDeps {
  fetchEmail: (emailId: string) => Promise<ReceivedEmail>;
  readBody: typeof readEmailBody;
  extract: (input: ExtractQuoteInput) => Promise<QuoteExtraction>;
  send: typeof sendEmail;
}

export function createIngestQuote(deps: Partial<IngestQuoteDeps> = {}): JobHandler<Payload> {
  const fetchEmail = deps.fetchEmail ?? fetchReceivedEmail;
  const readBody = deps.readBody ?? readEmailBody;
  const extract = deps.extract ?? extractQuote;
  const send = deps.send ?? sendEmail;

  return async ({ db, job, log }) => {
    const tenantId = job.tenant_id;
    const { emailId } = job.payload;

    // Replay guard, before any paid work happens.
    const { rows: existing } = await db.query<{ id: string }>(
      `select id from quotes where source_email_id = $1`,
      [emailId],
    );
    if (existing[0]) {
      log.info({ emailId, quoteId: existing[0].id }, 'estimate already ingested, skipping');
      return;
    }

    const tenant = await loadTenant(db, tenantId);
    if (!tenant) {
      log.warn({ tenantId }, 'tenant vanished before its estimate could be read');
      return;
    }
    if (!tenant.profile) {
      throw new Error(`Tenant ${tenantId} has no business_profile; cannot read estimates`);
    }
    const ownerEmails = tenant.profile.owner_emails ?? [];

    // --- fetch the parts the webhook did not carry -------------------------
    const email = await fetchEmail(emailId);
    const body = await readBody(email);

    if (!body.text.trim()) {
      log.warn({ emailId }, 'nothing readable in the message or its attachments');
      await db.query(`update inbound_emails set outcome = 'failed' where provider_id = $1`, [
        emailId,
      ]);
      return;
    }

    // --- read it -----------------------------------------------------------
    // Who the estimate actually went to. On a BCC the envelope recipient is
    // us, so this has to read the To: header - see customerRecipients().
    const recipients = customerRecipients(email);

    const extraction = await extract({
      businessName: tenant.businessName,
      profile: tenant.profile,
      subject: email.subject,
      from: email.from,
      to: recipients,
      body: body.text,
    });

    const confident = extraction.confidence >= env.QUOTE_CONFIDENCE_FLOOR;
    // An estimate with nobody to send it to cannot be chased, however sure the
    // model is about the number.
    const customerEmail = normalizeAddress(extraction.customer_email) || recipients[0] || null;
    const usable = confident && Boolean(customerEmail);

    const { rows: created } = await db.query<{ id: string }>(
      `insert into quotes (tenant_id, customer_name, customer_email, amount_cents, service,
                           sent_at, status, source_email_id, source_message_id,
                           thread_references, subject, confidence, needs_review, extracted)
       values ($1, $2, $3, $4, $5, $6, 'open', $7, $8, $9, $10, $11, $12, $13::jsonb)
       on conflict (tenant_id, source_email_id) where source_email_id is not null
       do nothing
       returning id`,
      [
        tenantId,
        extraction.customer_name,
        customerEmail,
        extraction.amount_cents,
        extraction.service,
        // Header dates arrive quoted and are not always parseable; created_at
        // is Resend's own timestamp and is the reliable fallback.
        firstValidDate(email.headers?.date, email.created_at) ?? new Date(),
        emailId,
        email.message_id ?? job.payload.messageId ?? null,
        email.headers?.references ?? null,
        email.subject ?? job.payload.subject ?? null,
        extraction.confidence,
        !usable,
        JSON.stringify({ ...extraction, attachments: body.attachmentNames }),
      ],
    );

    const quoteId = created[0]?.id;
    if (!quoteId) {
      log.info({ emailId }, 'another worker ingested this estimate first');
      return;
    }

    await db.query(`update inbound_emails set quote_id = $2 where provider_id = $1`, [
      emailId,
      quoteId,
    ]);

    // --- unsure: ask, do not guess -----------------------------------------
    if (!usable) {
      const reason = !confident
        ? extraction.reasoning || 'the totals or the customer were ambiguous'
        : 'no customer email address was found to follow up with';

      log.warn(
        { quoteId, confidence: extraction.confidence, hasEmail: Boolean(customerEmail) },
        'estimate needs the owner to confirm; no follow-ups scheduled',
      );

      if (ownerEmails.length > 0) {
        const bodyParts = reviewBody(tenant.businessName, email.subject, extraction, reason);
        await send({
          tenantId,
          to: ownerEmails,
          subject: `Can you check this estimate? — ${extraction.customer_name ?? email.subject ?? 'no customer found'}`,
          html: bodyParts.html,
          text: bodyParts.text,
          idempotencyKey: idempotencyKeyFor(['quote_review', quoteId]),
          tags: { kind: 'quote_review' },
          db,
        });
      }

      await recordEvent(tenantId, 'quote.needs_review', quoteId, {
        confidence: extraction.confidence,
        reason,
      });
      return;
    }

    // --- schedule the chase ------------------------------------------------
    //
    // With follow-ups switched off the estimate is still recorded — it is
    // theirs, it belongs in the report and on the quotes list — but nothing is
    // queued to chase it.
    if (tenant.profile.follow_ups_enabled === false) {
      log.info({ quoteId }, 'follow-ups disabled for tenant; quote recorded, nothing scheduled');
      await recordEvent(tenantId, 'quote.created', quoteId, {
        amount_cents: extraction.amount_cents,
        service: extraction.service,
        confidence: extraction.confidence,
        scheduled: 0,
        reason: 'follow_ups_disabled',
      });
      return;
    }

    const sentAt = new Date();
    const steps = await scheduleFollowUps(sentAt, tenant.profile.timezone, { db });

    for (const step of steps) {
      const { rows: fu } = await db.query<{ id: string }>(
        `insert into follow_ups (tenant_id, quote_id, scheduled_for, sequence_step, status)
         values ($1, $2, $3, $4, 'pending')
         on conflict (quote_id, sequence_step) do nothing
         returning id`,
        [tenantId, quoteId, step.runAt, step.step],
      );
      const followUpId = fu[0]?.id;
      if (!followUpId) continue;

      // The job carries the delay. Nothing polls for due follow-ups: run_after
      // already means "not before this", so a step scheduled for a fortnight
      // away simply sits in jobs until then, and stop conditions are rechecked
      // when it wakes rather than trusted from today.
      await enqueue(
        tenantId,
        'send_follow_up',
        { followUpId, quoteId, step: step.step },
        { runAfter: step.runAt, dedupeKey: `follow_up:${followUpId}`, db },
      );
    }

    await recordEvent(tenantId, 'quote.created', quoteId, {
      amount_cents: extraction.amount_cents,
      service: extraction.service,
      confidence: extraction.confidence,
      steps: steps.length,
      attachments: body.attachmentNames.length,
    });

    log.info(
      {
        quoteId,
        customer: extraction.customer_name,
        amount: extraction.amount_cents,
        confidence: extraction.confidence,
        steps: steps.map((s) => s.runAt.toISOString()),
      },
      'estimate ingested, follow-ups scheduled',
    );
  };
}

export const ingestQuote = createIngestQuote();
