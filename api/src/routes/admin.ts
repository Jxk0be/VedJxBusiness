/**
 * The internal ops API — everything the dashboard at dash/ reads and writes.
 *
 * This is the only part of the system that is deliberately cross-tenant. A
 * bounce-rate table with one row per client cannot be scoped to a tenant, and
 * neither can "which of my clients is half-configured". So these routes run as
 * the owner role and RLS is not in play; the bearer token is the boundary, and
 * without ADMIN_TOKEN set the whole plugin declines to register.
 *
 * It is for one person. Nothing here is shaped for a customer to ever see.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  env,
  logger,
  sql,
  withAdmin,
  enqueue,
  recordEvent,
  sendEmail,
  idempotencyKeyFor,
  onboardingChecklist,
  checkSnippet,
  approveDraft,
  updateDraft,
  profileDraftSchema,
  type ChecklistItem,
} from '@leadline/shared';

const uuid = z.string().uuid();

/** Constant-time compare that does not leak the token length. */
function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function bearer(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim() ?? null;
}

// ---------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------

interface TenantRow {
  id: string;
  name: string;
  slug: string;
  domain: string | null;
  siteKey: string;
  status: string;
  inboundAddress: string | null;
  createdAt: Date;
  leads: number;
  previousLeads: number;
  answered: number;
  blocked: number;
  afterHours: number;
  failedJobs: number;
  sent: number;
  bounced: number;
  lastLeadAt: Date | null;
  aiRepliesEnabled: boolean | null;
  followUpsEnabled: boolean | null;
  afterHoursEnabled: boolean | null;
  ownerEmails: string[] | null;
  approvedAt: Date | null;
  draftProfileId: string | null;
  snippetSeenAt: Date | null;
  verifiedDomain: string | null;
}

const TENANT_LIST_SQL = `
  select t.id,
         t.name,
         t.slug,
         t.domain,
         t.site_key                              as "siteKey",
         t.status,
         t.inbound_address                       as "inboundAddress",
         t.created_at                            as "createdAt",
         t.draft_profile_id                      as "draftProfileId",
         t.snippet_seen_at                       as "snippetSeenAt",
         coalesce(cur.n, 0)                      as leads,
         coalesce(prev.n, 0)                     as "previousLeads",
         coalesce(cur.answered, 0)               as answered,
         coalesce(cur.blocked, 0)                as blocked,
         coalesce(cur.after_hours, 0)            as "afterHours",
         coalesce(j.failed, 0)                   as "failedJobs",
         coalesce(m.sent, 0)                     as sent,
         coalesce(m.bounced, 0)                  as bounced,
         all_leads.last_lead_at                  as "lastLeadAt",
         bp.ai_replies_enabled                   as "aiRepliesEnabled",
         bp.follow_ups_enabled                   as "followUpsEnabled",
         bp.after_hours_enabled                  as "afterHoursEnabled",
         bp.owner_emails                         as "ownerEmails",
         bp.approved_at                          as "approvedAt",
         d.domain                                as "verifiedDomain"
    from tenants t
    left join business_profiles bp on bp.tenant_id = t.id
    left join lateral (
      select count(*) filter (where status <> 'spam')::int              as n,
             count(*) filter (where first_response_at is not null)::int as answered,
             count(*) filter (where ai_status = 'blocked')::int         as blocked,
             count(*) filter (where after_hours)::int                   as after_hours
        from leads
       where tenant_id = t.id and received_at >= now() - interval '7 days'
    ) cur on true
    left join lateral (
      select count(*) filter (where status <> 'spam')::int as n
        from leads
       where tenant_id = t.id
         and received_at >= now() - interval '14 days'
         and received_at <  now() - interval '7 days'
    ) prev on true
    left join lateral (
      select max(received_at) as last_lead_at from leads where tenant_id = t.id
    ) all_leads on true
    left join lateral (
      select count(*)::int as failed
        from jobs
       where tenant_id = t.id and status = 'failed' and updated_at >= now() - interval '7 days'
    ) j on true
    left join lateral (
      select count(*) filter (where delivery_status <> 'queued')::int                   as sent,
             count(*) filter (where delivery_status in ('bounced','complained'))::int   as bounced
        from messages
       where tenant_id = t.id and direction = 'outbound'
         and created_at >= now() - interval '30 days'
    ) m on true
    left join lateral (
      select domain
        from domains
       where tenant_id = t.id and status = 'verified'
       order by verified_at desc nulls last
       limit 1
    ) d on true`;

function withBounceRate(row: TenantRow) {
  return { ...row, bounceRate: row.sent === 0 ? 0 : row.bounced / row.sent };
}

interface LeadListRow {
  id: string;
  tenantId: string;
  tenantName: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  serviceType: string | null;
  urgency: string | null;
  status: string;
  aiStatus: string;
  afterHours: boolean | null;
  receivedAt: Date;
  firstResponseAt: Date | null;
  intakeCompletedAt: Date | null;
}

const LEAD_LIST_SQL = `
  select l.id,
         l.tenant_id            as "tenantId",
         t.name                 as "tenantName",
         l.name,
         l.email,
         l.phone,
         l.service_type         as "serviceType",
         l.urgency,
         l.status,
         l.ai_status            as "aiStatus",
         l.after_hours          as "afterHours",
         l.received_at          as "receivedAt",
         l.first_response_at    as "firstResponseAt",
         l.intake_completed_at  as "intakeCompletedAt"
    from leads l
    join tenants t on t.id = l.tenant_id`;

// ---------------------------------------------------------------------------

const togglesSchema = z.object({
  ai_replies_enabled: z.boolean().optional(),
  follow_ups_enabled: z.boolean().optional(),
  after_hours_enabled: z.boolean().optional(),
  owner_emails: z.array(z.string().email()).max(10).optional(),
  /** Maps onto tenants.status: paused stops every send for this client. */
  paused: z.boolean().optional(),
});

export default async function adminRoutes(app: FastifyInstance) {
  if (!env.ADMIN_TOKEN) {
    const message =
      'The API is running without ADMIN_TOKEN, so the ops dashboard API is disabled. ' +
      'If you have just added it to .env, restart the API — env is read once at boot.';
    app.log.warn(
      `${message} Generate one with: ` +
        'node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
    );

    // Answer, rather than registering nothing.
    //
    // A disabled plugin that registers no routes produces "Route GET:/admin/
    // tenants not found", which reads like a missing feature and sends you
    // looking through the router. The cause is a process that booted before
    // the key existed, and the only place that is visible is one warn line in
    // a busy startup log. Say it where somebody will actually see it.
    const explain = async (_req: FastifyRequest, reply: FastifyReply) =>
      reply.code(503).send({ error: 'admin_disabled', message });
    app.all('/admin', explain);
    app.all('/admin/*', explain);
    return;
  }
  const token = env.ADMIN_TOKEN;

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.url.startsWith('/admin')) return;
    const given = bearer(req);
    if (!given || !tokenMatches(given, token)) {
      req.log.warn({ url: req.url, ip: req.ip }, 'admin request rejected');
      return reply.code(401).send({ error: 'unauthorized' });
    }
  });

  // --- tenants -------------------------------------------------------------

  app.get('/admin/tenants', async () => {
    const rows = await sql<TenantRow>(
      `${TENANT_LIST_SQL} order by coalesce(cur.n, 0) desc, t.name`,
    );
    const tenants = rows.map(withBounceRate);
    return {
      tenants,
      totals: {
        tenants: tenants.length,
        leads: tenants.reduce((n, t) => n + t.leads, 0),
        failedJobs: tenants.reduce((n, t) => n + t.failedJobs, 0),
        silent: tenants.filter((t) => t.leads === 0 && t.status !== 'cancelled').length,
        unconfigured: tenants.filter((t) => !t.approvedAt || !t.verifiedDomain).length,
      },
    };
  });

  app.get('/admin/tenants/:id', async (req, reply) => {
    const id = uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ error: 'bad_id' });

    const [tenant] = await sql<TenantRow>(`${TENANT_LIST_SQL} where t.id = $1`, [id.data]);
    if (!tenant) return reply.code(404).send({ error: 'not_found' });

    const [profile] = await sql(
      `select * from business_profiles where tenant_id = $1`,
      [id.data],
    );
    const [draft] = await sql<{
      id: string;
      status: string;
      sourceDomain: string;
      profile: unknown;
      sources: unknown;
      modelNotes: string | null;
      pagesCrawled: number;
      createdAt: Date;
    }>(
      `select id, status, source_domain as "sourceDomain", profile, sources,
              model_notes as "modelNotes", pages_crawled as "pagesCrawled",
              created_at as "createdAt"
         from profile_drafts
        where tenant_id = $1 and status = 'draft'
        order by created_at desc
        limit 1`,
      [id.data],
    );
    const domains = await sql(
      `select domain, status, spf_ok, dkim_ok, dmarc_ok, verified_at, records
         from domains where tenant_id = $1 order by created_at desc`,
      [id.data],
    );
    const leads = await sql<LeadListRow>(
      `${LEAD_LIST_SQL} where l.tenant_id = $1 order by l.received_at desc limit 25`,
      [id.data],
    );
    const quotes = await sql(
      `select q.id, q.customer_name, q.customer_email, q.amount_cents, q.service,
              q.status, q.sent_at, q.stopped_at, q.stop_reason, q.needs_review,
              coalesce(f.pending, 0)::int as pending_follow_ups
         from quotes q
         left join lateral (
           select count(*) as pending from follow_ups
            where quote_id = q.id and status = 'pending'
         ) f on true
        where q.tenant_id = $1
        order by q.created_at desc
        limit 15`,
      [id.data],
    );

    let checklist: ChecklistItem[] = [];
    try {
      checklist = await onboardingChecklist(id.data);
    } catch (err) {
      req.log.error({ err }, 'checklist failed');
    }

    return {
      tenant: withBounceRate(tenant),
      profile: profile ?? null,
      draft: draft ?? null,
      domains,
      leads,
      quotes,
      checklist,
      snippet: `<script src="${env.PUBLIC_API_URL}/f.js" data-site-key="${tenant.siteKey}"></script>`,
    };
  });

  /**
   * The toggles. Each one is a switch the guide asks for, and each one is a
   * thing you will reach for at 9pm when a client's replies read wrong: turn
   * the AI off, keep capturing leads, sleep on it.
   */
  app.patch('/admin/tenants/:id', async (req, reply) => {
    const id = uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ error: 'bad_id' });

    const parsed = togglesSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid', issues: parsed.error.issues });
    }
    const patch = parsed.data;

    await withAdmin(async (db) => {
      const profileFields: [string, unknown][] = [];
      if (patch.ai_replies_enabled !== undefined) {
        profileFields.push(['ai_replies_enabled', patch.ai_replies_enabled]);
      }
      if (patch.follow_ups_enabled !== undefined) {
        profileFields.push(['follow_ups_enabled', patch.follow_ups_enabled]);
      }
      if (patch.after_hours_enabled !== undefined) {
        profileFields.push(['after_hours_enabled', patch.after_hours_enabled]);
      }
      if (patch.owner_emails !== undefined) {
        profileFields.push(['owner_emails', JSON.stringify(patch.owner_emails)]);
      }

      if (profileFields.length > 0) {
        const sets = profileFields
          .map(([col], i) => `${col} = $${i + 2}${col === 'owner_emails' ? '::jsonb' : ''}`)
          .join(', ');
        await db.query(
          `insert into business_profiles (tenant_id) values ($1)
             on conflict (tenant_id) do nothing`,
          [id.data],
        );
        await db.query(`update business_profiles set ${sets} where tenant_id = $1`, [
          id.data,
          ...profileFields.map(([, value]) => value),
        ]);
      }

      if (patch.paused !== undefined) {
        // Only ever moves between active and paused. A cancelled tenant is not
        // something a toggle should quietly reactivate.
        await db.query(
          `update tenants set status = $2
            where id = $1 and status in ('active', 'paused', 'onboarding')`,
          [id.data, patch.paused ? 'paused' : 'active'],
        );
      }

      await recordEvent(id.data, 'admin.tenant_updated', id.data, { ...patch }, db);
    });

    logger.info({ tenant: id.data, patch }, 'tenant updated from the ops dashboard');
    const [tenant] = await sql<TenantRow>(`${TENANT_LIST_SQL} where t.id = $1`, [id.data]);
    return { ok: true, tenant: tenant ? withBounceRate(tenant) : null };
  });

  app.get('/admin/tenants/:id/checklist', async (req, reply) => {
    const id = uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ error: 'bad_id' });
    return { checklist: await onboardingChecklist(id.data) };
  });

  /** Fetches their live homepage and looks for our tag. */
  app.post('/admin/tenants/:id/snippet-check', async (req, reply) => {
    const id = uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ error: 'bad_id' });
    const result = await checkSnippet(id.data);
    return { ...result, checklist: await onboardingChecklist(id.data) };
  });

  // --- the crawled draft ---------------------------------------------------

  app.put('/admin/drafts/:draftId', async (req, reply) => {
    const draftId = uuid.safeParse((req.params as { draftId: string }).draftId);
    if (!draftId.success) return reply.code(400).send({ error: 'bad_id' });

    const parsed = profileDraftSchema.safeParse((req.body as { profile?: unknown })?.profile);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_profile', issues: parsed.error.issues });
    }
    await updateDraft(draftId.data, parsed.data);
    return { ok: true };
  });

  app.post('/admin/drafts/:draftId/approve', async (req, reply) => {
    const draftId = uuid.safeParse((req.params as { draftId: string }).draftId);
    if (!draftId.success) return reply.code(400).send({ error: 'bad_id' });

    // Approve whatever is in the body first, so "edit and approve" is one
    // action rather than two requests with a window between them.
    const body = (req.body ?? {}) as { profile?: unknown };
    if (body.profile !== undefined) {
      const parsed = profileDraftSchema.safeParse(body.profile);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_profile', issues: parsed.error.issues });
      }
      await updateDraft(draftId.data, parsed.data);
    }

    const { tenantId } = await approveDraft(draftId.data);
    logger.info({ tenant: tenantId, draftId: draftId.data }, 'profile draft approved');
    return { ok: true, tenantId, checklist: await onboardingChecklist(tenantId) };
  });

  // --- leads ---------------------------------------------------------------

  app.get('/admin/leads', async (req) => {
    const query = z
      .object({
        tenantId: z.string().uuid().optional(),
        status: z.enum(['new', 'contacted', 'won', 'lost', 'spam']).optional(),
        aiStatus: z
          .enum(['pending', 'replied', 'notified', 'spam', 'blocked', 'disabled'])
          .optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      })
      .parse(req.query);

    const where: string[] = [];
    const params: unknown[] = [];
    if (query.tenantId) {
      params.push(query.tenantId);
      where.push(`l.tenant_id = $${params.length}`);
    }
    if (query.status) {
      params.push(query.status);
      where.push(`l.status = $${params.length}`);
    }
    if (query.aiStatus) {
      params.push(query.aiStatus);
      where.push(`l.ai_status = $${params.length}`);
    }
    params.push(query.limit);

    const rows = await sql<LeadListRow>(
      `${LEAD_LIST_SQL}
       ${where.length ? `where ${where.join(' and ')}` : ''}
       order by l.received_at desc
       limit $${params.length}`,
      params,
    );
    return { leads: rows };
  });

  /**
   * The lead inspector.
   *
   * Everything the model saw, everything it produced, and every consequence:
   * the message it sent, whether it was delivered, which guardrail tripped if
   * one did, and the job's own error if it failed. In the first months this is
   * the screen you live in — reading replies is how tone drift gets caught,
   * and tone drift is where this product actually lives or dies.
   */
  app.get('/admin/leads/:id', async (req, reply) => {
    const id = uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ error: 'bad_id' });

    const [lead] = await sql<{ tenant_id: string }>(
      `select l.*, t.name as tenant_name, t.slug as tenant_slug
         from leads l join tenants t on t.id = l.tenant_id
        where l.id = $1`,
      [id.data],
    );
    if (!lead) return reply.code(404).send({ error: 'not_found' });

    // Newest first. This is an inspector, not a mail client: you open it
    // because of something that just happened, and the thing that just
    // happened should not be at the bottom of a scroll.
    const messages = await sql(
      `select id, direction, subject, body, body_html, recipients, delivery_status,
              provider_message_id, failed_reason, sent_at, delivered_at, created_at
         from messages where lead_id = $1 order by created_at desc`,
      [id.data],
    );
    const events = await sql(
      `select type, meta, created_at from events
        where entity_id = $1 order by created_at asc`,
      [id.data],
    );
    const jobs = await sql(
      `select id, type, status, attempts, last_error, run_after, created_at, updated_at
         from jobs
        where tenant_id = $1 and payload->>'leadId' = $2
        order by created_at asc`,
      [lead.tenant_id, id.data],
    );

    const guardrail = events.find((e) => (e as { type: string }).type === 'lead.guardrail_blocked');

    return { lead, messages, events, jobs, guardrail: guardrail ?? null };
  });

  /**
   * Re-run the model on a lead.
   *
   * Clears first_response_at (the handler treats a set one as "already
   * answered" and returns) and releases the idempotency claims on the lead's
   * outbound mail so a second send is possible. Both are exactly the guards
   * that stop an accidental double-email in normal operation, which is why
   * this is a deliberate button behind a token and not a retry.
   */
  app.post('/admin/leads/:id/regenerate', async (req, reply) => {
    const id = uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ error: 'bad_id' });

    const result = await withAdmin(async (db) => {
      const { rows } = await db.query<{ tenant_id: string; email: string | null }>(
        `select tenant_id, email from leads where id = $1`,
        [id.data],
      );
      const lead = rows[0];
      if (!lead) return null;

      await db.query(
        `update leads
            set first_response_at = null,
                ai_status = 'pending',
                ai_notes = null,
                urgent_alert_sent_at = null
          where id = $1`,
        [id.data],
      );
      await db.query(
        `update messages set idempotency_key = null
          where lead_id = $1 and direction = 'outbound'`,
        [id.data],
      );
      await recordEvent(lead.tenant_id, 'admin.lead_regenerated', id.data, {}, db);
      return lead;
    });

    if (!result) return reply.code(404).send({ error: 'not_found' });

    const jobId = await enqueue(result.tenant_id, 'answer_lead', { leadId: id.data });
    logger.warn({ leadId: id.data, jobId }, 'lead regenerate requested from the ops dashboard');
    return { ok: true, jobId };
  });

  /**
   * Send a message again, as it was.
   *
   * For the case where Resend accepted it, the owner swears it never arrived,
   * and you want the same words in their inbox without a model in the loop.
   */
  app.post('/admin/messages/:id/resend', async (req, reply) => {
    const id = uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ error: 'bad_id' });

    const [message] = await sql<{
      id: string;
      tenant_id: string;
      lead_id: string | null;
      subject: string | null;
      body: string | null;
      body_html: string | null;
      recipients: { to?: string[]; cc?: string[] };
      lead_email: string | null;
      owner_emails: string[] | null;
      reply_token: string | null;
    }>(
      `select m.id, m.tenant_id, m.lead_id, m.subject, m.body, m.body_html, m.recipients,
              l.email as lead_email, l.reply_token,
              coalesce(bp.owner_emails, '[]'::jsonb) as owner_emails
         from messages m
         left join leads l on l.id = m.lead_id
         left join business_profiles bp on bp.tenant_id = m.tenant_id
        where m.id = $1 and m.direction = 'outbound'`,
      [id.data],
    );
    if (!message) return reply.code(404).send({ error: 'not_found' });

    // Who it went to originally, or — for rows written before phase 08 stored
    // recipients — the lead, or failing that the owner.
    const stored = message.recipients?.to ?? [];
    const to =
      stored.length > 0
        ? stored
        : message.lead_email
          ? [message.lead_email]
          : (message.owner_emails ?? []);

    if (to.length === 0) {
      return reply.code(400).send({ error: 'no_recipient', message: 'Nobody to send it to' });
    }

    // A resend count in the key: a second click is a second email, on purpose,
    // but a double-click on the same request is not.
    const resends = await sql<{ n: number }>(
      `select count(*)::int as n from events
        where entity_id = $1 and type = 'admin.message_resent'`,
      [id.data],
    );
    const n = resends[0]?.n ?? 0;

    const result = await sendEmail({
      tenantId: message.tenant_id,
      to,
      cc: message.recipients?.cc,
      subject: message.subject ?? '(no subject)',
      html: message.body_html ?? `<p>${message.body ?? ''}</p>`,
      text: message.body ?? '',
      leadId: message.lead_id ?? undefined,
      replyToken: message.reply_token ?? undefined,
      idempotencyKey: idempotencyKeyFor(['resend', message.id, n]),
      tags: { kind: 'admin_resend' },
    });

    await recordEvent(message.tenant_id, 'admin.message_resent', message.id, {
      to: to.length,
      skipped: result.skipped,
    });

    logger.warn({ messageId: message.id, to: to.length }, 'message resent from the ops dashboard');
    return { ok: true, ...result };
  });

  // --- jobs ----------------------------------------------------------------

  app.get('/admin/jobs/failed', async () => {
    const jobs = await sql(
      `select j.id, j.tenant_id, t.name as tenant_name, j.type, j.payload, j.attempts,
              j.last_error, j.created_at, j.updated_at
         from jobs j join tenants t on t.id = j.tenant_id
        where j.status = 'failed'
        order by j.updated_at desc
        limit 50`,
    );
    return { jobs };
  });

  app.post('/admin/jobs/:id/retry', async (req, reply) => {
    const id = uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ error: 'bad_id' });
    const updated = await withAdmin(async (db) => {
      const { rowCount } = await db.query(
        `update jobs
            set status = 'pending', attempts = 0, run_after = now(), last_error = null
          where id = $1 and status = 'failed'`,
        [id.data],
      );
      return rowCount ?? 0;
    });
    if (updated === 0) return reply.code(404).send({ error: 'not_found_or_not_failed' });
    return { ok: true };
  });
}
