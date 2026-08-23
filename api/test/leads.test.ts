import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildServer } from '../src/server.js';
import { resetLimits } from '../src/lib/rate-limit.js';
import { clearTenantCache } from '../src/plugins/tenant.js';
import { sql } from '../../shared/src/db.js';
import { createTestTenant, dropTestTenant } from '../../tests/helpers.js';

let app: FastifyInstance;
let tenantId: string;
let siteKey: string;

const post = (payload: Record<string, unknown>): Promise<LightMyRequestResponse> =>
  app.inject({ method: 'POST', url: '/v1/leads', payload }) as unknown as Promise<LightMyRequestResponse>;

describe('POST /v1/leads', () => {
  beforeAll(async () => {
    app = await buildServer();
    tenantId = (await createTestTenant('capture')).id;
    const [row] = await sql<{ site_key: string }>('select site_key from tenants where id = $1', [
      tenantId,
    ]);
    siteKey = row!.site_key;
  });

  afterAll(async () => {
    await app.close();
    await dropTestTenant(tenantId);
  });

  beforeEach(() => {
    resetLimits();
    clearTenantCache();
  });

  it('captures a lead and queues the answer job in one transaction', async () => {
    const res = await post({
      siteKey,
      name: 'Dana Whitfield',
      email: 'dana@example.com',
      phone: '865-555-0117',
      message: 'Upstairs AC is blowing warm air.',
      pageUrl: 'https://example.com/contact',
      consentText: 'By submitting this form you agree to be contacted.',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    const [lead] = await sql<{ id: string; name: string; consent_text: string; ip_hash: string }>(
      `select id, name, consent_text, ip_hash from leads where tenant_id = $1`,
      [tenantId],
    );
    expect(lead!.name).toBe('Dana Whitfield');
    expect(lead!.consent_text).toContain('agree to be contacted');
    // The raw IP is never stored, only a salted hash.
    expect(lead!.ip_hash).toMatch(/^[a-f0-9]{32}$/);

    const [job] = await sql<{ type: string; payload: { leadId: string } }>(
      `select type, payload from jobs where tenant_id = $1`,
      [tenantId],
    );
    expect(job!.type).toBe('answer_lead');
    expect(job!.payload.leadId).toBe(lead!.id);
  });

  it('swallows a honeypot submission without writing anything', async () => {
    const before = await countLeads();
    const res = await post({
      siteKey,
      name: 'Spam Bot',
      email: 'bot@example.com',
      message: 'buy cheap things',
      website: 'http://spam.example',
    });

    // 200 on purpose: a bot that thinks it failed comes back with a new shape.
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(await countLeads()).toBe(before);
  });

  it('rejects an unknown site key', async () => {
    const res = await post({ siteKey: 'f'.repeat(36), email: 'x@example.com' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('unknown_site_key');
  });

  it('rejects a submission with neither email nor phone', async () => {
    const res = await post({ siteKey, name: 'No Contact', message: 'call me somehow' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_submission');
    expect(res.json().message).toMatch(/email address or a phone number/i);
  });

  it('rate limits by IP after 5 submissions in a minute', async () => {
    const results: number[] = [];
    for (let i = 0; i < 7; i++) {
      const res = await post({ siteKey, email: `flood${i}@example.com`, message: 'hi' });
      results.push(res.statusCode);
    }
    expect(results.slice(0, 5).every((s) => s === 200)).toBe(true);
    expect(results[5]).toBe(429);
    expect(results[6]).toBe(429);
  });

  it('sends a retry-after header with the 429', async () => {
    for (let i = 0; i < 5; i++) await post({ siteKey, email: `f${i}@example.com` });
    const res = await post({ siteKey, email: 'blocked@example.com' });
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  async function countLeads(): Promise<number> {
    const [row] = await sql<{ n: number }>(
      'select count(*)::int as n from leads where tenant_id = $1',
      [tenantId],
    );
    return row!.n;
  }
});

describe('GET /f.js', () => {
  // Its own instance: the suite above closes its server in afterAll.
  let snippetApp: FastifyInstance;

  beforeAll(async () => {
    snippetApp = await buildServer();
  });

  afterAll(async () => {
    await snippetApp.close();
  });

  it('serves the snippet with a cache header and an etag', async () => {
    const res = await snippetApp.inject({ method: 'GET', url: '/f.js' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/javascript');
    expect(res.headers['cache-control']).toContain('max-age');
    expect(res.headers.etag).toBeTruthy();
    expect(res.body).toContain('data-leadline');
  });

  it('is loadable cross-origin, which every client site depends on', async () => {
    const res = await snippetApp.inject({ method: 'GET', url: '/f.js' });
    // Without this, helmet's same-origin default makes the script tag fail with
    // ERR_BLOCKED_BY_RESPONSE on every domain that is not ours.
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  it('answers 304 when the etag matches', async () => {
    const first = await snippetApp.inject({ method: 'GET', url: '/f.js' });
    const res = await snippetApp.inject({
      method: 'GET',
      url: '/f.js',
      headers: { 'if-none-match': String(first.headers.etag) },
    });
    expect(res.statusCode).toBe(304);
  });

  // The bug this catches: setting the header only on the 200 looks correct in
  // curl and in the two tests above, and still breaks every client site. The
  // first page view works, the browser caches the script, and every visit after
  // that revalidates, gets a 304 carrying helmet's same-origin default, and is
  // blocked with ERR_BLOCKED_BY_RESPONSE. The form then quietly falls back to a
  // native submit and the lead never reaches us.
  it('is still loadable cross-origin on the 304, not just the 200', async () => {
    const first = await snippetApp.inject({ method: 'GET', url: '/f.js' });
    const revalidated = await snippetApp.inject({
      method: 'GET',
      url: '/f.js',
      headers: { 'if-none-match': String(first.headers.etag) },
    });

    expect(revalidated.statusCode).toBe(304);
    expect(revalidated.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(revalidated.headers['access-control-allow-origin']).toBe('*');
    expect(revalidated.headers.etag).toBe(first.headers.etag);
  });
});
