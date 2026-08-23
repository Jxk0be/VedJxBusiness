import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { createHmac } from 'node:crypto';
import { buildServer } from '../src/server.js';
import { withAdmin, sql } from '../../shared/src/db.js';
import { createTestTenant, dropTestTenant } from '../../tests/helpers.js';

const OWNER = 'joe@joesheating.example';
const CUSTOMER = 'dana@example.com';

let app: FastifyInstance;
let tenantId: string;
let bcc: string;

/**
 * Provided by tests/setup.ts so these always run, secret in .env or not.
 * Mirrors the route's own resolution: inbound secret first, delivery second.
 */
const SECRET =
  process.env.RESEND_INBOUND_WEBHOOK_SECRET || process.env.RESEND_WEBHOOK_SECRET || '';

function signed(body: unknown): {
  payload: string;
  headers: Record<string, string>;
} {
  const payload = JSON.stringify(body);
  const id = 'msg_test';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(SECRET.replace(/^whsec_/, ''), 'base64');
  const signature = createHmac('sha256', key)
    .update(`${id}.${timestamp}.${payload}`)
    .digest('base64');
  return {
    payload,
    headers: {
      'content-type': 'application/json',
      'svix-id': id,
      'svix-timestamp': timestamp,
      'svix-signature': `v1,${signature}`,
    },
  };
}

const post = (body: unknown): Promise<LightMyRequestResponse> => {
  const { payload, headers } = signed(body);
  return app.inject({
    method: 'POST',
    url: '/webhooks/resend/inbound',
    headers,
    payload,
  }) as unknown as Promise<LightMyRequestResponse>;
};

const received = (over: Record<string, unknown> = {}) => ({
  type: 'email.received',
  data: {
    email_id: 'email_' + Math.random().toString(36).slice(2, 10),
    from: `Joe <${OWNER}>`,
    to: [CUSTOMER],
    cc: [],
    bcc: [bcc],
    received_for: [bcc],
    message_id: '<orig@mail.example.com>',
    subject: 'Your furnace estimate',
    attachments: [],
    ...over,
  },
});

describe('inbound estimate webhook', () => {
  beforeAll(async () => {
    app = await buildServer();
    tenantId = (await createTestTenant('inbound')).id;
    bcc = `inbound-${Math.random().toString(36).slice(2, 10)}@quotes.example.com`;

    await withAdmin(async (db) => {
      await db.query(`update tenants set inbound_address = $2 where id = $1`, [tenantId, bcc]);
      await db.query(
        `insert into business_profiles (tenant_id, timezone, owner_emails)
         values ($1, 'America/New_York', $2::jsonb)`,
        [tenantId, JSON.stringify([OWNER])],
      );
    });
  });

  afterAll(async () => {
    await app.close();
    await dropTestTenant(tenantId);
  });

  it('accepts an estimate from the owner and queues extraction', async () => {
    const body = received();
    const res = await post(body);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    const [job] = await sql<{ type: string; payload: { emailId: string } }>(
      `select type, payload from jobs where tenant_id = $1 and type = 'ingest_quote'`,
      [tenantId],
    );
    expect(job!.payload.emailId).toBe(body.data.email_id);

    const [row] = await sql<{ outcome: string }>(
      `select outcome from inbound_emails where provider_id = $1`,
      [body.data.email_id],
    );
    expect(row!.outcome).toBe('accepted');
  });

  // The security boundary of the whole phase. The address is public — anyone
  // who sees a BCC header learns it — so without this check a stranger could
  // inject a fake estimate and have follow-ups go out over the owner's name.
  it('drops mail from a sender not on the allowlist', async () => {
    const body = received({ from: 'someone-else@spammer.example' });
    const res = await post(body);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ignored: 'sender_not_allowed' });

    const jobs = await sql(
      `select id from jobs where tenant_id = $1 and type = 'ingest_quote'
        and payload->>'emailId' = $2`,
      [tenantId, body.data.email_id],
    );
    expect(jobs).toHaveLength(0);

    const [row] = await sql<{ outcome: string }>(
      `select outcome from inbound_emails where provider_id = $1`,
      [body.data.email_id],
    );
    expect(row!.outcome).toBe('sender_not_allowed');

    const [event] = await sql<{ type: string }>(
      `select type from events where tenant_id = $1 and type = 'inbound.rejected'`,
      [tenantId],
    );
    expect(event!.type).toBe('inbound.rejected');
  });

  it('matches the owner even when the From carries a display name', async () => {
    const res = await post(received({ from: `"Joe's Heating" <${OWNER.toUpperCase()}>` }));
    expect(res.json()).toEqual({ ok: true });
  });

  // On a BCC the recipient is never in `to` — `to` is the customer. Matching on
  // the wrong field would silently ingest nothing at all.
  it('resolves the tenant from received_for, not to', async () => {
    const body = received({ to: [CUSTOMER], bcc: [], received_for: [bcc] });
    expect((await post(body)).json()).toEqual({ ok: true });
  });

  it('ignores mail for an address we do not know', async () => {
    const body = received({ received_for: ['nobody@quotes.example.com'], bcc: [] });
    const res = await post(body);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ignored: 'unknown_address' });

    const [row] = await sql<{ outcome: string; tenant_id: string | null }>(
      `select outcome, tenant_id from inbound_emails where provider_id = $1`,
      [body.data.email_id],
    );
    expect(row!.outcome).toBe('unknown_address');
    expect(row!.tenant_id).toBeNull();
  });

  it('ignores event types that are not a received email', async () => {
    const res = await post({ type: 'email.delivered', data: { email_id: 'x' } });
    expect(res.json()).toMatchObject({ ignored: 'email.delivered' });
  });

  it('rejects a forged signature', async () => {
    const { payload, headers } = signed(received());
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/resend/inbound',
      headers: { ...headers, 'svix-signature': 'v1,' + Buffer.from('nope').toString('base64') },
      payload,
    });
    expect(res.statusCode).toBe(401);
  });

});
