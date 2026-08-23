/**
 * The API behind the owner's dashboard.
 *
 * Every route below /app runs inside `withTenant(session.tenantId)`. The
 * session cookie names one tenant and one person; RLS is what enforces it, so
 * a stolen or forged cookie for tenant A cannot read tenant B even if a query
 * here forgot its WHERE clause. There is a test that proves exactly that.
 *
 * The guide asks for the Supabase anon key and RLS-on-JWT here. This codebase
 * has no Supabase auth: tenancy is `SET LOCAL ROLE app_api` plus
 * `set_tenant_context()`, and bolting a second, JWT-claim-based policy onto
 * every table would mean two mechanisms that have to agree forever. Going
 * through our own API keeps one. It also means the browser holds no database
 * credential at all — not even the anon key — which is the thing that rule was
 * protecting.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  env,
  logger,
  withTenant,
  recordEvent,
  stopSequence,
  appSessionToken,
  resolveSession,
  resolveLoginToken,
  recordLogin,
  recordAppView,
  sendLoginLink,
  actionQueue,
  ownerStats,
  ownerLeads,
  ownerLeadDetail,
  ownerQuotes,
  ownerSettings,
  SessionInvalidError,
  type OwnerSession,
} from '@leadline/shared';
import { hit } from '../lib/rate-limit.js';

const COOKIE = 'leadline_session';
const SESSION_DAYS = 90;
const HOUR = 3_600_000;
/** Reissue the cookie once a day, so a weekly visitor is never logged out. */
const REISSUE_BELOW_SECONDS = (SESSION_DAYS - 1) * 86_400;

declare module 'fastify' {
  interface FastifyRequest {
    ownerSession?: OwnerSession;
  }
}

function readCookie(req: FastifyRequest, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

/**
 * httpOnly so a script on the page can never read it, SameSite=Lax so it is
 * not sent from someone else's site, Secure in production.
 *
 * Lax rather than Strict: the whole product is links in email, and Strict
 * would drop the cookie on the redirect that follows the magic link.
 */
function setSessionCookie(reply: FastifyReply, token: string): void {
  const parts = [
    `${COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_DAYS * 86_400}`,
  ];
  if (env.APP_COOKIE_SECURE) parts.push('Secure');
  reply.header('set-cookie', parts.join('; '));
}

function clearSessionCookie(reply: FastifyReply): void {
  reply.header('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

const uuid = z.string().uuid();

/** Staff are the office manager: same work queue, no revenue totals. */
const canSeeMoney = (session: OwnerSession) => session.user.role === 'owner';

export default async function ownerAppRoutes(app: FastifyInstance) {
  // --- who is this ---------------------------------------------------------

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    // Public: asking for a link, and following one.
    if (!req.url.startsWith('/app/') || req.url.startsWith('/app/request-link')) return;

    const token = readCookie(req, COOKIE);
    if (!token) return reply.code(401).send({ error: 'no_session' });

    try {
      const session = await resolveSession(token);
      req.ownerSession = session;

      // Rolling: every day of use pushes the expiry out another ninety. The
      // person this is built for opens it once a week from a truck, and being
      // logged out is the moment they stop coming back.
      if (session.expiresIn < REISSUE_BELOW_SECONDS) {
        setSessionCookie(reply, appSessionToken(session.tenantId, session.user.id));
      }
    } catch (err) {
      if (err instanceof SessionInvalidError) {
        clearSessionCookie(reply);
        return reply.code(401).send({ error: 'session_invalid', reason: err.reason });
      }
      throw err;
    }
  });

  const session = (req: FastifyRequest): OwnerSession => {
    const found = req.ownerSession;
    if (!found) throw Object.assign(new Error('no session'), { statusCode: 401 });
    return found;
  };

  // --- getting in ----------------------------------------------------------

  /**
   * Always answers the same thing.
   *
   * "No account with that address" would turn this box into a way to find out
   * which local businesses are clients. The owner who typed their address
   * wrong learns the same way they always do: no email arrives.
   */
  app.post('/app/request-link', async (req, reply) => {
    const parsed = z
      .object({ email: z.string().email().max(200) })
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_email' });

    const perIp = hit(`applink:ip:${req.ip}`, 10, HOUR);
    const perEmail = hit(`applink:email:${parsed.data.email.toLowerCase()}`, 5, HOUR);
    if (!perIp.allowed || !perEmail.allowed) {
      // Still 200. A different answer under rate limiting leaks the same fact
      // the endpoint is careful not to give away.
      logger.warn({ ip: req.ip }, 'owner login link rate limited');
      return { ok: true };
    }

    const result = await sendLoginLink(parsed.data.email);
    logger.info({ matched: result.matched, sent: result.sent }, 'owner login link requested');
    return { ok: true };
  });

  /** The magic link itself. Sets the cookie, then gets out of the way. */
  app.get('/a/:token', async (req, reply) => {
    const token = (req.params as { token: string }).token;
    const appUrl = env.APP_URL.replace(/\/+$/, '');

    try {
      const principal = await resolveLoginToken(token);
      setSessionCookie(reply, appSessionToken(principal.tenantId, principal.user.id));
      await recordLogin(principal.tenantId, principal.user.id);
      logger.info(
        { tenant: principal.tenantId, user: principal.user.id },
        'owner signed in from a magic link',
      );
      return reply.redirect(appUrl, 302);
    } catch (err) {
      if (err instanceof SessionInvalidError) {
        // The app shows a plain "that link has expired, here is the box to
        // send yourself another" rather than an error page.
        return reply.redirect(`${appUrl}/?link=${err.reason}`, 302);
      }
      throw err;
    }
  });

  app.post('/app/logout', async (_req, reply) => {
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get('/app/me', async (req) => {
    const me = session(req);
    const settings = await withTenant(me.tenantId, (db) => ownerSettings(db));
    return {
      user: { email: me.user.email, name: me.user.name, role: me.user.role },
      business: {
        name: me.businessName,
        brandColor: settings?.brandColor ?? null,
        logoUrl: settings?.logoUrl ?? null,
        timezone: settings?.timezone ?? 'America/New_York',
      },
      canSeeMoney: canSeeMoney(me),
    };
  });

  // --- the one screen ------------------------------------------------------

  /**
   * What the app opens on: the work queue first, the number second.
   *
   * One request rather than three, because this is the cold-start view on a
   * phone with two bars of signal.
   */
  app.get('/app/summary', async (req) => {
    const me = session(req);
    return withTenant(me.tenantId, async (db) => {
      const [queue, stats] = await Promise.all([actionQueue(db), ownerStats(db)]);
      return {
        queue,
        // Staff see the work, not the takings.
        stats: canSeeMoney(me)
          ? stats
          : { ...stats, attributedRevenueCents: 0, attributedJobs: 0, hidden: true },
      };
    });
  });

  app.get('/app/leads', async (req) => {
    const me = session(req);
    const query = z
      .object({
        status: z.enum(['new', 'contacted', 'won', 'lost']).optional(),
        limit: z.coerce.number().int().min(1).max(200).default(100),
      })
      .parse(req.query);

    const leads = await withTenant(me.tenantId, (db) => ownerLeads(db, query));
    return {
      leads: canSeeMoney(me) ? leads : leads.map((l) => ({ ...l, valueCents: null })),
    };
  });

  app.get('/app/leads/:id', async (req, reply) => {
    const me = session(req);
    const id = uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ error: 'bad_id' });

    const detail = await withTenant(me.tenantId, (db) => ownerLeadDetail(db, id.data));
    if (!detail) return reply.code(404).send({ error: 'not_found' });
    if (canSeeMoney(me)) return detail;
    // The job value is the one thing on this sheet staff do not get.
    return { ...detail, lead: { ...detail.lead, est_value_cents: null } };
  });

  /**
   * One tap, one state change.
   *
   * If marking a lead won takes a form, it does not get marked, and attributed
   * revenue — the number that renews the subscription — quietly rots. The job
   * value is a separate, optional second tap.
   */
  app.post('/app/leads/:id/status', async (req, reply) => {
    const me = session(req);
    const id = uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ error: 'bad_id' });

    const parsed = z
      .object({
        status: z.enum(['new', 'contacted', 'won', 'lost']),
        // Dollars as typed, converted here. Capped: a typo past a million
        // poisons the one number the renewal conversation rests on.
        valueCents: z.number().int().min(0).max(100_000_000).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid' });

    const { status, valueCents } = parsed.data;
    // 'contacted' is not an outcome — it is a note that somebody rang. Only
    // won and lost are things a person decided, and only those may touch the
    // number.
    const isOutcome = status === 'won' || status === 'lost';

    const updated = await withTenant(me.tenantId, async (db) => {
      const { rowCount } = await db.query(
        `update leads
            set status = $2,
                outcome_marked_at = case when $3 then now() else outcome_marked_at end,
                outcome_source = case when $3 then 'dashboard' else outcome_source end,
                est_value_cents = coalesce($4::bigint, est_value_cents)
          where id = $1 and status <> 'spam'`,
        [id.data, status, isOutcome, valueCents ?? null],
      );
      if (rowCount === 0) return false;
      await recordEvent(
        me.tenantId,
        isOutcome ? 'lead.outcome_marked' : 'lead.contacted',
        id.data,
        { status, source: 'dashboard', by: me.user.email, valueCents: valueCents ?? null },
        db,
      );
      return true;
    });

    if (!updated) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  });

  // --- estimates -----------------------------------------------------------

  app.get('/app/quotes', async (req) => {
    const me = session(req);
    const quotes = await withTenant(me.tenantId, (db) => ownerQuotes(db));
    return { quotes: canSeeMoney(me) ? quotes : quotes.map((q) => ({ ...q, amountCents: null })) };
  });

  app.post('/app/quotes/:id/status', async (req, reply) => {
    const me = session(req);
    const id = uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ error: 'bad_id' });

    const parsed = z.object({ status: z.enum(['won', 'lost']) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid' });

    const updated = await withTenant(me.tenantId, async (db) => {
      const { rowCount } = await db.query(
        `update quotes set status = $2 where id = $1 and status = 'open'`,
        [id.data, parsed.data.status],
      );
      // Cancel the chase either way: an estimate that is won or lost has no
      // business being nudged again on Tuesday.
      await stopSequence(
        db,
        id.data,
        parsed.data.status === 'won' ? 'marked_won' : 'marked_lost',
      );
      await recordEvent(
        me.tenantId,
        'quote.outcome_marked',
        id.data,
        { status: parsed.data.status, source: 'dashboard', by: me.user.email },
        db,
      );
      return rowCount ?? 0;
    });

    if (updated === 0) return reply.code(409).send({ error: 'not_open' });
    return { ok: true };
  });

  /**
   * The two things an owner wants to do to a running sequence: call it off, or
   * hurry it up because they just remembered the customer.
   */
  app.post('/app/quotes/:id/follow-ups', async (req, reply) => {
    const me = session(req);
    const id = uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ error: 'bad_id' });

    const parsed = z.object({ action: z.enum(['stop', 'send-next']) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid' });

    const result = await withTenant(me.tenantId, async (db) => {
      if (parsed.data.action === 'stop') {
        const cancelled = await stopSequence(db, id.data, 'owner_stopped');
        await recordEvent(me.tenantId, 'quote.sequence_stopped', id.data, {
          reason: 'owner_stopped',
          cancelled,
          source: 'dashboard',
        }, db);
        return { cancelled };
      }

      // Bring the next nudge forward. The follow-up row and the job that fires
      // it both carry the time, and the handler rechecks every stop condition
      // when it wakes — so this is a nudge forward, not a bypass.
      const { rows } = await db.query<{ id: string }>(
        `update follow_ups
            set scheduled_for = now()
          where id = (
            select id from follow_ups
             where quote_id = $1 and status = 'pending'
             order by scheduled_for asc
             limit 1
          )
          returning id`,
        [id.data],
      );
      const followUpId = rows[0]?.id;
      if (!followUpId) return { advanced: null };

      await db.query(
        `update jobs
            set run_after = now(), status = 'pending'
          where type = 'send_follow_up'
            and payload->>'followUpId' = $1
            and status in ('pending', 'failed')`,
        [followUpId],
      );
      await recordEvent(me.tenantId, 'quote.follow_up_advanced', id.data, {
        followUpId,
        source: 'dashboard',
      }, db);
      return { advanced: followUpId };
    });

    return { ok: true, ...result };
  });

  // --- settings ------------------------------------------------------------

  app.get('/app/settings', async (req, reply) => {
    const me = session(req);
    const settings = await withTenant(me.tenantId, (db) => ownerSettings(db));
    if (!settings) return reply.code(404).send({ error: 'not_found' });
    return settings;
  });

  /**
   * Plain-English switches and the handful of facts that go stale.
   *
   * Services and the service area are deliberately editable here: they are the
   * hard boundary the replies are written against, and the owner is the only
   * person who knows when they stop doing boiler work.
   */
  app.put('/app/settings', async (req, reply) => {
    const me = session(req);
    if (!canSeeMoney(me)) return reply.code(403).send({ error: 'owner_only' });

    const parsed = z
      .object({
        services: z.array(z.string().min(1).max(80)).max(60).optional(),
        serviceArea: z
          .object({
            base: z.string().max(120).nullish(),
            towns: z.array(z.string().min(1).max(80)).max(60),
          })
          .optional(),
        businessHours: z
          .record(
            z.string(),
            z.union([
              z.object({
                open: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
                close: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
              }),
              z.null(),
            ]),
          )
          .optional(),
        notificationEmails: z.array(z.string().email()).min(1).max(10).optional(),
        aiRepliesEnabled: z.boolean().optional(),
        followUpsEnabled: z.boolean().optional(),
        afterHoursEnabled: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid', issues: parsed.error.issues });
    }
    const patch = parsed.data;

    await withTenant(me.tenantId, async (db) => {
      const sets: string[] = [];
      const values: unknown[] = [];
      const push = (sql: string, value: unknown) => {
        values.push(value);
        sets.push(sql.replace('$n', `$${values.length}`));
      };

      if (patch.services) push('services = $n::jsonb', JSON.stringify(patch.services));
      if (patch.serviceArea) {
        push('service_area = $n::jsonb', JSON.stringify(patch.serviceArea));
      }
      if (patch.businessHours) {
        push('business_hours = $n::jsonb', JSON.stringify(patch.businessHours));
      }
      if (patch.notificationEmails) {
        push('owner_emails = $n::jsonb', JSON.stringify(patch.notificationEmails));
      }
      if (patch.aiRepliesEnabled !== undefined) {
        push('ai_replies_enabled = $n', patch.aiRepliesEnabled);
      }
      if (patch.followUpsEnabled !== undefined) {
        push('follow_ups_enabled = $n', patch.followUpsEnabled);
      }
      if (patch.afterHoursEnabled !== undefined) {
        push('after_hours_enabled = $n', patch.afterHoursEnabled);
      }
      if (sets.length === 0) return;

      await db.query(
        `update business_profiles set ${sets.join(', ')}
          where tenant_id = public.current_tenant_id()`,
        values,
      );
      await recordEvent(me.tenantId, 'app.settings_changed', me.user.id, {
        fields: Object.keys(patch),
      }, db);
    });

    const settings = await withTenant(me.tenantId, (db) => ownerSettings(db));
    return { ok: true, settings };
  });

  // --- the churn signal ----------------------------------------------------

  /**
   * Which parts of the one screen actually get opened.
   *
   * The guide is blunt about why this exists: if nobody opens the dashboard
   * after onboarding, the email report is the product and this is a sales
   * prop. That is a fine answer, but it has to be a known one.
   */
  app.post('/app/view', async (req) => {
    const me = session(req);
    const parsed = z
      .object({ section: z.enum(['queue', 'leads', 'quotes', 'number', 'settings']) })
      .safeParse(req.body);
    if (parsed.success) {
      await recordAppView(me.tenantId, me.user.id, parsed.data.section);
    }
    return { ok: true };
  });
}
