import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildServer } from '../src/server.js';
import { resetLimits } from '../src/lib/rate-limit.js';
import { parseAmountToCents } from '../src/routes/lead-link.js';
import { withAdmin, sql } from '../../shared/src/db.js';
import { signToken } from '../../shared/src/tokens.js';
import { createTestTenant, dropTestTenant } from '../../tests/helpers.js';

let app: FastifyInstance;
let tenantId: string;
let otherTenantId: string;
let leadId: string;
let otherLeadId: string;

const get = (token: string) =>
  app.inject({ method: 'GET', url: `/r/${token}` }) as unknown as Promise<LightMyRequestResponse>;

const post = (token: string, payload: Record<string, string>) =>
  app.inject({
    method: 'POST',
    url: `/r/${token}`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(payload).toString(),
  }) as unknown as Promise<LightMyRequestResponse>;

const leadRow = (id: string) =>
  sql<{ status: string; est_value_cents: number | null; outcome_source: string | null }>(
    `select status, est_value_cents, outcome_source from leads where id = $1`,
    [id],
  ).then((rows) => rows[0]!);

async function makeLead(tenant: string, name: string): Promise<string> {
  return withAdmin(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      `insert into leads (tenant_id, name, email, phone, message, service_type, urgency,
                          status, first_response_at)
       values ($1, $2, 'dana@example.com', '865-555-0117',
               'Upstairs AC is blowing warm air.', 'AC repair', 'emergency', 'new', now())
       returning id`,
      [tenant, name],
    );
    return rows[0]!.id;
  });
}

describe('the passwordless lead page', () => {
  beforeAll(async () => {
    app = await buildServer();

    tenantId = (await createTestTenant('leadlink')).id;
    otherTenantId = (await createTestTenant('leadlink-other')).id;

    await withAdmin(async (db) => {
      for (const id of [tenantId, otherTenantId]) {
        await db.query(
          `insert into business_profiles (tenant_id, timezone, owner_emails)
           values ($1, 'America/New_York', '["owner@example.com"]'::jsonb)`,
          [id],
        );
      }
    });

    leadId = await makeLead(tenantId, 'Dana Whitfield');
    otherLeadId = await makeLead(otherTenantId, 'Someone Elses Customer');
  });

  afterAll(async () => {
    await app.close();
    await dropTestTenant(tenantId);
    await dropTestTenant(otherTenantId);
  });

  // Each test starts from a lead nobody has touched, so an assertion about
  // "nothing was stored" cannot be satisfied by the previous test's leftovers.
  beforeEach(async () => {
    resetLimits();
    await withAdmin((db) =>
      db.query(
        `update leads set status = 'new', est_value_cents = null,
                          outcome_marked_at = null, outcome_source = null
          where id = any($1)`,
        [[leadId, otherLeadId]],
      ),
    );
  });

  const token = () => signToken('lead', tenantId, leadId);

  it('opens the lead with no login and no cookie', async () => {
    const res = await get(token());

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.body).toContain('Dana Whitfield');
    expect(res.body).toContain('Upstairs AC is blowing warm air.');
    expect(res.body).toContain('tel:8655550117');
  });

  it('keeps the page out of search engines and referrer headers', async () => {
    const res = await get(token());
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-robots-tag']).toContain('noindex');
  });

  // Mail gateways and link scanners fetch every URL in a message before a human
  // sees it. A mutating GET would have every lead marked won by Monday lunch.
  it('never changes anything on a GET', async () => {
    await get(token());
    await get(token());
    const lead = await leadRow(leadId);
    expect(lead.status).toBe('new');
    expect(lead.outcome_source).toBeNull();
  });

  it('marks a lead won in one tap, then asks what it was worth', async () => {
    const res = await post(token(), { outcome: 'won' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Marked won');
    expect(res.body).toContain('What was the job worth?');

    const lead = await leadRow(leadId);
    expect(lead.status).toBe('won');
    expect(lead.outcome_source).toBe('owner_link');
    // The value is asked for after the tap and is never required.
    expect(lead.est_value_cents).toBeNull();
  });

  it('accepts a job value the way a person would type it', async () => {
    await post(token(), { outcome: 'won' });
    const res = await post(token(), { action: 'value', amount: '$12,400.50' });

    expect(res.body).toContain('running total');
    expect((await leadRow(leadId)).est_value_cents).toBe(1_240_050);
  });

  it('asks again rather than storing a value it could not read', async () => {
    await post(token(), { outcome: 'won' });
    const res = await post(token(), { action: 'value', amount: 'about ten grand' });

    expect(res.body).toContain('Enter the job value in dollars');
    expect((await leadRow(leadId)).est_value_cents).toBeNull();
  });

  it('marks lost and still-working too', async () => {
    await post(token(), { outcome: 'lost' });
    expect((await leadRow(leadId)).status).toBe('lost');

    await post(token(), { outcome: 'contacted' });
    expect((await leadRow(leadId)).status).toBe('contacted');
  });

  it('explains an expired link instead of showing a dead end', async () => {
    const stale = signToken('lead', tenantId, leadId, {
      now: new Date(Date.now() - 31 * 86_400_000),
    });
    const res = await get(stale);

    expect(res.statusCode).toBe(410);
    expect(res.body).toContain('expired');
    expect(res.body).not.toContain('Dana Whitfield');
  });

  it('refuses a tampered token', async () => {
    const [body, signature] = token().split('.') as [string, string];
    const forged = Buffer.from(body, 'base64url');
    Buffer.from(otherLeadId.replace(/-/g, ''), 'hex').copy(forged, 18);

    const res = await get(`${forged.toString('base64url')}.${signature}`);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('Someone Elses Customer');
  });

  // The token names the tenant the query runs as, so RLS — not a WHERE clause —
  // is what stops one business's link reaching another's leads.
  it('cannot reach another tenant, even with a validly signed token', async () => {
    const crossed = signToken('lead', tenantId, otherLeadId);

    const res = await get(crossed);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('Someone Elses Customer');

    await post(crossed, { outcome: 'won' });
    expect((await leadRow(otherLeadId)).status).toBe('new');
  });

  it('does not 414 on a signed token in the path', async () => {
    // Fastify caps path params at 100 characters by default; the token is longer.
    expect(token().length).toBeGreaterThan(90);
    expect((await get(token())).statusCode).toBe(200);
  });
});

describe('job value parsing', () => {
  it('reads the shapes an owner actually types', () => {
    expect(parseAmountToCents('12400')).toBe(1_240_000);
    expect(parseAmountToCents('12,400')).toBe(1_240_000);
    expect(parseAmountToCents('$12,400.50')).toBe(1_240_050);
    expect(parseAmountToCents(' 845 ')).toBe(84_500);
  });

  it('refuses anything that would poison the renewal number', () => {
    expect(parseAmountToCents('')).toBeNull();
    expect(parseAmountToCents('ten grand')).toBeNull();
    expect(parseAmountToCents('-500')).toBeNull();
    expect(parseAmountToCents('0')).toBeNull();
    // A slipped keypress that would otherwise claim a $99m job.
    expect(parseAmountToCents('99000000')).toBeNull();
  });
});
