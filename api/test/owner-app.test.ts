import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildServer } from '../src/server.js';
import { resetLimits } from '../src/lib/rate-limit.js';
import { sql, withAdmin } from '../../shared/src/db.js';
import { appSessionToken, signToken } from '../../shared/src/tokens.js';
import { createTestTenant, dropTestTenant } from '../../tests/helpers.js';

let app: FastifyInstance;

interface Fixture {
  tenantId: string;
  ownerId: string;
  staffId: string;
  leadId: string;
  quoteId: string;
  cookie: string;
  staffCookie: string;
}

async function makeTenant(label: string): Promise<Fixture> {
  const { id: tenantId } = await createTestTenant(label);

  const ids = await withAdmin(async (db) => {
    await db.query(
      `insert into business_profiles (tenant_id, owner_emails, services)
       values ($1, '["owner@example.test"]'::jsonb, '["AC repair"]'::jsonb)
       on conflict (tenant_id) do nothing`,
      [tenantId],
    );
    const { rows: users } = await db.query<{ id: string; role: string }>(
      `insert into owner_users (tenant_id, email, role)
       values ($1, $2, 'owner'), ($1, $3, 'staff')
       returning id, role`,
      [tenantId, `owner-${label}@example.test`, `staff-${label}@example.test`],
    );
    const { rows: leads } = await db.query<{ id: string }>(
      `insert into leads (tenant_id, source, name, email, phone, message, received_at,
                          first_response_at, ai_status, service_type, urgency, status)
       values ($1, 'web_form', $2, 'customer@example.test', '865-555-0100',
               'Upstairs AC is blowing warm air.', now() - interval '2 hours',
               now() - interval '2 hours' + interval '40 seconds', 'replied',
               'AC repair', 'urgent', 'new')
       returning id`,
      [tenantId, `Customer of ${label}`],
    );
    const leadId = leads[0]!.id;

    const { rows: quotes } = await db.query<{ id: string }>(
      `insert into quotes (tenant_id, customer_name, customer_email, amount_cents,
                           service, sent_at, status)
       values ($1, 'Dana Whitfield', 'dana@example.test', 845000, 'System replacement',
               now() - interval '4 days', 'open')
       returning id`,
      [tenantId],
    );
    const quoteId = quotes[0]!.id;

    await db.query(
      `insert into follow_ups (tenant_id, quote_id, scheduled_for, sequence_step, status)
       values ($1, $2, now() + interval '3 days', 2, 'pending'),
              ($1, $2, now() + interval '10 days', 3, 'pending')`,
      [tenantId, quoteId],
    );

    return {
      ownerId: users.find((u) => u.role === 'owner')!.id,
      staffId: users.find((u) => u.role === 'staff')!.id,
      leadId,
      quoteId,
    };
  });

  return {
    tenantId,
    ...ids,
    cookie: `leadline_session=${encodeURIComponent(appSessionToken(tenantId, ids.ownerId))}`,
    staffCookie: `leadline_session=${encodeURIComponent(appSessionToken(tenantId, ids.staffId))}`,
  };
}

let a: Fixture;
let b: Fixture;

const get = (url: string, cookie?: string): Promise<LightMyRequestResponse> =>
  app.inject({ method: 'GET', url, ...(cookie ? { headers: { cookie } } : {}) }) as never;

const post = (url: string, cookie: string, payload?: unknown): Promise<LightMyRequestResponse> =>
  app.inject({
    method: 'POST',
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  }) as never;

describe("the owner's dashboard", () => {
  beforeAll(async () => {
    app = await buildServer();
    a = await makeTenant('appa');
    b = await makeTenant('appb');
  });

  afterAll(async () => {
    await app.close();
    await dropTestTenant(a.tenantId);
    await dropTestTenant(b.tenantId);
  });

  beforeEach(() => resetLimits());

  // -------------------------------------------------------------------------
  // The rule the guide names explicitly
  // -------------------------------------------------------------------------

  it('cannot read another tenant, even with a validly signed session', async () => {
    // A's cookie is real, correctly signed, not expired. The only thing
    // stopping it reaching B's lead is that the transaction runs as tenant A
    // and RLS makes B's rows invisible — not a WHERE clause in a handler.
    const lead = await get(`/app/leads/${b.leadId}`, a.cookie);
    expect(lead.statusCode).toBe(404);

    const list = await get('/app/leads', a.cookie);
    const ids = (list.json() as { leads: { id: string }[] }).leads.map((l) => l.id);
    expect(ids).toContain(a.leadId);
    expect(ids).not.toContain(b.leadId);

    // And writes are scoped the same way.
    const write = await post(`/app/leads/${b.leadId}/status`, a.cookie, { status: 'won' });
    expect(write.statusCode).toBe(404);

    const [untouched] = await sql<{ status: string }>(
      'select status from leads where id = $1',
      [b.leadId],
    );
    expect(untouched!.status).toBe('new');
  });

  it('refuses a request with no session, a forged one, or the wrong purpose', async () => {
    expect((await get('/app/summary')).statusCode).toBe(401);
    expect((await get('/app/summary', 'leadline_session=nonsense')).statusCode).toBe(401);

    // A lead-page token is signed with the same key. Purpose is what stops it
    // being traded for a login.
    const wrongPurpose = signToken('lead', a.tenantId, a.leadId);
    const res = await get('/app/summary', `leadline_session=${wrongPurpose}`);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ reason: 'wrong_purpose' });
    // A dead cookie is cleared, so the app stops re-sending it every request.
    expect(res.headers['set-cookie']).toContain('Max-Age=0');
  });

  // -------------------------------------------------------------------------
  // Getting in
  // -------------------------------------------------------------------------

  it('trades a magic link for a session and records the login', async () => {
    const token = signToken('app_login', a.tenantId, a.ownerId);
    const res = await get(`/a/${token}`);

    expect(res.statusCode).toBe(302);
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toContain('leadline_session=');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');

    const [user] = await sql<{ login_count: number; last_login_at: Date | null }>(
      'select login_count, last_login_at from owner_users where id = $1',
      [a.ownerId],
    );
    expect(user!.login_count).toBeGreaterThan(0);
    expect(user!.last_login_at).not.toBeNull();

    const [event] = await sql<{ type: string }>(
      `select type from events where entity_id = $1 and type = 'app.login'`,
      [a.ownerId],
    );
    expect(event).toBeDefined();
  });

  it('sends an expired link back to the box rather than an error page', async () => {
    const stale = signToken('app_login', a.tenantId, a.ownerId, {
      now: new Date(Date.now() - 5 * 86_400_000),
    });
    const res = await get(`/a/${stale}`);
    expect(res.statusCode).toBe(302);
    expect(String(res.headers.location)).toContain('link=expired');
  });

  it('answers the same way whether or not the address has access', async () => {
    const unknown = await app.inject({
      method: 'POST',
      url: '/app/request-link',
      payload: { email: 'nobody-at-all@example.test' },
    });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json()).toEqual({ ok: true });

    // Nothing was written for an address with no account.
    const rows = await sql(
      `select 1 from events where type = 'app.login_link_sent'
        and created_at > now() - interval '10 seconds'`,
    );
    expect(rows).toHaveLength(0);
  });

  it('keeps a weekly visitor signed in by reissuing the cookie', async () => {
    // A session minted a while ago: still valid, but old enough that the next
    // use should push its expiry back out to ninety days.
    const aging = appSessionToken(a.tenantId, a.ownerId, { ttlDays: 30 });
    const res = await get('/app/me', `leadline_session=${encodeURIComponent(aging)}`);
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['set-cookie'])).toContain('Max-Age=7776000');
  });

  // -------------------------------------------------------------------------
  // The work queue
  // -------------------------------------------------------------------------

  it('opens on what needs doing, not on analytics', async () => {
    const res = await get('/app/summary', a.cookie);
    expect(res.statusCode).toBe(200);

    const body = res.json() as {
      queue: { leads: { id: string }[]; quotes: { id: string; chaseFinished: boolean }[] };
      stats: { attributedRevenueCents: number };
    };
    expect(body.queue.leads.map((l) => l.id)).toContain(a.leadId);
    expect(body.queue.quotes.map((q) => q.id)).toContain(a.quoteId);
  });

  it('marks a lead won in one tap, and only then counts the money', async () => {
    const before = await get('/app/summary', a.cookie);
    expect((before.json() as { stats: { attributedRevenueCents: number } }).stats
      .attributedRevenueCents).toBe(0);

    // Contacted is a note that somebody rang — not an outcome, and it must not
    // reach the number.
    await post(`/app/leads/${a.leadId}/status`, a.cookie, { status: 'contacted' });
    const [contacted] = await sql<{ status: string; outcome_marked_at: Date | null }>(
      'select status, outcome_marked_at from leads where id = $1',
      [a.leadId],
    );
    expect(contacted!.status).toBe('contacted');
    expect(contacted!.outcome_marked_at).toBeNull();

    const won = await post(`/app/leads/${a.leadId}/status`, a.cookie, {
      status: 'won',
      valueCents: 845_000,
    });
    expect(won.statusCode).toBe(200);

    const [after] = await sql<{
      status: string;
      outcome_marked_at: Date | null;
      outcome_source: string;
      est_value_cents: number;
    }>(
      `select status, outcome_marked_at, outcome_source, est_value_cents
         from leads where id = $1`,
      [a.leadId],
    );
    expect(after!.status).toBe('won');
    expect(after!.outcome_marked_at).not.toBeNull();
    expect(after!.outcome_source).toBe('dashboard');

    const summary = await get('/app/summary', a.cookie);
    expect(
      (summary.json() as { stats: { attributedRevenueCents: number } }).stats
        .attributedRevenueCents,
    ).toBe(845_000);
  });

  // -------------------------------------------------------------------------
  // Estimates
  // -------------------------------------------------------------------------

  it('lets the owner call off the chase without calling the job lost', async () => {
    const res = await post(`/app/quotes/${a.quoteId}/follow-ups`, a.cookie, { action: 'stop' });
    expect(res.statusCode).toBe(200);

    const pending = await sql(
      `select 1 from follow_ups where quote_id = $1 and status = 'pending'`,
      [a.quoteId],
    );
    expect(pending).toHaveLength(0);

    const [quote] = await sql<{ status: string; stop_reason: string }>(
      'select status, stop_reason from quotes where id = $1',
      [a.quoteId],
    );
    // Stopped, but still open: a customer the owner would rather ring himself
    // is not a lost job, and collapsing the two would force a false outcome.
    expect(quote!.status).toBe('open');
    expect(quote!.stop_reason).toBe('owner_stopped');
  });

  it('brings the next nudge forward when asked', async () => {
    const fresh = await makeTenant('appnudge');
    try {
      const res = await post(`/app/quotes/${fresh.quoteId}/follow-ups`, fresh.cookie, {
        action: 'send-next',
      });
      expect(res.statusCode).toBe(200);

      const [next] = await sql<{ scheduled_for: Date; sequence_step: number }>(
        `select scheduled_for, sequence_step from follow_ups
          where quote_id = $1 and status = 'pending'
          order by sequence_step asc limit 1`,
        [fresh.quoteId],
      );
      // Earliest step moved to now; the handler still rechecks every stop
      // condition when it wakes, so this is a nudge forward, not a bypass.
      expect(next!.sequence_step).toBe(2);
      expect(next!.scheduled_for.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    } finally {
      await dropTestTenant(fresh.tenantId);
    }
  });

  it('stops the sequence when a quote is marked won', async () => {
    const fresh = await makeTenant('appwon');
    try {
      const res = await post(`/app/quotes/${fresh.quoteId}/status`, fresh.cookie, {
        status: 'won',
      });
      expect(res.statusCode).toBe(200);

      const [quote] = await sql<{ status: string; stop_reason: string }>(
        'select status, stop_reason from quotes where id = $1',
        [fresh.quoteId],
      );
      expect(quote!.status).toBe('won');
      expect(quote!.stop_reason).toBe('marked_won');

      const pending = await sql(
        `select 1 from follow_ups where quote_id = $1 and status = 'pending'`,
        [fresh.quoteId],
      );
      expect(pending).toHaveLength(0);
    } finally {
      await dropTestTenant(fresh.tenantId);
    }
  });

  // -------------------------------------------------------------------------
  // Roles
  // -------------------------------------------------------------------------

  it('shows staff the work but not the takings', async () => {
    const fresh = await makeTenant('approle');
    try {
      await post(`/app/leads/${fresh.leadId}/status`, fresh.cookie, {
        status: 'won',
        valueCents: 500_000,
      });

      const asOwner = await get('/app/summary', fresh.cookie);
      expect(
        (asOwner.json() as { stats: { attributedRevenueCents: number } }).stats
          .attributedRevenueCents,
      ).toBe(500_000);

      const asStaff = await get('/app/summary', fresh.staffCookie);
      const staffStats = (asStaff.json() as {
        stats: { attributedRevenueCents: number; hidden?: boolean };
      }).stats;
      expect(staffStats.attributedRevenueCents).toBe(0);
      expect(staffStats.hidden).toBe(true);

      // Same queue, though — the office manager does the same work.
      const staffLeads = await get('/app/leads', fresh.staffCookie);
      const leads = (staffLeads.json() as { leads: { id: string; valueCents: number | null }[] })
        .leads;
      expect(leads.map((l) => l.id)).toContain(fresh.leadId);
      expect(leads.every((l) => l.valueCents === null)).toBe(true);

      const staffDetail = await get(`/app/leads/${fresh.leadId}`, fresh.staffCookie);
      expect(
        (staffDetail.json() as { lead: { est_value_cents: number | null } }).lead.est_value_cents,
      ).toBeNull();

      // And settings are the owner's alone.
      const write = await app.inject({
        method: 'PUT',
        url: '/app/settings',
        headers: { cookie: fresh.staffCookie },
        payload: { aiRepliesEnabled: false },
      });
      expect(write.statusCode).toBe(403);
    } finally {
      await dropTestTenant(fresh.tenantId);
    }
  });

  it('revokes access the moment the row is disabled, not in 90 days', async () => {
    const fresh = await makeTenant('apprevoke');
    try {
      expect((await get('/app/me', fresh.cookie)).statusCode).toBe(200);

      await withAdmin((db) =>
        db.query('update owner_users set disabled_at = now() where id = $1', [fresh.ownerId]),
      );

      // Same cookie, still validly signed and nowhere near expiry.
      const after = await get('/app/me', fresh.cookie);
      expect(after.statusCode).toBe(401);
      expect(after.json()).toMatchObject({ reason: 'disabled' });
    } finally {
      await dropTestTenant(fresh.tenantId);
    }
  });

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  it('saves the switches and the lists the replies are written from', async () => {
    const fresh = await makeTenant('appsettings');
    try {
      const res = await app.inject({
        method: 'PUT',
        url: '/app/settings',
        headers: { cookie: fresh.cookie },
        payload: {
          aiRepliesEnabled: false,
          services: ['AC repair', 'Furnace repair'],
          notificationEmails: ['ray@example.test'],
          businessHours: { mon: { open: '07:30', close: '17:00' }, sun: null },
        },
      });
      expect(res.statusCode).toBe(200);

      const [profile] = await sql<{
        ai_replies_enabled: boolean;
        services: string[];
        owner_emails: string[];
        business_hours: Record<string, unknown>;
      }>(
        `select ai_replies_enabled, services, owner_emails, business_hours
           from business_profiles where tenant_id = $1`,
        [fresh.tenantId],
      );
      expect(profile!.ai_replies_enabled).toBe(false);
      expect(profile!.services).toEqual(['AC repair', 'Furnace repair']);
      expect(profile!.owner_emails).toEqual(['ray@example.test']);
      expect(profile!.business_hours).toEqual({
        mon: { open: '07:30', close: '17:00' },
        sun: null,
      });
    } finally {
      await dropTestTenant(fresh.tenantId);
    }
  });

  it('refuses opening hours it could not read back', async () => {
    // These decide what counts as after hours. A "9-5" that silently became
    // null would shut the office on a Tuesday.
    const res = await app.inject({
      method: 'PUT',
      url: '/app/settings',
      headers: { cookie: a.cookie },
      payload: { businessHours: { mon: { open: '9', close: '5pm' } } },
    });
    expect(res.statusCode).toBe(400);
  });
});
