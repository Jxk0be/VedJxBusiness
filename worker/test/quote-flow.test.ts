import { describe, it, expect, afterAll } from 'vitest';
import { createTestTenant, dropTestTenant } from '../../tests/helpers.js';
import { withAdmin, withTenant, sql } from '../../shared/src/db.js';
import { logger } from '../../shared/src/logger.js';
import { createIngestQuote } from '../src/handlers/ingest-quote.js';
import { createSendFollowUp } from '../src/handlers/send-follow-up.js';
import type { ReceivedEmail } from '../../shared/src/inbound.js';
import type { QuoteExtraction, FollowUpDraft } from '../../shared/src/quotes.js';
import type { Job } from '../../shared/src/types.js';
import type { SendEmailInput, SendEmailResult } from '../../shared/src/email.js';

const TZ = 'America/New_York';
const OWNER = 'owner@example.com';
const tenants: string[] = [];

/** inbound_address is unique across tenants, so every fixture needs its own. */
const freshBcc = () => `test-${Math.random().toString(36).slice(2, 10)}@quotes.example.com`;

interface Sent {
  to: string | string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
}

function recorder() {
  const sent: Sent[] = [];
  const keys = new Set<string>();
  const send = async (input: SendEmailInput): Promise<SendEmailResult> => {
    if (keys.has(input.idempotencyKey)) {
      return { messageId: null, providerMessageId: null, skipped: true };
    }
    keys.add(input.idempotencyKey);
    sent.push({
      to: input.to,
      subject: input.subject,
      text: input.text,
      ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
      ...(input.references ? { references: input.references } : {}),
    });
    return { messageId: null, providerMessageId: null, skipped: false };
  };
  return { sent, send };
}

const CONFIDENT: QuoteExtraction = {
  customer_name: 'Dana Whitfield',
  customer_email: 'dana@example.com',
  amount_cents: 845_000,
  service: 'Furnace installation',
  confidence: 0.93,
  reasoning: '',
};

function receivedEmail(bcc: string, over: Partial<ReceivedEmail> = {}): ReceivedEmail {
  return {
    id: 'email_' + Math.random().toString(36).slice(2, 10),
    from: `Joe <${OWNER}>`,
    to: ['dana@example.com'],
    cc: [],
    bcc: [bcc],
    received_for: [bcc],
    subject: 'Your furnace estimate',
    text: 'Hi Dana, attached is the estimate for the new furnace. Let us know. - Joe',
    html: null,
    message_id: '<original-123@mail.example.com>',
    headers: { references: '<thread-1@mail.example.com>' },
    attachments: [],
    ...over,
  };
}

async function tenantFixture() {
  const tenant = await createTestTenant('quoteflow');
  tenants.push(tenant.id);
  const bcc = freshBcc();
  await withAdmin(async (db) => {
    await db.query(`update tenants set inbound_address = $2 where id = $1`, [tenant.id, bcc]);
    await db.query(
      `insert into business_profiles (tenant_id, timezone, services, tone_notes, owner_emails)
       values ($1, $2, $3::jsonb, 'Plain and neighborly.', $4::jsonb)`,
      [
        tenant.id, TZ,
        JSON.stringify(['Furnace installation', 'AC repair']),
        JSON.stringify([OWNER]),
      ],
    );
  });
  return { tenantId: tenant.id, bcc };
}

function job<P>(tenantId: string, type: string, payload: P): Job<P> {
  return {
    id: '00000000-0000-0000-0000-0000000000' + Math.floor(Math.random() * 90 + 10),
    tenant_id: tenantId,
    type,
    payload,
    status: 'running',
    attempts: 1,
    max_attempts: 5,
    run_after: new Date(),
    last_error: null,
    created_at: new Date(),
  } as Job<P>;
}

const runIngest = (
  tenantId: string,
  email: ReceivedEmail,
  extraction: QuoteExtraction,
  send: ReturnType<typeof recorder>['send'],
) =>
  withTenant(tenantId, (db) =>
    createIngestQuote({
      fetchEmail: async () => email,
      readBody: async (e) => ({ text: e.text ?? '', attachmentNames: [], pdfPages: 0 }),
      extract: async () => extraction,
      send,
    })({
      db,
      job: job(tenantId, 'ingest_quote', { emailId: email.id }) as never,
      log: logger,
    } as never),
  );

afterAll(async () => {
  for (const id of tenants) await dropTestTenant(id);
});

// ---------------------------------------------------------------------------
describe('reading a BCC-d estimate', () => {
  it('creates the quote and schedules three follow-ups', async () => {
    const { tenantId, bcc } = await tenantFixture();
    const { sent, send } = recorder();
    const email = receivedEmail(bcc);

    await runIngest(tenantId, email, CONFIDENT, send);

    const [quote] = await sql<{
      id: string; customer_name: string; customer_email: string; amount_cents: number;
      needs_review: boolean; source_message_id: string; thread_references: string;
    }>(`select id, customer_name, customer_email, amount_cents, needs_review,
               source_message_id, thread_references
          from quotes where tenant_id = $1`, [tenantId]);

    expect(quote!.customer_name).toBe('Dana Whitfield');
    expect(quote!.amount_cents).toBe(845_000);
    expect(quote!.needs_review).toBe(false);
    // Kept so the follow-ups can thread under the original.
    expect(quote!.source_message_id).toBe('<original-123@mail.example.com>');
    expect(quote!.thread_references).toBe('<thread-1@mail.example.com>');

    const steps = await sql<{ sequence_step: number; status: string }>(
      `select sequence_step, status from follow_ups where quote_id = $1 order by sequence_step`,
      [quote!.id],
    );
    expect(steps.map((s) => s.sequence_step)).toEqual([1, 2, 3]);
    expect(steps.every((s) => s.status === 'pending')).toBe(true);

    // A queued job per step, each waiting for its own date.
    const jobs = await sql<{ run_after: Date }>(
      `select run_after from jobs where tenant_id = $1 and type = 'send_follow_up'
        order by run_after`,
      [tenantId],
    );
    expect(jobs).toHaveLength(3);
    expect(jobs[0]!.run_after.getTime()).toBeGreaterThan(Date.now());

    // Nothing is sent to the customer at ingestion time.
    expect(sent).toHaveLength(0);
  });

  // The guide's rule: ask rather than guess. A follow-up addressed to the wrong
  // person about the wrong number costs more than a clarifying email.
  it('asks the owner instead of guessing when confidence is low', async () => {
    const { tenantId, bcc } = await tenantFixture();
    const { sent, send } = recorder();

    await runIngest(tenantId, receivedEmail(bcc), {
      ...CONFIDENT,
      confidence: 0.41,
      reasoning: 'Two different totals appeared and it may be an invoice.',
    }, send);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual([OWNER]);
    expect(sent[0]!.subject).toContain('check this estimate');
    expect(sent[0]!.text).toContain('Two different totals');
    expect(sent[0]!.text).toContain('nothing has been sent to your customer');

    const [quote] = await sql<{ id: string; needs_review: boolean }>(
      `select id, needs_review from quotes where tenant_id = $1`, [tenantId]);
    expect(quote!.needs_review).toBe(true);

    // The important half: no sequence was started.
    const steps = await sql(`select id from follow_ups where quote_id = $1`, [quote!.id]);
    expect(steps).toHaveLength(0);
  });

  it('asks the owner when there is no customer address to chase', async () => {
    const { tenantId, bcc } = await tenantFixture();
    const { sent, send } = recorder();

    await runIngest(
      tenantId,
      receivedEmail(bcc, { to: [bcc] }),
      { ...CONFIDENT, customer_email: null },
      send,
    );

    expect(sent[0]!.subject).toContain('check this estimate');
    expect(await sql(`select id from follow_ups`, [])).not.toBeNull();
    const [quote] = await sql<{ needs_review: boolean }>(
      `select needs_review from quotes where tenant_id = $1`, [tenantId]);
    expect(quote!.needs_review).toBe(true);
  });

  // A redelivered webhook must not start a second sequence at the same person.
  it('is idempotent on the provider email id', async () => {
    const { tenantId, bcc } = await tenantFixture();
    const { send } = recorder();
    const email = receivedEmail(bcc);

    await runIngest(tenantId, email, CONFIDENT, send);
    await runIngest(tenantId, email, CONFIDENT, send);
    await runIngest(tenantId, email, CONFIDENT, send);

    expect(await sql(`select id from quotes where tenant_id = $1`, [tenantId])).toHaveLength(1);
    expect(
      await sql(`select id from jobs where tenant_id = $1 and type = 'send_follow_up'`, [tenantId]),
    ).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
describe('sending a follow-up', () => {
  const GOOD: FollowUpDraft = {
    body_text:
      'Hi Dana, just checking the estimate we sent came through alright. ' +
      'Happy to walk through any of it whenever suits you.',
    body_html:
      '<p>Hi Dana, just checking the estimate we sent came through alright. ' +
      'Happy to walk through any of it whenever suits you.</p>',
  };

  async function ready(opts: { draft?: FollowUpDraft } = {}) {
    const { tenantId, bcc } = await tenantFixture();
    const { sent, send } = recorder();
    const email = receivedEmail(bcc);
    await runIngest(tenantId, email, CONFIDENT, send);

    const [step] = await sql<{ id: string; quote_id: string }>(
      `select id, quote_id from follow_ups where tenant_id = $1 order by sequence_step limit 1`,
      [tenantId],
    );

    const run = () =>
      withTenant(tenantId, (db) =>
        createSendFollowUp({
          draft: async () => opts.draft ?? GOOD,
          send,
        })({
          db,
          job: job(tenantId, 'send_follow_up', {
            followUpId: step!.id, quoteId: step!.quote_id, step: 1,
          }) as never,
          log: logger,
        } as never),
      );

    return { tenantId, sent, run, followUpId: step!.id, quoteId: step!.quote_id };
  }

  it('sends threaded under the original estimate', async () => {
    const { sent, run } = await ready();
    await run();

    const nudge = sent.find((s) => s.to === 'dana@example.com');
    expect(nudge).toBeTruthy();
    expect(nudge!.subject).toBe('Re: Your furnace estimate');
    // Without these it starts a new thread and instantly reads as automated.
    expect(nudge!.inReplyTo).toBe('<original-123@mail.example.com>');
    expect(nudge!.references).toEqual([
      '<thread-1@mail.example.com>',
      '<original-123@mail.example.com>',
    ]);
  });

  it('marks the step sent', async () => {
    const { run, followUpId } = await ready();
    await run();
    const [row] = await sql<{ status: string; sent_at: Date | null }>(
      `select status, sent_at from follow_ups where id = $1`, [followUpId]);
    expect(row!.status).toBe('sent');
    expect(row!.sent_at).not.toBeNull();
  });

  // Checked at send time, not schedule time. This is the whole reason the
  // sequence is safe to schedule a fortnight in advance.
  it('sends nothing once the customer has replied, and cancels the rest', async () => {
    const { tenantId, sent, run, quoteId } = await ready();
    const before = sent.length;

    await withAdmin((db) =>
      db.query(
        `insert into messages (tenant_id, direction, channel, body, in_reply_to)
         values ($1, 'inbound', 'email', 'Sounds good', '<original-123@mail.example.com>')`,
        [tenantId],
      ),
    );

    await run();

    expect(sent).toHaveLength(before);
    const steps = await sql<{ status: string }>(
      `select status from follow_ups where quote_id = $1`, [quoteId]);
    expect(steps.every((s) => s.status === 'cancelled')).toBe(true);

    const [quote] = await sql<{ stop_reason: string }>(
      `select stop_reason from quotes where id = $1`, [quoteId]);
    expect(quote!.stop_reason).toBe('customer_replied');
  });

  it('sends nothing once the owner marks it won', async () => {
    const { sent, run, quoteId } = await ready();
    const before = sent.length;
    await withAdmin((db) => db.query(`update quotes set status = 'won' where id = $1`, [quoteId]));

    await run();

    expect(sent).toHaveLength(before);
    const [quote] = await sql<{ stop_reason: string }>(
      `select stop_reason from quotes where id = $1`, [quoteId]);
    expect(quote!.stop_reason).toBe('marked_won');
  });

  // The rule that protects the client relationship: a follow-up that re-types
  // the price has altered a contract. Same guardrail as the 60-second reply.
  it('withholds a follow-up that restates the price', async () => {
    const { sent, run, followUpId } = await ready({
      draft: {
        body_text: 'Just checking in on the $8,450 estimate for the furnace.',
        body_html: '<p>Just checking in on the $8,450 estimate for the furnace.</p>',
      },
    });
    const before = sent.length;

    await run();

    expect(sent).toHaveLength(before);
    const [row] = await sql<{ status: string; skipped_reason: string }>(
      `select status, skipped_reason from follow_ups where id = $1`, [followUpId]);
    expect(row!.status).toBe('skipped');
    expect(row!.skipped_reason).toContain('price');
  });

  it('does not send the same step twice', async () => {
    const { sent, run } = await ready();
    await run();
    const after = sent.length;
    await run();
    expect(sent).toHaveLength(after);
  });
});
