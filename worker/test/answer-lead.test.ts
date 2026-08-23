import { describe, it, expect, afterAll } from 'vitest';
import { createTestTenant, dropTestTenant } from '../../tests/helpers.js';
import { withAdmin, withTenant, sql } from '../../shared/src/db.js';
import { logger } from '../../shared/src/logger.js';
import { createAnswerLead } from '../src/handlers/answer-lead.js';
import { UnsendableRecipientError } from '../../shared/src/email.js';
import type { LeadDraft } from '../../shared/src/ai.js';
import type { Job } from '../../shared/src/types.js';

const REPLY =
  'Thanks for reaching out. We cover Farragut and can take a look at that furnace. ' +
  'Is it still running at all, or has it stopped completely? We will follow up to arrange a visit.';

const goodDraft: LeadDraft = {
  service_type: 'Furnace installation',
  urgency: 'routine',
  est_value_band: 'high',
  is_spam: false,
  qualifying_question: 'Is the furnace still running at all?',
  reply_html: `<p>${REPLY}</p>`,
  reply_text: REPLY,
};

interface SentEmail {
  to: string | string[];
  cc?: string[];
  subject: string;
  text: string;
}

const tenants: string[] = [];

async function scenario(
  opts: { aiEnabled?: boolean; leadEmail?: string | null; answered?: boolean } = {},
) {
  const tenant = await createTestTenant('answer');
  tenants.push(tenant.id);

  const leadId = await withAdmin(async (db) => {
    await db.query(
      `insert into business_profiles (tenant_id, services, service_area, timezone,
                                      tone_notes, owner_emails, ai_replies_enabled)
       values ($1, $2::jsonb, $3::jsonb, 'America/New_York', 'Plain and neighborly.',
               $4::jsonb, $5)`,
      [
        tenant.id,
        JSON.stringify(['Furnace installation', 'AC repair']),
        JSON.stringify({ towns: ['Knoxville', 'Farragut'] }),
        JSON.stringify(['owner@example.com']),
        opts.aiEnabled ?? true,
      ],
    );
    const { rows } = await db.query<{ id: string }>(
      `insert into leads (tenant_id, name, email, phone, message, first_response_at)
       values ($1, 'Marcus Bell', $2, '865-555-0142',
               'Furnace is 19 years old and grinding. Farragut, 2200 sq ft.', $3)
       returning id`,
      [
        tenant.id,
        opts.leadEmail === undefined ? 'marcus@example.com' : opts.leadEmail,
        opts.answered ? new Date() : null,
      ],
    );
    return rows[0]!.id;
  });

  return { tenantId: tenant.id, leadId };
}

function makeJob(tenantId: string, leadId: string): Job<{ leadId: string }> {
  return {
    id: '00000000-0000-0000-0000-000000000001',
    tenant_id: tenantId,
    type: 'answer_lead',
    payload: { leadId },
    status: 'running',
    attempts: 1,
    max_attempts: 5,
    run_after: new Date(),
    last_error: null,
    created_at: new Date(),
  };
}

async function run(tenantId: string, leadId: string, draft: () => Promise<LeadDraft>) {
  const sent: SentEmail[] = [];
  let drafted = 0;

  const handler = createAnswerLead({
    draft: async () => {
      drafted++;
      return draft();
    },
    send: async (input) => {
      sent.push({ to: input.to, cc: input.cc, subject: input.subject, text: input.text });
      return { messageId: 'test', providerMessageId: 'test', skipped: false };
    },
  });

  await withTenant(tenantId, (db) => handler({ db, job: makeJob(tenantId, leadId), log: logger }));
  return { sent, drafted };
}

interface LeadRow {
  ai_status: string;
  status: string;
  first_response_at: Date | null;
  ai_notes: string | null;
  service_type: string | null;
  urgency: string | null;
  est_value_band: string | null;
}

const leadRow = (leadId: string) =>
  sql<LeadRow>(
    `select ai_status, status, first_response_at, ai_notes, service_type, urgency, est_value_band
       from leads where id = $1`,
    [leadId],
  ).then((r) => r[0]!);

const eventTypes = (tenantId: string) =>
  sql<{ type: string }>('select type from events where tenant_id = $1', [tenantId]).then((r) =>
    r.map((e) => e.type),
  );

describe('answer_lead', () => {
  afterAll(async () => {
    for (const id of tenants) await dropTestTenant(id);
  });

  it('replies to the customer with the owner copied in', async () => {
    const { tenantId, leadId } = await scenario();
    const { sent } = await run(tenantId, leadId, async () => goodDraft);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('marcus@example.com');
    expect(sent[0]!.cc).toEqual(['owner@example.com']);
    expect(sent[0]!.text).toContain('Farragut');

    const lead = await leadRow(leadId);
    expect(lead.ai_status).toBe('replied');
    expect(lead.first_response_at).not.toBeNull();
    expect(lead.service_type).toBe('Furnace installation');
    expect(lead.urgency).toBe('routine');
    expect(lead.est_value_band).toBe('high');
    expect(await eventTypes(tenantId)).toContain('lead.answered');
  });

  it('never sends a reply that names a price', async () => {
    const { tenantId, leadId } = await scenario();
    const { sent } = await run(tenantId, leadId, async () => ({
      ...goodDraft,
      reply_text: 'Thanks! A furnace like that usually runs about $4,200 installed.',
      reply_html: '<p>Thanks! A furnace like that usually runs about $4,200 installed.</p>',
    }));

    // One email went out, and it went to the owner - not to the customer.
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual(['owner@example.com']);
    expect(sent[0]!.subject).toContain('[New lead]');

    const lead = await leadRow(leadId);
    expect(lead.ai_status).toBe('blocked');
    expect(lead.ai_notes).toContain('no_price');
    expect(await eventTypes(tenantId)).toContain('lead.guardrail_blocked');
  });

  it('never sends a reply that promises a time', async () => {
    const { tenantId, leadId } = await scenario();
    const { sent } = await run(tenantId, leadId, async () => ({
      ...goodDraft,
      reply_text: 'Thanks! We can have someone out at 3pm tomorrow.',
      reply_html: '<p>Thanks! We can have someone out at 3pm tomorrow.</p>',
    }));

    expect(sent[0]!.to).toEqual(['owner@example.com']);
    expect((await leadRow(leadId)).ai_notes).toContain('no_clock_time');
  });

  it('falls back to a plain notification when the model output will not parse', async () => {
    const { tenantId, leadId } = await scenario();
    const { sent } = await run(tenantId, leadId, async () => {
      throw new SyntaxError('Unexpected token < in JSON at position 0');
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual(['owner@example.com']);
    expect(sent[0]!.text).toContain('Marcus Bell');

    const lead = await leadRow(leadId);
    expect(lead.ai_status).toBe('notified');
    expect(lead.ai_notes).toContain('Unexpected token');
    expect(lead.first_response_at).not.toBeNull();
  });

  it('takes the plain path when the kill switch is off, without calling the model', async () => {
    const { tenantId, leadId } = await scenario({ aiEnabled: false });
    const { sent, drafted } = await run(tenantId, leadId, async () => goodDraft);

    expect(drafted).toBe(0);
    expect(sent[0]!.to).toEqual(['owner@example.com']);
    expect((await leadRow(leadId)).ai_status).toBe('disabled');
  });

  it('marks spam and sends nothing at all', async () => {
    const { tenantId, leadId } = await scenario();
    const { sent } = await run(tenantId, leadId, async () => ({
      ...goodDraft,
      is_spam: true,
      service_type: 'SEO services',
    }));

    expect(sent).toHaveLength(0);
    const lead = await leadRow(leadId);
    expect(lead.status).toBe('spam');
    expect(lead.ai_status).toBe('spam');
    expect(lead.first_response_at).toBeNull();
    expect(await eventTypes(tenantId)).toContain('lead.spam');
  });

  it('notifies the owner when the provider refuses the customer address', async () => {
    // Resend answers validation_error for a `to` it will never accept — the
    // reserved domains, chiefly, which is what someone types into a form they
    // are testing. Before this, the send threw, the job retried five times
    // burning a model call each, and the owner was never told about the lead
    // at all. That is exactly the promise the notification path exists to keep.
    const { tenantId, leadId } = await scenario();
    const sent: SentEmail[] = [];
    let attempts = 0;

    const handler = createAnswerLead({
      draft: async () => goodDraft,
      send: async (input) => {
        attempts++;
        const to = Array.isArray(input.to) ? input.to : [input.to];
        if (to.some((address) => address.endsWith('@example.com') && address.startsWith('marcus'))) {
          throw new UnsendableRecipientError(
            'validation_error: Invalid `to` field. Please use our testing email address instead ' +
              'of domains like `example.com`.',
          );
        }
        sent.push({ to: input.to, cc: input.cc, subject: input.subject, text: input.text });
        return { messageId: 'test', providerMessageId: 'test', skipped: false };
      },
    });

    // Completes rather than throwing: a retry would end the same way.
    await withTenant(tenantId, (db) =>
      handler({ db, job: makeJob(tenantId, leadId), log: logger }),
    );

    expect(attempts).toBe(2); // the refused reply, then the owner notification
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual(['owner@example.com']);
    expect(sent[0]!.subject).toContain('[New lead]');
    expect(sent[0]!.text).toContain('could not deliver');

    const lead = await leadRow(leadId);
    expect(lead.ai_status).toBe('notified');
    expect(lead.first_response_at).not.toBeNull();
    expect(await eventTypes(tenantId)).toContain('lead.notified');
  });

  it('still retries when the send fails for any other reason', async () => {
    // The distinction that matters. A provider outage or a rate limit must
    // throw, because dropping a lead costs the client a job.
    const { tenantId, leadId } = await scenario();
    const handler = createAnswerLead({
      draft: async () => goodDraft,
      send: async () => {
        throw new Error('rate_limit_exceeded: too many requests');
      },
    });

    await expect(
      withTenant(tenantId, (db) => handler({ db, job: makeJob(tenantId, leadId), log: logger })),
    ).rejects.toThrow('rate_limit_exceeded');

    const lead = await leadRow(leadId);
    expect(lead.ai_status).toBe('pending');
    expect(lead.first_response_at).toBeNull();
  });

  it('notifies the owner when the lead left no email address', async () => {
    const { tenantId, leadId } = await scenario({ leadEmail: null });
    const { sent, drafted } = await run(tenantId, leadId, async () => goodDraft);

    expect(drafted).toBe(0);
    expect(sent[0]!.to).toEqual(['owner@example.com']);
    expect(sent[0]!.text).toContain('865-555-0142');
    expect((await leadRow(leadId)).ai_status).toBe('notified');
  });

  it('is idempotent: a replayed job does not answer twice', async () => {
    const { tenantId, leadId } = await scenario({ answered: true });
    const { sent, drafted } = await run(tenantId, leadId, async () => goodDraft);

    expect(sent).toHaveLength(0);
    expect(drafted).toBe(0);
  });
});
