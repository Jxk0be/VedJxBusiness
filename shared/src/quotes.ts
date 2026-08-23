import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { env } from './env.js';
import { logger } from './logger.js';
import { anthropic, extractJson } from './ai.js';
import { localParts } from './hours.js';
import { sql, type Db } from './db.js';
import type { BusinessProfile } from './types.js';

/**
 * Reading an estimate out of an email, and deciding when to chase it.
 *
 * Two rules run through everything here:
 *
 *   Never restate the price. The follow-ups reference "the estimate we sent"
 *   and nothing else. A model that re-types $8,450 as $8,540 has changed a
 *   contract, and the owner finds out when the customer holds them to it.
 *
 *   When unsure, ask. Below the confidence floor we email the owner rather
 *   than inventing a customer name — a clarifying question costs one email,
 *   a wrong name on a $12k estimate costs the relationship.
 */

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

export const quoteExtractionSchema = z.object({
  customer_name: z.string().max(160).nullable(),
  customer_email: z.string().max(320).nullable(),
  amount_cents: z.number().int().nonnegative().max(100_000_000).nullable(),
  service: z.string().max(160).nullable(),
  confidence: z.number().min(0).max(1),
  /** Why it is unsure, shown to the owner when we have to ask. */
  reasoning: z.string().max(500).optional().default(''),
});

export type QuoteExtraction = z.infer<typeof quoteExtractionSchema>;

export function buildExtractionPrompt(businessName: string, profile: BusinessProfile): string {
  return `You read outgoing estimate emails from ${businessName}, a local service business, and pull out the facts about the job being quoted.

The email you are given was written BY the business TO a customer. It may be a short note with a PDF estimate attached, or the estimate may be typed into the body. Your job is to identify who it was sent to and what was quoted.

Services this business offers: ${(profile.services ?? []).join(', ') || 'not specified'}

Return STRICT JSON ONLY. No prose, no markdown fences.
{
  "customer_name": string | null,
  "customer_email": string | null,
  "amount_cents": integer | null,
  "service": string | null,
  "confidence": number between 0 and 1,
  "reasoning": string
}

RULES
- customer_name is the person being quoted, never the business or its staff.
- customer_email must be an address that appears in the message. Never invent one.
- amount_cents is the TOTAL quoted, in cents. $8,450.00 becomes 845000.
  If several numbers appear, take the final total, not a line item, not a
  deposit, not a monthly payment. If no total is stated, use null.
- service should be short and in the business's own words where possible,
  e.g. "Furnace installation", "Ductwork".
- confidence is your honest read of whether this is a real estimate to one
  customer and whether you got the total right. Use it properly:
    0.9+  a clear estimate, one customer, an unambiguous total
    0.6-0.9 an estimate but something is fuzzy
    below 0.6 you are guessing, several totals, or this may not be an
    estimate at all (a scheduling note, an invoice for finished work, a
    reply in a long thread)
- reasoning is one short sentence explaining anything you were unsure about.
- If this is plainly not an estimate, set confidence below 0.3 and nulls.

Never guess to seem helpful. A low confidence score is a useful answer.`;
}

export interface ExtractQuoteInput {
  businessName: string;
  profile: BusinessProfile;
  subject: string | null;
  from: string | null;
  to: string[];
  body: string;
}

export function buildExtractionUserPrompt(input: ExtractQuoteInput): string {
  return [
    `Subject: ${input.subject ?? '(none)'}`,
    `From: ${input.from ?? '(unknown)'}`,
    `To: ${input.to.join(', ') || '(unknown)'}`,
    '',
    input.body || '(no readable body)',
  ].join('\n');
}

/** The real model call. Injected everywhere so tests never need a key. */
export async function extractQuote(input: ExtractQuoteInput): Promise<QuoteExtraction> {
  const response = await anthropic().messages.create({
    model: env.ANTHROPIC_MODEL,
    max_tokens: 700,
    system: buildExtractionPrompt(input.businessName, input.profile),
    messages: [{ role: 'user', content: buildExtractionUserPrompt(input) }],
  });

  const text = response.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');

  logger.debug(
    { in: response.usage.input_tokens, out: response.usage.output_tokens },
    'quote extraction complete',
  );

  return quoteExtractionSchema.parse(JSON.parse(extractJson(text)));
}

// ---------------------------------------------------------------------------
// When each nudge goes out
// ---------------------------------------------------------------------------

export interface ScheduledStep {
  step: number;
  runAt: Date;
  /** Set when the natural date landed on a weekend and was moved. */
  movedFrom?: Date;
}

/**
 * +3, +7 and +14 days, at 8am in the owner's timezone, never on a weekend.
 *
 * A nudge that lands on a Saturday is read on Monday alongside sixty other
 * things, or not at all — so a weekend date moves to Tuesday 8am instead.
 * Tuesday rather than Monday deliberately: Monday morning is the fullest
 * inbox of the week and the worst moment to ask someone for a decision.
 *
 * The wall-clock arithmetic is done in SQL for the same reason the weekly
 * report's is — `at time zone` owns the DST edges so we do not have to.
 */
export async function scheduleFollowUps(
  sentAt: Date,
  timezone: string,
  opts: { days?: number[]; hour?: number; db?: Db } = {},
): Promise<ScheduledStep[]> {
  const days = opts.days ?? env.FOLLOW_UP_DAYS;
  const hour = opts.hour ?? env.FOLLOW_UP_HOUR;

  const query = `
    with base as (
      select d.step,
             d.days,
             -- the natural date, as a local wall clock
             (date_trunc('day', ($1::timestamptz at time zone $2))
               + make_interval(days => d.days)
               + make_interval(hours => $3::int)) as natural_local
        from unnest($4::int[]) with ordinality as d(days, step)
    ),
    moved as (
      select step,
             natural_local,
             case extract(isodow from natural_local)
               -- Saturday and Sunday both move forward to the next Tuesday 8am.
               when 6 then date_trunc('day', natural_local) + interval '3 days'
                           + make_interval(hours => $3::int)
               when 7 then date_trunc('day', natural_local) + interval '2 days'
                           + make_interval(hours => $3::int)
               else natural_local
             end as final_local
        from base
    )
    select step::int,
           (final_local at time zone $2) as "runAt",
           (final_local <> natural_local) as moved,
           (natural_local at time zone $2) as "movedFrom"
      from moved
     order by step`;

  const params = [sentAt, timezone, hour, days];
  const rows = opts.db
    ? (await opts.db.query(query, params)).rows
    : await sql(query, params);

  return (rows as { step: number; runAt: Date; moved: boolean; movedFrom: Date }[]).map((r) => ({
    step: r.step,
    runAt: r.runAt,
    ...(r.moved ? { movedFrom: r.movedFrom } : {}),
  }));
}

/** Where in the week a follow-up landed, for logs and tests. */
export function weekdayOf(at: Date, timezone: string): string {
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][localParts(at, timezone).weekday]!;
}

// ---------------------------------------------------------------------------
// Whether the next nudge should still go
// ---------------------------------------------------------------------------

export type StopReason =
  | 'customer_replied'
  | 'owner_replied'
  | 'marked_won'
  | 'marked_lost'
  | 'quote_expired'
  // The owner tapped "stop chasing this one" in the dashboard. Distinct from
  // marked_lost: plenty of estimates are still live for a customer the owner
  // would simply rather ring themselves.
  | 'owner_stopped';

export interface StopCheck {
  stop: boolean;
  reason: StopReason | null;
}

/**
 * Checked at send time, not just at schedule time.
 *
 * The whole sequence is scheduled up front, days before it runs. A customer
 * who replies on day six must not receive the day seven nudge — and the only
 * way to guarantee that is to ask again in the moment, immediately before
 * handing anything to the mail provider.
 */
export async function checkStopConditions(db: Db, quoteId: string): Promise<StopCheck> {
  const { rows } = await db.query<{
    status: string;
    stopped_at: Date | null;
    stop_reason: string | null;
    inbound_replies: number;
  }>(
    `select q.status,
            q.stopped_at,
            q.stop_reason,
            (select count(*)::int
               from messages m
              where m.tenant_id = q.tenant_id
                and m.direction = 'inbound'
                and (m.lead_id = q.lead_id or m.in_reply_to = q.source_message_id)
            ) as inbound_replies
       from quotes q
      where q.id = $1`,
    [quoteId],
  );

  const row = rows[0];
  if (!row) return { stop: true, reason: null };

  if (row.stopped_at) {
    return { stop: true, reason: (row.stop_reason as StopReason) ?? null };
  }
  if (row.status === 'won') return { stop: true, reason: 'marked_won' };
  if (row.status === 'lost') return { stop: true, reason: 'marked_lost' };
  if (row.status === 'expired') return { stop: true, reason: 'quote_expired' };
  if (row.inbound_replies > 0) return { stop: true, reason: 'customer_replied' };

  return { stop: false, reason: null };
}

/** Halt the sequence and cancel every step still pending. */
export async function stopSequence(
  db: Db,
  quoteId: string,
  reason: StopReason,
): Promise<number> {
  await db.query(
    `update quotes
        set stopped_at = coalesce(stopped_at, now()), stop_reason = coalesce(stop_reason, $2)
      where id = $1`,
    [quoteId, reason],
  );
  const { rowCount } = await db.query(
    `update follow_ups
        set status = 'cancelled', skipped_reason = $2
      where quote_id = $1 and status = 'pending'`,
    [quoteId, reason],
  );
  return rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// Writing each nudge
// ---------------------------------------------------------------------------

export const followUpSchema = z.object({
  body_text: z.string().min(1).max(2000),
  body_html: z.string().min(1).max(4000),
});

export type FollowUpDraft = z.infer<typeof followUpSchema>;

const STEP_INTENT: Record<number, string> = {
  1: 'A light nudge. Check the estimate arrived and that they had a chance to look at it. Nothing more.',
  2: 'Offer to answer questions. Invite them to ask about anything in the estimate, or to talk it through.',
  3: 'A short last call. Say plainly that you will stop chasing, and leave the door open with no guilt and no pressure.',
};

export interface FollowUpInput {
  businessName: string;
  profile: BusinessProfile;
  step: number;
  customerName: string | null;
  service: string | null;
  daysSince: number;
}

export function buildFollowUpPrompt(input: FollowUpInput): string {
  return `You are writing a short follow-up email as ${input.businessName}, a local service business, to a customer who was sent a written estimate ${input.daysSince} days ago and has not replied.

HOW THEY WRITE
${input.profile.tone_notes ?? 'Plain, friendly, professional. Short sentences.'}

THIS MESSAGE
${STEP_INTENT[input.step] ?? STEP_INTENT[1]}

RULES
- 40 to 80 words. Shorter is better. This is a nudge, not a sales letter.
- Write as "we", in the first person plural, as the business.
- NEVER state, restate, estimate or round the price. Refer to "the estimate we
  sent" or "the quote" instead. Repeating a number you were not given is the
  single worst thing you can do here.
- Never promise a specific appointment time or date.
- Never invent details about the job beyond the service named below.
- No subject line - this is a reply on an existing thread.
- No "just following up" or "circling back". Write like a person who has met
  them and has other jobs on today.
- Do not apologise for emailing.

Return STRICT JSON ONLY, no markdown fences:
{ "body_text": string, "body_html": string }

body_html should be simple paragraphs in <p> tags. Both must say the same thing.`;
}

export async function draftFollowUp(input: FollowUpInput): Promise<FollowUpDraft> {
  const response = await anthropic().messages.create({
    model: env.ANTHROPIC_MODEL,
    max_tokens: 900,
    system: buildFollowUpPrompt(input),
    messages: [
      {
        role: 'user',
        content: [
          `Customer: ${input.customerName ?? 'there'}`,
          `Service quoted: ${input.service ?? 'the work discussed'}`,
          `Days since the estimate: ${input.daysSince}`,
          '',
          'Write follow-up message number ' + input.step + '.',
        ].join('\n'),
      },
    ],
  });

  const text = response.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');

  return followUpSchema.parse(JSON.parse(extractJson(text)));
}

/** `<abc@x> <def@y>` — the References chain for a threaded reply. */
export function buildReferences(quote: {
  thread_references: string | null;
  source_message_id: string | null;
}): string[] {
  const chain = (quote.thread_references ?? '')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (quote.source_message_id && !chain.includes(quote.source_message_id)) {
    chain.push(quote.source_message_id);
  }
  return chain;
}

/** "Re: Your estimate" — without stacking a second Re: on an existing one. */
export function replySubject(subject: string | null): string {
  const base = (subject ?? '').trim() || 'Your estimate';
  return /^re:/i.test(base) ? base : `Re: ${base}`;
}
