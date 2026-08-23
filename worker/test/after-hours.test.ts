import { describe, it, expect, afterAll } from 'vitest';
import { createTestTenant, dropTestTenant } from '../../tests/helpers.js';
import { withAdmin, withTenant, sql } from '../../shared/src/db.js';
import { logger } from '../../shared/src/logger.js';
import { createAnswerLead } from '../src/handlers/answer-lead.js';
import type { LeadDraft, DraftInput } from '../../shared/src/ai.js';
import type { Job } from '../../shared/src/types.js';
import type { SendEmailInput, SendEmailResult } from '../../shared/src/email.js';

const TZ = 'America/New_York';
const OWNER = 'owner@example.com';
const tenants: string[] = [];

/** Mon–Fri 07:30–17:00, Sat morning only, Sunday closed. */
const HOURS = {
  mon: { open: '07:30', close: '17:00' },
  tue: { open: '07:30', close: '17:00' },
  wed: { open: '07:30', close: '17:00' },
  thu: { open: '07:30', close: '17:00' },
  fri: { open: '07:30', close: '16:00' },
  sat: { open: '08:00', close: '12:00' },
  sun: null,
};

const EMERGENCIES = [
  'No heat when the outdoor temperature is below 40F',
  'Any smell of gas or burning',
];

const REPLY =
  'Our office is closed for the evening. We will get back to you when we open ' +
  'Monday morning. Is the unit making any noise at all right now? Sorry to keep you waiting.';

const draftFor = (urgency: LeadDraft['urgency'] = 'urgent'): LeadDraft => ({
  service_type: 'Furnace repair',
  urgency,
  est_value_band: 'mid',
  is_spam: false,
  qualifying_question: 'Is the unit making any noise?',
  reply_html: `<p>${REPLY}</p>`,
  reply_text: REPLY,
});

interface Sent {
  to: string | string[];
  subject: string;
  text: string;
}

function recorder() {
  const sent: Sent[] = [];
  const keys = new Set<string>();
  const send = async (input: SendEmailInput): Promise<SendEmailResult> => {
    if (keys.has(input.idempotencyKey)) {
      return { messageId: null, providerMessageId: null, skipped: true };
    }
    keys.add(input.idempotencyKey);
    sent.push({ to: input.to, subject: input.subject, text: input.text });
    return { messageId: null, providerMessageId: null, skipped: false };
  };
  return { sent, send };
}

/** `receivedAt` is the whole point of these tests. */
async function scenario(
  receivedAt: Date,
  opts: { holidays?: string[]; afterHoursEnabled?: boolean; promise?: string | null } = {},
) {
  const tenant = await createTestTenant('afterhours');
  tenants.push(tenant.id);

  const leadId = await withAdmin(async (db) => {
    await db.query(
      `insert into business_profiles (tenant_id, timezone, business_hours, services,
                                      emergency_criteria, owner_emails, holidays,
                                      after_hours_enabled, after_hours_promise)
       values ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9)`,
      [
        tenant.id, TZ, JSON.stringify(HOURS),
        JSON.stringify(['Furnace repair', 'AC repair']),
        JSON.stringify(EMERGENCIES),
        JSON.stringify([OWNER]),
        JSON.stringify(opts.holidays ?? []),
        opts.afterHoursEnabled ?? true,
        opts.promise ?? null,
      ],
    );
    const { rows } = await db.query<{ id: string }>(
      `insert into leads (tenant_id, name, email, phone, message, received_at)
       values ($1, 'Hollis Pruitt', 'hollis@example.com', '865-555-0310',
               'Furnace quit and the house is getting cold.', $2)
       returning id`,
      [tenant.id, receivedAt],
    );
    return rows[0]!.id;
  });

  return { tenantId: tenant.id, leadId };
}

function makeJob(tenantId: string, leadId: string): Job<{ leadId: string }> {
  return {
    id: '00000000-0000-0000-0000-000000000042',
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

/** Captures what the prompt builder was handed, which is what we assert on. */
function run(
  tenantId: string,
  leadId: string,
  send: ReturnType<typeof recorder>['send'],
  urgency: LeadDraft['urgency'] = 'urgent',
) {
  const seen: DraftInput[] = [];
  return withTenant(tenantId, (db) =>
    createAnswerLead({
      draft: async (input) => {
        seen.push(input);
        return draftFor(urgency);
      },
      send,
      intakeLink: (t, l) => `https://api.test/i/${t}.${l}`,
    })({ db, job: makeJob(tenantId, leadId) as never, log: logger } as never),
  ).then(() => seen[0]!);
}

afterAll(async () => {
  for (const id of tenants) await dropTestTenant(id);
});

describe('a lead that arrives out of hours', () => {
  // The guide's acceptance case, exactly.
  it('9pm on a Saturday gets the after-hours treatment', async () => {
    const { tenantId, leadId } = await scenario(new Date('2026-08-23T01:00:00Z'));
    const { send } = recorder();

    const input = await run(tenantId, leadId, send);

    expect(input.afterHours).not.toBeNull();
    // Sunday is closed, so the honest answer is Monday - not "tomorrow".
    expect(input.afterHours!.when).toBe('Monday morning');
    expect(input.afterHours!.intakeUrl).toContain('/i/');

    const [lead] = await sql<{ after_hours: boolean }>(
      `select after_hours from leads where id = $1`, [leadId]);
    expect(lead!.after_hours).toBe(true);
  });

  it('10am on a Saturday is normal business hours', async () => {
    const { tenantId, leadId } = await scenario(new Date('2026-08-22T14:00:00Z'));
    const { send } = recorder();

    const input = await run(tenantId, leadId, send);

    expect(input.afterHours ?? null).toBeNull();
    const [lead] = await sql<{ after_hours: boolean }>(
      `select after_hours from leads where id = $1`, [leadId]);
    expect(lead!.after_hours).toBe(false);
  });

  it('treats a holiday as closed even in the middle of a working day', async () => {
    const { tenantId, leadId } = await scenario(new Date('2026-12-25T15:00:00Z'), {
      holidays: ['2026-12-25'],
    });
    const { send } = recorder();

    const input = await run(tenantId, leadId, send);
    expect(input.afterHours).not.toBeNull();
  });

  it('prefers the owner own words over the computed phrase', async () => {
    const { tenantId, leadId } = await scenario(new Date('2026-08-23T01:00:00Z'), {
      promise: 'we start returning calls at first light',
    });
    const { send } = recorder();

    const input = await run(tenantId, leadId, send);
    expect(input.afterHours!.promise).toBe('we start returning calls at first light');
  });

  it('takes the ordinary daytime path when after-hours handling is switched off', async () => {
    const { tenantId, leadId } = await scenario(new Date('2026-08-23T01:00:00Z'), {
      afterHoursEnabled: false,
    });
    const { send } = recorder();

    const input = await run(tenantId, leadId, send);
    expect(input.afterHours ?? null).toBeNull();

    const [lead] = await sql<{ after_hours: boolean }>(
      `select after_hours from leads where id = $1`, [leadId]);
    expect(lead!.after_hours).toBe(false);
  });

  // The reply still has to survive the phase 04 guardrails. "Monday morning"
  // must not read as a clock time or an appointment promise, or every
  // after-hours reply would be withheld.
  it('sends the reply rather than tripping a guardrail on the opening time', async () => {
    const { tenantId, leadId } = await scenario(new Date('2026-08-23T01:00:00Z'));
    const { sent, send } = recorder();

    await run(tenantId, leadId, send);

    const toCustomer = sent.find((s) => s.to === 'hollis@example.com');
    expect(toCustomer).toBeTruthy();
    const [lead] = await sql<{ ai_status: string }>(
      `select ai_status from leads where id = $1`, [leadId]);
    expect(lead!.ai_status).toBe('replied');
  });
});

describe('an emergency', () => {
  it('sends a separate [URGENT] alert to the owner', async () => {
    const { tenantId, leadId } = await scenario(new Date('2026-08-23T01:00:00Z'));
    const { sent, send } = recorder();

    await run(tenantId, leadId, send, 'emergency');

    const urgent = sent.find((s) => s.subject.startsWith('[URGENT]'));
    expect(urgent).toBeTruthy();
    expect(urgent!.to).toEqual([OWNER]);
    // Everything he needs to act from a phone, without opening anything else.
    expect(urgent!.text).toContain('865-555-0310');
    expect(urgent!.text).toContain('Furnace quit');
    expect(urgent!.text).toContain('No heat when the outdoor temperature is below 40F');

    // And the customer still gets their reply.
    expect(sent.some((s) => s.to === 'hollis@example.com')).toBe(true);

    const [lead] = await sql<{ urgent_alert_sent_at: Date | null }>(
      `select urgent_alert_sent_at from leads where id = $1`, [leadId]);
    expect(lead!.urgent_alert_sent_at).not.toBeNull();
  });

  // Regardless of hour is the rule. A 10am emergency is still an emergency.
  it('alerts during business hours too', async () => {
    const { tenantId, leadId } = await scenario(new Date('2026-08-24T14:00:00Z'));
    const { sent, send } = recorder();

    await run(tenantId, leadId, send, 'emergency');
    expect(sent.some((s) => s.subject.startsWith('[URGENT]'))).toBe(true);
  });

  it('does not alert for an ordinary urgent lead', async () => {
    const { tenantId, leadId } = await scenario(new Date('2026-08-24T14:00:00Z'));
    const { sent, send } = recorder();

    await run(tenantId, leadId, send, 'urgent');
    expect(sent.some((s) => s.subject.startsWith('[URGENT]'))).toBe(false);
  });

  it('does not alert when the profile defines no emergency criteria', async () => {
    const tenant = await createTestTenant('noemerg');
    tenants.push(tenant.id);
    const leadId = await withAdmin(async (db) => {
      await db.query(
        `insert into business_profiles (tenant_id, timezone, business_hours, owner_emails,
                                        emergency_criteria)
         values ($1, $2, $3::jsonb, $4::jsonb, '[]'::jsonb)`,
        [tenant.id, TZ, JSON.stringify(HOURS), JSON.stringify([OWNER])],
      );
      const { rows } = await db.query<{ id: string }>(
        `insert into leads (tenant_id, name, email, message, received_at)
         values ($1, 'X', 'x@example.com', 'no heat', now()) returning id`,
        [tenant.id],
      );
      return rows[0]!.id;
    });

    const { sent, send } = recorder();
    await run(tenant.id, leadId, send, 'emergency');
    expect(sent.some((s) => s.subject.startsWith('[URGENT]'))).toBe(false);
  });
});
