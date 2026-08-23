import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildServer } from '../src/server.js';
import { withAdmin, sql } from '../../shared/src/db.js';
import { signToken } from '../../shared/src/tokens.js';
import { INTAKE_STEPS } from '../src/views/intake-page.js';
import { createTestTenant, dropTestTenant } from '../../tests/helpers.js';

let app: FastifyInstance;
let tenantId: string;
let leadId: string;
let otherTenantId: string;
let otherLeadId: string;

const get = (token: string, query = '') =>
  app.inject({ method: 'GET', url: `/i/${token}${query}` }) as unknown as Promise<LightMyRequestResponse>;

const post = (token: string, payload: Record<string, string>) =>
  app.inject({
    method: 'POST',
    url: `/i/${token}`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(payload).toString(),
  }) as unknown as Promise<LightMyRequestResponse>;

const leadRow = (id: string) =>
  sql<{
    service_address: string | null;
    equipment: { description?: string } | null;
    intake_notes: string | null;
    callback_window: string | null;
    intake_started_at: Date | null;
    intake_completed_at: Date | null;
  }>(
    `select service_address, equipment, intake_notes, callback_window,
            intake_started_at, intake_completed_at
       from leads where id = $1`,
    [id],
  ).then((rows) => rows[0]!);

async function makeLead(tenant: string, name: string): Promise<string> {
  return withAdmin(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      `insert into leads (tenant_id, name, email, message)
       values ($1, $2, 'hollis@example.com', 'Furnace quit') returning id`,
      [tenant, name],
    );
    return rows[0]!.id;
  });
}

const stepIndex = (key: string) => INTAKE_STEPS.findIndex((s) => s.key === key);

describe('the after-hours intake page', () => {
  beforeAll(async () => {
    app = await buildServer();
    tenantId = (await createTestTenant('intake')).id;
    otherTenantId = (await createTestTenant('intake-other')).id;

    await withAdmin(async (db) => {
      for (const id of [tenantId, otherTenantId]) {
        await db.query(
          `insert into business_profiles (tenant_id, timezone, owner_emails)
           values ($1, 'America/New_York', '["owner@example.com"]'::jsonb)`,
          [id],
        );
      }
    });

    leadId = await makeLead(tenantId, 'Hollis Pruitt');
    otherLeadId = await makeLead(otherTenantId, 'Someone Elses Customer');
  });

  afterAll(async () => {
    await app.close();
    await dropTestTenant(tenantId);
    await dropTestTenant(otherTenantId);
  });

  beforeEach(async () => {
    await withAdmin((db) =>
      db.query(
        `update leads set service_address = null, equipment = null, intake_notes = null,
                          callback_window = null, photos = '[]'::jsonb,
                          intake_started_at = null, intake_completed_at = null
          where id = any($1)`,
        [[leadId, otherLeadId]],
      ),
    );
  });

  const token = () => signToken('intake', tenantId, leadId);

  it('opens on the first question with no login', async () => {
    const res = await get(token());

    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.body).toContain(INTAKE_STEPS[0]!.question);
    // Their name greets them at the end, not on every question.
    expect(res.body).not.toContain('Thanks,');
  });

  // "Started but did not finish" is a thing the Monday report counts, so it
  // has to be recorded the moment they open it.
  it('records that they opened it', async () => {
    await get(token());
    expect((await leadRow(leadId)).intake_started_at).not.toBeNull();
  });

  // The reason the page exists in this shape: someone who gives up after two
  // questions has still told us two useful things.
  it('saves each answer as it is given, not at the end', async () => {
    await post(token(), {
      step: String(stepIndex('service_address')),
      action: 'next',
      value: '1420 Kingston Pike, Knoxville',
    });

    const partial = await leadRow(leadId);
    expect(partial.service_address).toBe('1420 Kingston Pike, Knoxville');
    // Abandoned here - and that is still a useful lead.
    expect(partial.intake_completed_at).toBeNull();
  });

  it('stores every kind of answer in its own column', async () => {
    await post(token(), { step: String(stepIndex('service_address')), action: 'next', value: '12 Elm St' });
    await post(token(), { step: String(stepIndex('equipment')), action: 'next', value: 'Carrier, 12 years' });
    await post(token(), { step: String(stepIndex('intake_notes')), action: 'next', value: 'Grinding then stopped' });
    await post(token(), {
      step: String(stepIndex('callback_window')), action: 'next', value: 'First thing in the morning',
    });

    const row = await leadRow(leadId);
    expect(row.service_address).toBe('12 Elm St');
    expect(row.equipment?.description).toBe('Carrier, 12 years');
    expect(row.intake_notes).toBe('Grinding then stopped');
    expect(row.callback_window).toBe('First thing in the morning');
  });

  // A refresh on a bad connection must not re-run the write.
  it('redirects after each answer rather than rendering the result', async () => {
    const res = await post(token(), {
      step: String(stepIndex('service_address')), action: 'next', value: '12 Elm St',
    });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toContain(`step=${stepIndex('service_address') + 1}`);
  });

  it('marks it complete on the last question', async () => {
    const last = INTAKE_STEPS.length - 1;
    const res = await post(token(), { step: String(last), action: 'next', value: 'Any time — just call' });

    expect(res.headers.location).toContain('done=1');
    expect((await leadRow(leadId)).intake_completed_at).not.toBeNull();
  });

  it('lets them skip a question without storing anything', async () => {
    await post(token(), {
      step: String(stepIndex('service_address')), action: 'skip', value: 'ignored',
    });
    expect((await leadRow(leadId)).service_address).toBeNull();
  });

  it('resumes at the first unanswered question', async () => {
    await post(token(), {
      step: String(stepIndex('service_address')), action: 'next', value: '12 Elm St',
    });
    const res = await get(token());
    expect(res.body).toContain(INTAKE_STEPS[stepIndex('service_address') + 1]!.question);
  });

  it('shows a thank-you at the end, with what they told us', async () => {
    await post(token(), { step: String(stepIndex('service_address')), action: 'next', value: '12 Elm St' });
    const res = await get(token(), '?done=1');

    expect(res.body).toContain('Thanks');
    expect(res.body).toContain('12 Elm St');
    expect(res.body).toContain('You can close this page');
  });

  it('explains an expired link instead of dead-ending', async () => {
    const stale = signToken('intake', tenantId, leadId, {
      now: new Date(Date.now() - 20 * 86_400_000),
    });
    const res = await get(stale);

    expect(res.statusCode).toBe(410);
    expect(res.body).toContain('expired');
  });

  // A report link must not open the intake page, and vice versa.
  it('refuses a token minted for something else', async () => {
    const leadLinkToken = signToken('lead', tenantId, leadId);
    expect((await get(leadLinkToken)).statusCode).toBe(404);
  });

  it('cannot reach another tenant lead', async () => {
    const crossed = signToken('intake', tenantId, otherLeadId);

    expect((await get(crossed)).statusCode).toBe(404);
    await post(crossed, { step: '0', action: 'next', value: 'hacked' });
    expect((await leadRow(otherLeadId)).service_address).toBeNull();
  });

  it('keeps the page out of search engines and referrer headers', async () => {
    const res = await get(token());
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-robots-tag']).toContain('noindex');
  });
});
