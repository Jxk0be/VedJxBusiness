import {
  sendEmail,
  UnsendableRecipientError,
  idempotencyKeyFor,
  recordEvent,
  checkReply,
  violationSummary,
  draftLeadReply,
  isAfterHours,
  nextOpening,
  intakeLinkUrl,
  type AfterHoursContext,
  type DraftInput,
  type LeadDraft,
  type BusinessProfile,
  type Lead,
  type Db,
} from '@leadline/shared';
import type { JobHandler } from '../registry.js';

interface Payload {
  leadId: string;
}

interface Context {
  lead: Lead;
  profile: BusinessProfile;
  businessName: string;
}

async function load(db: Db, leadId: string): Promise<Context | null> {
  const { rows } = await db.query<Context>(
    `select to_jsonb(l.*)  as lead,
            to_jsonb(bp.*) as profile,
            t.name         as "businessName"
       from leads l
       join tenants t on t.id = l.tenant_id
       left join business_profiles bp on bp.tenant_id = l.tenant_id
      where l.id = $1`,
    [leadId],
  );

  const row = rows[0];
  if (!row) return null;

  // to_jsonb() serialises timestamps as ISO strings, not Dates. Everything
  // downstream — the after-hours check especially — does date arithmetic on
  // these, and Intl throws RangeError on a string. Normalise once, here.
  return {
    ...row,
    lead: {
      ...row.lead,
      received_at: new Date(row.lead.received_at),
      first_response_at: row.lead.first_response_at
        ? new Date(row.lead.first_response_at)
        : null,
      urgent_alert_sent_at: row.lead.urgent_alert_sent_at
        ? new Date(row.lead.urgent_alert_sent_at)
        : null,
    },
  };
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (c) => ESCAPES[c]!);
}

/**
 * What the owner gets when the AI reply does not go out — kill switch off,
 * model failed, guardrail tripped, or the lead left no email address.
 * The owner always hears about the lead. That is the promise being sold.
 */
function notificationBody(lead: Lead, businessName: string, reason: string) {
  const text = [
    `New lead for ${businessName}`,
    '',
    `Name:    ${lead.name ?? '(not given)'}`,
    `Email:   ${lead.email ?? '(not given)'}`,
    `Phone:   ${lead.phone ?? '(not given)'}`,
    `Page:    ${lead.page_url ?? '(not given)'}`,
    '',
    'Message:',
    lead.message ?? '(no message)',
    '',
    `No automatic reply was sent: ${reason}`,
    'Please follow up with this one yourself.',
  ].join('\n');

  const html =
    '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.6">' +
    `<p><strong>New lead for ${escapeHtml(businessName)}</strong></p>` +
    `<p><strong>Name:</strong> ${escapeHtml(lead.name ?? '(not given)')}<br>` +
    `<strong>Email:</strong> ${escapeHtml(lead.email ?? '(not given)')}<br>` +
    `<strong>Phone:</strong> ${escapeHtml(lead.phone ?? '(not given)')}<br>` +
    `<strong>Page:</strong> ${escapeHtml(lead.page_url ?? '(not given)')}</p>` +
    `<p><strong>Message:</strong><br>${escapeHtml(lead.message ?? '(no message)')}</p>` +
    `<p style="color:#8a5b00">No automatic reply was sent: ${escapeHtml(reason)}<br>` +
    'Please follow up with this one yourself.</p></div>';

  return { text, html };
}

/**
 * The [URGENT] alert.
 *
 * Separate from the ordinary notification and sent regardless of hour: an
 * emergency at 2am is the single most valuable thing this product catches, and
 * burying it in a thread the owner reads at 8am defeats the point. Everything
 * known so far goes in, because he may act on this from a phone without
 * opening anything else.
 */
function urgentBody(lead: Lead, businessName: string, serviceType: string, matched: string[]) {
  const lines = [
    `EMERGENCY LEAD - ${businessName}`,
    '',
    `Name:    ${lead.name ?? '(not given)'}`,
    `Phone:   ${lead.phone ?? '(not given)'}`,
    `Email:   ${lead.email ?? '(not given)'}`,
    `Service: ${serviceType}`,
    `Arrived: ${lead.received_at.toISOString()}`,
    lead.service_address ? `Address: ${lead.service_address}` : '',
    '',
    'What they said:',
    lead.message ?? '(no message)',
    '',
    matched.length > 0
      ? ['Why this is flagged urgent:', ...matched.map((m) => `  - ${m}`)].join('\n')
      : '',
    '',
    'They have been sent an acknowledgement. Nobody has spoken to them.',
  ].filter((l) => l !== '');

  const html =
    '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.6">' +
    `<p style="font-size:18px;font-weight:700;color:#A32020;margin:0 0 12px">Emergency lead &mdash; ${escapeHtml(businessName)}</p>` +
    `<p><strong>Name:</strong> ${escapeHtml(lead.name ?? '(not given)')}<br>` +
    (lead.phone
      ? `<strong>Phone:</strong> <a href="tel:${escapeHtml(lead.phone.replace(/[^\d+]/g, ''))}">${escapeHtml(lead.phone)}</a><br>`
      : '<strong>Phone:</strong> (not given)<br>') +
    `<strong>Email:</strong> ${escapeHtml(lead.email ?? '(not given)')}<br>` +
    `<strong>Service:</strong> ${escapeHtml(serviceType)}</p>` +
    (lead.service_address ? `<p><strong>Address:</strong> ${escapeHtml(lead.service_address)}</p>` : '') +
    `<p><strong>What they said:</strong><br>${escapeHtml(lead.message ?? '(no message)')}</p>` +
    (matched.length > 0
      ? `<p style="color:#8a5b00"><strong>Why this is flagged urgent:</strong><br>${matched
          .map((m) => escapeHtml(m))
          .join('<br>')}</p>`
      : '') +
    '<p>They have been sent an acknowledgement. Nobody has spoken to them.</p></div>';

  return { text: lines.join('\n'), html };
}

export interface AnswerLeadDeps {
  draft: (input: DraftInput) => Promise<LeadDraft>;
  /** Injectable so tests exercise the whole handler without sending mail. */
  send: typeof sendEmail;
  /** Injected so tests do not need a link-signing secret. */
  intakeLink: (tenantId: string, leadId: string) => string;
}

export function createAnswerLead(
  deps: Partial<AnswerLeadDeps> = {},
): JobHandler<Payload> {
  const draftReply = deps.draft ?? draftLeadReply;
  const send = deps.send ?? sendEmail;
  const intakeLink = deps.intakeLink ?? ((t, l) => intakeLinkUrl(t, l));

  return async ({ db, job, log }) => {
    const { leadId } = job.payload;
    const ctx = await load(db, leadId);

    if (!ctx) {
      log.warn({ leadId }, 'lead vanished before it could be answered');
      return;
    }
    if (!ctx.profile) {
      throw new Error(`Tenant ${job.tenant_id} has no business_profile; cannot answer leads`);
    }

    // Replayed job: this lead already got its answer.
    if (ctx.lead.first_response_at) {
      log.info({ leadId }, 'lead already answered, skipping');
      return;
    }

    const ownerEmails = ctx.profile.owner_emails ?? [];

    /** Owner-only notification — every path that is not an AI reply ends here. */
    const notifyOwner = async (reason: string, status: string, notes?: string) => {
      if (ownerEmails.length === 0) {
        log.error({ leadId }, 'no owner_emails on profile; nobody can be told about this lead');
      } else {
        const body = notificationBody(ctx.lead, ctx.businessName, reason);
        await send({
          tenantId: job.tenant_id,
          to: ownerEmails,
          subject: `[New lead] ${ctx.lead.name ?? 'Website enquiry'}`,
          html: body.html,
          text: body.text,
          leadId,
          idempotencyKey: idempotencyKeyFor(['notify_owner', leadId]),
          tags: { kind: 'owner_notification' },
          db,
        });
      }
      await db.query(
        `update leads set ai_status = $2, ai_notes = $3, first_response_at = now() where id = $1`,
        [leadId, status, notes ?? reason],
      );
      await recordEvent(job.tenant_id, 'lead.notified', leadId, { reason, status }, db);
    };

    // --- kill switch ------------------------------------------------------
    //   update business_profiles set ai_replies_enabled = false where tenant_id = '...';
    if (!ctx.profile.ai_replies_enabled) {
      log.info({ leadId }, 'ai replies disabled for tenant, sending plain notification');
      await notifyOwner('automatic replies are turned off for this account', 'disabled');
      return;
    }

    if (!ctx.lead.email) {
      await notifyOwner('the lead did not leave an email address', 'notified');
      return;
    }

    // --- was anybody at the office? ---------------------------------------
    //
    // Decided here, once, against the hours in force right now, and written
    // onto the lead. An owner editing their hours in November must not be able
    // to silently rewrite what September's report said.
    const holidays = ctx.profile.holidays ?? [];
    const afterHours =
      (ctx.profile.after_hours_enabled ?? true) &&
      isAfterHours(ctx.lead.received_at, ctx.profile.timezone, ctx.profile.business_hours, holidays);

    await db.query(`update leads set after_hours = $2 where id = $1`, [leadId, afterHours]);

    let afterHoursContext: AfterHoursContext | null = null;
    if (afterHours) {
      const opening = nextOpening(
        ctx.lead.received_at,
        ctx.profile.timezone,
        ctx.profile.business_hours,
        holidays,
      );
      afterHoursContext = {
        when: opening?.phrase ?? null,
        promise: ctx.profile.after_hours_promise,
        // The intake page only makes sense when nobody is picking up the
        // phone. During the day it competes with a human calling them back.
        intakeUrl: intakeLink(job.tenant_id, leadId),
      };
      log.info(
        { leadId, nextOpening: opening?.phrase },
        'lead arrived outside business hours, using the after-hours reply',
      );
    }

    // --- the model --------------------------------------------------------
    let draft: LeadDraft;
    try {
      draft = await draftReply({
        businessName: ctx.businessName,
        profile: ctx.profile,
        lead: ctx.lead,
        afterHours: afterHoursContext,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error({ leadId, err: message }, 'model call failed, falling back to owner notification');
      await notifyOwner('the assistant could not draft a reply', 'notified', message.slice(0, 500));
      return;
    }

    if (draft.is_spam) {
      log.info({ leadId }, 'classified as spam');
      await db.query(
        `update leads set status = 'spam', ai_status = 'spam', service_type = $2, urgency = $3
          where id = $1`,
        [leadId, draft.service_type, draft.urgency],
      );
      await recordEvent(job.tenant_id, 'lead.spam', leadId, { service_type: draft.service_type }, db);
      return;
    }

    await db.query(
      `update leads set service_type = $2, urgency = $3, est_value_band = $4 where id = $1`,
      [leadId, draft.service_type, draft.urgency, draft.est_value_band],
    );

    // --- emergencies: tell the owner now, whatever the hour ----------------
    //
    // Placed before the guardrail check on purpose. If the drafted reply is
    // withheld, the owner still needs to know within seconds that somebody has
    // no heat tonight — the alert must not be collateral damage from a bad
    // sentence in a different email.
    if (draft.urgency === 'emergency' && !ctx.lead.urgent_alert_sent_at) {
      const criteria = ctx.profile.emergency_criteria ?? [];
      if (criteria.length === 0) {
        log.info({ leadId }, 'emergency classified but the profile lists no criteria; no alert');
      } else if (ownerEmails.length === 0) {
        log.error({ leadId }, 'emergency lead but no owner_emails to alert');
      } else {
        const alert = urgentBody(ctx.lead, ctx.businessName, draft.service_type, criteria);
        await send({
          tenantId: job.tenant_id,
          to: ownerEmails,
          subject: `[URGENT] ${draft.service_type} — ${ctx.lead.name ?? 'Website enquiry'}`,
          html: alert.html,
          text: alert.text,
          leadId,
          idempotencyKey: idempotencyKeyFor(['urgent_alert', leadId]),
          tags: { kind: 'urgent_alert' },
          db,
        });
        await db.query(`update leads set urgent_alert_sent_at = now() where id = $1`, [leadId]);
        await recordEvent(job.tenant_id, 'lead.urgent_alert', leadId, {
          service_type: draft.service_type,
          afterHours,
        }, db);
        log.warn(
          { leadId, service: draft.service_type, afterHours },
          'emergency lead, urgent alert sent to the owner',
        );
      }
    }

    // --- guardrails: checked in code, never trusted to the prompt ----------
    const violations = checkReply(draft.reply_text, draft.reply_html);
    if (violations.length > 0) {
      const summary = violationSummary(violations);
      log.error({ leadId, violations }, 'guardrail tripped, reply withheld');
      await recordEvent(job.tenant_id, 'lead.guardrail_blocked', leadId, { violations }, db);
      await notifyOwner('the drafted reply broke a safety rule', 'blocked', summary);
      return;
    }

    // --- send -------------------------------------------------------------
    try {
      await send({
        tenantId: job.tenant_id,
        to: ctx.lead.email,
        cc: ownerEmails.length > 0 ? ownerEmails : undefined,
        subject: `Thanks for contacting ${ctx.businessName}`,
        html: draft.reply_html,
        text: draft.reply_text,
        leadId,
        replyToken: ctx.lead.reply_token,
        idempotencyKey: idempotencyKeyFor(['answer_lead', leadId]),
        tags: { kind: 'lead_reply', urgency: draft.urgency },
        db,
      });
    } catch (err) {
      // The address passed the shape check and the provider still refused it.
      // Retrying would burn four more model calls and end the same way, so
      // this joins every other non-reply path: tell the owner.
      if (!(err instanceof UnsendableRecipientError)) throw err;
      log.warn({ leadId, err }, 'provider refused the recipient, notifying owner instead');
      await notifyOwner(
        `we could not deliver to the address they left (${ctx.lead.email})`,
        'notified',
        err.message.slice(0, 500),
      );
      return;
    }

    await db.query(
      `update leads set first_response_at = now(), ai_status = 'replied' where id = $1`,
      [leadId],
    );
    await recordEvent(
      job.tenant_id,
      'lead.answered',
      leadId,
      {
        urgency: draft.urgency,
        service_type: draft.service_type,
        est_value_band: draft.est_value_band,
      },
      db,
    );

    log.info({ leadId, urgency: draft.urgency }, 'lead answered');
  };
}

export const answerLead = createAnswerLead();
