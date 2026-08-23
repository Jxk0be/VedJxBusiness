import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestTenant, dropTestTenant } from './helpers.js';
import { withAdmin, sql } from '../shared/src/db.js';
import {
  sendEmail,
  fromAddress,
  replyAddress,
  idempotencyKeyFor,
  DomainNotVerifiedError,
  TenantPausedError,
  type SendContext,
} from '../shared/src/email.js';
import { bounceStats, enforceBounceThreshold } from '../shared/src/deliverability.js';

const ctx: SendContext = {
  businessName: 'Volunteer Heating & Air',
  domain: 'volunteerheatair.example',
  ownerEmails: ['owner@volunteerheatair.example'],
};

describe('addressing', () => {
  it('sends as the business, from the business domain', () => {
    expect(fromAddress(ctx)).toBe('"Volunteer Heating & Air" <noreply@volunteerheatair.example>');
  });

  it('strips quotes from a display name so the header cannot be broken', () => {
    const evil = { ...ctx, businessName: 'Bob "The Guy" Smith' };
    expect(fromAddress(evil)).toBe('"Bob The Guy Smith" <noreply@volunteerheatair.example>');
  });

  // Both branches asserted explicitly rather than through ambient env, because
  // getting this wrong bounces a real customer's reply rather than failing a
  // test: the tracked address needs an MX record on INBOUND_DOMAIN, and no
  // amount of webhook configuration proves one exists.
  it('uses the tracked per-lead address only once inbound replies are enabled', () => {
    expect(replyAddress(ctx, 'abc123', { inboundEnabled: true })).toBe(
      'reply+abc123@inbound.frontedesk.com',
    );
  });

  it('falls back to the owner inbox while inbound replies are off', () => {
    expect(replyAddress(ctx, 'abc123', { inboundEnabled: false })).toBe(
      'owner@volunteerheatair.example',
    );
  });

  it('falls back to the owner inbox when there is no lead token to track', () => {
    expect(replyAddress(ctx, undefined, { inboundEnabled: true })).toBe(
      'owner@volunteerheatair.example',
    );
  });

  // The default must be off. A tracked address that silently turns itself on
  // because some unrelated secret got set is how a customer's reply vanishes.
  it('is off by default', () => {
    expect(replyAddress(ctx, 'abc123')).toBe('owner@volunteerheatair.example');
  });

  it('never points a reply at a domain with no mailbox behind it', () => {
    const noOwner = { ...ctx, ownerEmails: [] };
    expect(replyAddress(noOwner)).toBe('noreply@volunteerheatair.example');
  });

  it('derives a stable idempotency key from its parts', () => {
    expect(idempotencyKeyFor(['answer_lead', 'lead-1'])).toBe(
      idempotencyKeyFor(['answer_lead', 'lead-1']),
    );
    expect(idempotencyKeyFor(['answer_lead', 'lead-1'])).not.toBe(
      idempotencyKeyFor(['answer_lead', 'lead-2']),
    );
  });
});

describe('sendEmail', () => {
  let tenantId: string;

  beforeAll(async () => {
    tenantId = (await createTestTenant('mail')).id;
  });

  afterAll(async () => {
    await dropTestTenant(tenantId);
  });

  it('refuses to send for a tenant with no verified domain', async () => {
    await expect(
      sendEmail({
        tenantId,
        to: 'someone@example.com',
        subject: 'nope',
        html: '<p>nope</p>',
        text: 'nope',
        idempotencyKey: idempotencyKeyFor(['test', 'unverified']),
      }),
    ).rejects.toThrow(DomainNotVerifiedError);
  });

  it('does not write a message row when the domain check fails', async () => {
    const [row] = await sql<{ n: number }>(
      'select count(*)::int as n from messages where tenant_id = $1',
      [tenantId],
    );
    expect(row!.n).toBe(0);
  });

  it('refuses to send for a paused tenant, verified domain or not', async () => {
    await withAdmin((db) =>
      db.query(
        `insert into domains (tenant_id, domain, status, spf_ok, dkim_ok, dmarc_ok, verified_at)
         values ($1, $2, 'verified', true, true, true, now())
         on conflict (tenant_id, domain) do nothing`,
        [tenantId, `paused-${tenantId.slice(0, 8)}.example`],
      ),
    );
    await withAdmin((db) =>
      db.query(`update tenants set status = 'paused' where id = $1`, [tenantId]),
    );

    await expect(
      sendEmail({
        tenantId,
        to: 'someone@example.com',
        subject: 'should not send',
        html: '<p>x</p>',
        text: 'x',
        idempotencyKey: idempotencyKeyFor(['test', 'paused']),
      }),
    ).rejects.toThrow(TenantPausedError);

    await withAdmin((db) =>
      db.query(`update tenants set status = 'active' where id = $1`, [tenantId]),
    );
  });

  it('skips a send whose idempotency key was already claimed', async () => {
    await withAdmin((db) =>
      db.query(
        `insert into domains (tenant_id, domain, status, spf_ok, dkim_ok, dmarc_ok, verified_at)
         values ($1, $2, 'verified', true, true, true, now())`,
        [tenantId, `test-${tenantId.slice(0, 8)}.example`],
      ),
    );

    const key = idempotencyKeyFor(['test', 'already-sent']);
    await withAdmin((db) =>
      db.query(
        `insert into messages (tenant_id, direction, channel, subject, idempotency_key,
                               delivery_status, provider_message_id, sent_at)
         values ($1, 'outbound', 'email', 'first', $2, 'sent', 'prov_1', now())`,
        [tenantId, key],
      ),
    );

    // Reaches the claim, finds it taken, and returns before touching Resend —
    // which is why this passes without an API key configured.
    const result = await sendEmail({
      tenantId,
      to: 'someone@example.com',
      subject: 'second attempt',
      html: '<p>x</p>',
      text: 'x',
      idempotencyKey: key,
    });

    expect(result.skipped).toBe(true);
    expect(result.messageId).toBeNull();

    const [row] = await sql<{ n: number }>(
      `select count(*)::int as n from messages where tenant_id = $1 and idempotency_key = $2`,
      [tenantId, key],
    );
    expect(row!.n).toBe(1);
  });
});

describe('deliverability', () => {
  let tenantId: string;

  beforeAll(async () => {
    tenantId = (await createTestTenant('bounce')).id;
  });

  afterAll(async () => {
    await dropTestTenant(tenantId);
  });

  async function seedMessages(sent: number, bounced: number): Promise<void> {
    await withAdmin(async (db) => {
      for (let i = 0; i < sent; i++) {
        await db.query(
          `insert into messages (tenant_id, direction, channel, subject, delivery_status)
           values ($1, 'outbound', 'email', 'x', $2)`,
          [tenantId, i < bounced ? 'bounced' : 'delivered'],
        );
      }
    });
  }

  it('reports zero rate for a tenant that has sent nothing', async () => {
    const stats = await bounceStats(tenantId);
    expect(stats).toMatchObject({ sent: 0, bounced: 0, rate: 0 });
  });

  it('does not pause on a tiny sample, however bad it looks', async () => {
    await seedMessages(4, 4); // 100% bounce rate, 4 messages
    const stats = await bounceStats(tenantId);
    expect(stats.rate).toBe(1);
    expect(await enforceBounceThreshold(tenantId)).toBe(false);

    const [t] = await sql<{ status: string }>('select status from tenants where id = $1', [tenantId]);
    expect(t!.status).toBe('active');
  });

  it('pauses the tenant once real volume bounces above the threshold', async () => {
    await seedMessages(30, 4); // 34 total, 8 bounced -> ~23%
    expect(await enforceBounceThreshold(tenantId)).toBe(true);

    const [t] = await sql<{ status: string }>('select status from tenants where id = $1', [tenantId]);
    expect(t!.status).toBe('paused');
  });

  it('is idempotent: pausing an already paused tenant is a no-op', async () => {
    expect(await enforceBounceThreshold(tenantId)).toBe(false);
  });
});
