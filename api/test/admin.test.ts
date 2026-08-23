import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/server.js';
import { sql, withAdmin } from '../../shared/src/db.js';
import { env } from '../../shared/src/env.js';
import { createTestTenant, dropTestTenant } from '../../tests/helpers.js';

let app: FastifyInstance;
let tenantId: string;
let leadId: string;

const TOKEN = process.env.ADMIN_TOKEN!;

const get = (url: string, token: string | null = TOKEN) =>
  app.inject({
    method: 'GET',
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const send = (method: 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown) =>
  app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${TOKEN}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

describe('the ops API', () => {
  beforeAll(async () => {
    app = await buildServer();
    tenantId = (await createTestTenant('admin')).id;
    await withAdmin(async (db) => {
      await db.query(
        `insert into business_profiles (tenant_id, owner_emails)
         values ($1, '["owner@example.test"]'::jsonb)
         on conflict (tenant_id) do nothing`,
        [tenantId],
      );
      const { rows } = await db.query<{ id: string }>(
        `insert into leads (tenant_id, source, name, email, message, received_at,
                            first_response_at, ai_status, service_type, urgency)
         values ($1, 'web_form', 'Dana Whitfield', 'dana@example.test',
                 'Upstairs AC is blowing warm air.', now(), now(), 'replied', 'AC repair', 'urgent')
         returning id`,
        [tenantId],
      );
      leadId = rows[0]!.id;
    });
  });

  afterAll(async () => {
    await app.close();
    await dropTestTenant(tenantId);
  });

  // -------------------------------------------------------------------------

  it('says why it is disabled instead of 404ing when there is no token', async () => {
    // The failure this prevents: an API process that booted before ADMIN_TOKEN
    // existed registers no /admin routes, and the dashboard shows
    // "Route GET:/admin/tenants not found" — which reads like a missing
    // feature rather than a stale process.
    const original = env.ADMIN_TOKEN;
    (env as { ADMIN_TOKEN?: string }).ADMIN_TOKEN = undefined;
    const disabled = await buildServer();
    try {
      const res = await disabled.inject({ method: 'GET', url: '/admin/tenants' });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ error: 'admin_disabled' });
      expect((res.json() as { message: string }).message).toContain('restart');
    } finally {
      await disabled.close();
      (env as { ADMIN_TOKEN?: string }).ADMIN_TOKEN = original;
    }
  });

  it('answers 401 without a token, and with the wrong one', async () => {
    expect((await get('/admin/tenants', null)).statusCode).toBe(401);
    expect((await get('/admin/tenants', 'not-the-token')).statusCode).toBe(401);
    // Same length as the real token: the compare must not be a length check.
    expect((await get('/admin/tenants', 'x'.repeat(TOKEN.length))).statusCode).toBe(401);
  });

  it('lists every client with the numbers that decide who needs attention', async () => {
    const res = await get('/admin/tenants');
    expect(res.statusCode).toBe(200);

    const body = res.json() as {
      tenants: { id: string; leads: number; bounceRate: number; approvedAt: string | null }[];
      totals: { unconfigured: number };
    };
    const mine = body.tenants.find((t) => t.id === tenantId);
    expect(mine).toBeDefined();
    expect(mine!.leads).toBe(1);
    expect(mine!.bounceRate).toBe(0);
    // Nothing has been approved or verified for this one yet.
    expect(mine!.approvedAt).toBeNull();
    expect(body.totals.unconfigured).toBeGreaterThan(0);
  });

  it('returns one client with its checklist, leads and snippet', async () => {
    const res = await get(`/admin/tenants/${tenantId}`);
    expect(res.statusCode).toBe(200);

    const body = res.json() as {
      checklist: { key: string; done: boolean }[];
      leads: { id: string }[];
      snippet: string;
    };
    expect(body.checklist).toHaveLength(5);
    expect(body.leads[0]!.id).toBe(leadId);
    expect(body.snippet).toContain('data-site-key=');
  });

  it('flips the switches, including the pause that stops all mail', async () => {
    const off = await send('PATCH', `/admin/tenants/${tenantId}`, {
      ai_replies_enabled: false,
      follow_ups_enabled: false,
      paused: true,
    });
    expect(off.statusCode).toBe(200);

    const [profile] = await sql<{ ai_replies_enabled: boolean; follow_ups_enabled: boolean }>(
      'select ai_replies_enabled, follow_ups_enabled from business_profiles where tenant_id = $1',
      [tenantId],
    );
    expect(profile!.ai_replies_enabled).toBe(false);
    expect(profile!.follow_ups_enabled).toBe(false);

    const [tenant] = await sql<{ status: string }>('select status from tenants where id = $1', [
      tenantId,
    ]);
    expect(tenant!.status).toBe('paused');

    // And back again.
    await send('PATCH', `/admin/tenants/${tenantId}`, {
      ai_replies_enabled: true,
      follow_ups_enabled: true,
      paused: false,
    });
    const [after] = await sql<{ status: string }>('select status from tenants where id = $1', [
      tenantId,
    ]);
    expect(after!.status).toBe('active');
  });

  it('rejects a toggle payload that is not a toggle', async () => {
    const res = await send('PATCH', `/admin/tenants/${tenantId}`, { paused: 'yes please' });
    expect(res.statusCode).toBe(400);
  });

  it('will not reactivate a cancelled client with a toggle', async () => {
    await withAdmin((db) =>
      db.query(`update tenants set status = 'cancelled' where id = $1`, [tenantId]),
    );
    await send('PATCH', `/admin/tenants/${tenantId}`, { paused: false });

    const [tenant] = await sql<{ status: string }>('select status from tenants where id = $1', [
      tenantId,
    ]);
    expect(tenant!.status).toBe('cancelled');

    await withAdmin((db) =>
      db.query(`update tenants set status = 'active' where id = $1`, [tenantId]),
    );
  });

  it('shows the whole trace of one lead', async () => {
    const res = await get(`/admin/leads/${leadId}`);
    expect(res.statusCode).toBe(200);

    const body = res.json() as {
      lead: { id: string; service_type: string; tenant_name: string };
      messages: unknown[];
      events: unknown[];
      jobs: unknown[];
      guardrail: unknown;
    };
    expect(body.lead.id).toBe(leadId);
    expect(body.lead.service_type).toBe('AC repair');
    expect(body.lead.tenant_name).toContain('Test admin');
    expect(body.guardrail).toBeNull();
  });

  it('clears the guards a regenerate has to get past, then queues the job', async () => {
    // A message with the answer_lead idempotency key already claimed, as a
    // real answered lead would have.
    await withAdmin((db) =>
      db.query(
        `insert into messages (tenant_id, lead_id, direction, channel, subject, body,
                               idempotency_key, delivery_status, recipients)
         values ($1, $2, 'outbound', 'email', 'Thanks for contacting us', 'Body here',
                 'some-claimed-key', 'delivered', '{"to":["dana@example.test"]}'::jsonb)`,
        [tenantId, leadId],
      ),
    );

    const res = await send('POST', `/admin/leads/${leadId}/regenerate`);
    expect(res.statusCode).toBe(200);

    const [lead] = await sql<{ first_response_at: Date | null; ai_status: string }>(
      'select first_response_at, ai_status from leads where id = $1',
      [leadId],
    );
    // Both guards released: the handler returns early on first_response_at,
    // and sendEmail refuses a second send under a claimed key.
    expect(lead!.first_response_at).toBeNull();
    expect(lead!.ai_status).toBe('pending');

    const [message] = await sql<{ idempotency_key: string | null }>(
      'select idempotency_key from messages where lead_id = $1',
      [leadId],
    );
    expect(message!.idempotency_key).toBeNull();

    const [job] = await sql<{ type: string; payload: { leadId: string } }>(
      `select type, payload from jobs
        where tenant_id = $1 and type = 'answer_lead'
        order by created_at desc limit 1`,
      [tenantId],
    );
    expect(job!.payload.leadId).toBe(leadId);

    // Do not leave a real job for a running worker to pick up and email from.
    await withAdmin((db) =>
      db.query(`delete from jobs where tenant_id = $1 and type = 'answer_lead'`, [tenantId]),
    );
  });

  it('404s on a lead that does not exist and 400s on a malformed id', async () => {
    expect((await get('/admin/leads/not-a-uuid')).statusCode).toBe(400);
    expect(
      (await get('/admin/leads/00000000-0000-4000-8000-000000000000')).statusCode,
    ).toBe(404);
  });

  it('lists failed jobs and puts one back on the queue', async () => {
    const jobId = await withAdmin(async (db) => {
      const { rows } = await db.query<{ id: string }>(
        `insert into jobs (tenant_id, type, payload, status, attempts, last_error)
         values ($1, 'noop', '{}'::jsonb, 'failed', 5, 'exploded')
         returning id`,
        [tenantId],
      );
      return rows[0]!.id;
    });

    const list = await get('/admin/jobs/failed');
    const jobs = (list.json() as { jobs: { id: string }[] }).jobs;
    expect(jobs.some((j) => j.id === jobId)).toBe(true);

    const retry = await send('POST', `/admin/jobs/${jobId}/retry`);
    expect(retry.statusCode).toBe(200);

    const [job] = await sql<{ status: string; attempts: number }>(
      'select status, attempts from jobs where id = $1',
      [jobId],
    );
    expect(job!.status).toBe('pending');
    expect(job!.attempts).toBe(0);

    await withAdmin((db) => db.query('delete from jobs where id = $1', [jobId]));
  });
});
