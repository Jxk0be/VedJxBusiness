import {
  sendEmail,
  UnsendableRecipientError,
  idempotencyKeyFor,
  recordEvent,
  checkReply,
  violationSummary,
  checkStopConditions,
  stopSequence,
  draftFollowUp,
  buildReferences,
  replySubject,
  type FollowUpDraft,
  type FollowUpInput,
  type BusinessProfile,
  type Db,
} from '@leadline/shared';
import type { JobHandler } from '../registry.js';

/**
 * One nudge on an estimate that has gone quiet.
 *
 * The sequence was scheduled up to a fortnight ago, so almost everything here
 * is about earning the right to send at this exact moment:
 *
 *   Stop conditions are rechecked now, not trusted from scheduling time. A
 *   customer who replied on day six must not get the day seven nudge.
 *
 *   The price is never restated. The prompt says so and `checkReply()` proves
 *   it — the same guardrail that protects the 60-second reply. A model that
 *   re-types $8,450 as $8,540 has quietly altered a contract.
 *
 *   It threads. In-Reply-To and References put this underneath the original
 *   estimate, which is the difference between the owner following up and a
 *   machine emailing a stranger.
 */

interface Payload {
  followUpId: string;
  quoteId: string;
  step: number;
}

interface Row {
  follow_up_status: string;
  scheduled_for: Date;
  sequence_step: number;
  quote_id: string;
  customer_name: string | null;
  customer_email: string | null;
  service: string | null;
  subject: string | null;
  source_message_id: string | null;
  thread_references: string | null;
  quote_sent_at: Date | null;
  businessName: string;
  profile: BusinessProfile | null;
  last_sent_at: Date | null;
}

async function load(db: Db, followUpId: string): Promise<Row | null> {
  const { rows } = await db.query<Row>(
    `select f.status              as follow_up_status,
            f.scheduled_for,
            f.sequence_step,
            q.id                  as quote_id,
            q.customer_name,
            q.customer_email,
            q.service,
            q.subject,
            q.source_message_id,
            q.thread_references,
            q.sent_at             as quote_sent_at,
            t.name                as "businessName",
            to_jsonb(bp.*)        as profile,
            (select max(f2.sent_at) from follow_ups f2
              where f2.quote_id = q.id and f2.sent_at is not null) as last_sent_at
       from follow_ups f
       join quotes  q on q.id = f.quote_id
       join tenants t on t.id = f.tenant_id
       left join business_profiles bp on bp.tenant_id = f.tenant_id
      where f.id = $1`,
    [followUpId],
  );
  return rows[0] ?? null;
}

/** Two nudges inside two days reads as automated. Push rather than crowd. */
const MIN_GAP_HOURS = 48;

export interface SendFollowUpDeps {
  draft: (input: FollowUpInput) => Promise<FollowUpDraft>;
  send: typeof sendEmail;
}

export function createSendFollowUp(deps: Partial<SendFollowUpDeps> = {}): JobHandler<Payload> {
  const draftMessage = deps.draft ?? draftFollowUp;
  const send = deps.send ?? sendEmail;

  return async ({ db, job, log }) => {
    const tenantId = job.tenant_id;
    const { followUpId, quoteId } = job.payload;

    const row = await load(db, followUpId);
    if (!row) {
      log.warn({ followUpId }, 'follow-up vanished before it could be sent');
      return;
    }

    // Replay, or cancelled while this job sat in the queue.
    if (row.follow_up_status !== 'pending') {
      log.info(
        { followUpId, status: row.follow_up_status },
        'follow-up is no longer pending, skipping',
      );
      return;
    }
    if (!row.profile) {
      throw new Error(`Tenant ${tenantId} has no business_profile; cannot write a follow-up`);
    }

    // --- the kill switch ---------------------------------------------------
    //
    // Checked here rather than at scheduling time, for the same reason every
    // other stop condition is: this job was queued a fortnight ago. Only this
    // step is skipped, not the sequence — switching follow-ups back on next
    // week should resume the chase, not require re-ingesting the estimate.
    if (row.profile.follow_ups_enabled === false) {
      await db.query(
        `update follow_ups set status = 'skipped', skipped_reason = $2 where id = $1`,
        [followUpId, 'follow-ups are turned off for this account'],
      );
      log.info({ quoteId, followUpId }, 'follow-ups disabled for tenant, skipping this step');
      return;
    }

    // --- should this still go out at all -----------------------------------
    const stop = await checkStopConditions(db, quoteId);
    if (stop.stop) {
      const cancelled = await stopSequence(db, quoteId, stop.reason ?? 'customer_replied');
      log.info(
        { quoteId, reason: stop.reason, cancelled },
        'stop condition met, remaining follow-ups cancelled',
      );
      await recordEvent(tenantId, 'quote.sequence_stopped', quoteId, {
        reason: stop.reason,
        cancelled,
        atStep: row.sequence_step,
      });
      return;
    }

    if (!row.customer_email) {
      await db.query(
        `update follow_ups set status = 'skipped', skipped_reason = $2 where id = $1`,
        [followUpId, 'no customer email address'],
      );
      log.warn({ quoteId }, 'no customer address on the quote; nothing to send');
      return;
    }

    // --- do not crowd the previous one -------------------------------------
    if (row.last_sent_at) {
      const hoursSince = (Date.now() - row.last_sent_at.getTime()) / 3_600_000;
      if (hoursSince < MIN_GAP_HOURS) {
        const runAgain = new Date(row.last_sent_at.getTime() + MIN_GAP_HOURS * 3_600_000);
        await db.query(`update follow_ups set scheduled_for = $2 where id = $1`, [
          followUpId,
          runAgain,
        ]);
        // Throwing would burn a retry attempt; rescheduling the job is honest.
        await db.query(
          `update jobs set run_after = $2 where id = $1`,
          [job.id, runAgain],
        );
        await db.query(`update jobs set status = 'pending' where id = $1`, [job.id]);
        log.info(
          { quoteId, hoursSince: Math.round(hoursSince), runAgain },
          'previous nudge was too recent, pushing this one back',
        );
        return;
      }
    }

    // --- write it ----------------------------------------------------------
    const daysSince = row.quote_sent_at
      ? Math.max(1, Math.round((Date.now() - row.quote_sent_at.getTime()) / 86_400_000))
      : row.sequence_step * 3;

    let draft: FollowUpDraft;
    try {
      draft = await draftMessage({
        businessName: row.businessName,
        profile: row.profile,
        step: row.sequence_step,
        customerName: row.customer_name,
        service: row.service,
        daysSince,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error({ quoteId, err: message }, 'could not draft the follow-up');
      throw err; // retryable: the schedule can slip an hour without harm
    }

    // --- the price guardrail ------------------------------------------------
    // Same check as the 60-second reply. A follow-up has even less business
    // containing a number than a first reply does.
    const violations = checkReply(draft.body_text, draft.body_html);
    if (violations.length > 0) {
      const summary = violationSummary(violations);
      log.error({ quoteId, violations }, 'follow-up tripped a guardrail, withheld');
      await db.query(
        `update follow_ups set status = 'skipped', skipped_reason = $2 where id = $1`,
        [followUpId, summary],
      );
      await recordEvent(tenantId, 'quote.follow_up_blocked', quoteId, {
        step: row.sequence_step,
        violations,
      });
      return;
    }

    // --- send, threaded under the original ---------------------------------
    const references = buildReferences(row);
    let result;
    try {
      result = await send({
        tenantId,
        to: row.customer_email,
        subject: replySubject(row.subject),
        html: draft.body_html,
        text: draft.body_text,
        inReplyTo: row.source_message_id ?? undefined,
        references: references.length > 0 ? references : undefined,
        idempotencyKey: idempotencyKeyFor(['follow_up', followUpId]),
        tags: { kind: 'quote_follow_up', step: String(row.sequence_step) },
        db,
      });
    } catch (err) {
      // Refused by the provider rather than by us. Nothing about this step
      // will work on the fourth attempt either, so record why and move on —
      // an outage still throws and still retries, which is the case that
      // matters.
      if (!(err instanceof UnsendableRecipientError)) throw err;
      await db.query(
        `update follow_ups set status = 'skipped', skipped_reason = $2 where id = $1`,
        [followUpId, err.message.slice(0, 300)],
      );
      log.warn({ quoteId, err }, 'provider refused the customer address; step skipped');
      return;
    }

    await db.query(
      `update follow_ups set status = 'sent', sent_at = now(), message_id = $2 where id = $1`,
      [followUpId, result.messageId],
    );

    await recordEvent(tenantId, 'quote.follow_up_sent', quoteId, {
      step: row.sequence_step,
      daysSince,
      threaded: Boolean(row.source_message_id),
    });

    log.info(
      { quoteId, step: row.sequence_step, daysSince, threaded: Boolean(row.source_message_id) },
      'follow-up sent',
    );
  };
}

export const sendFollowUp = createSendFollowUp();
