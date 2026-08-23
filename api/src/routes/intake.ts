import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  logger,
  withTenant,
  recordEvent,
  verifyToken,
  InvalidTokenError,
  TokenSecretMissingError,
  storageConfigured,
  uploadIntakePhoto,
  isAllowedImage,
  MAX_PHOTO_BYTES,
  MAX_PHOTOS_PER_LEAD,
  type Db,
} from '@leadline/shared';
import {
  intakePage,
  intakeMessagePage,
  INTAKE_STEPS,
  type IntakePageData,
} from '../views/intake-page.js';

/**
 * The page the after-hours reply links to.
 *
 * Post-then-redirect throughout: every answer is saved and then the browser is
 * sent to the next question with a GET. A customer who taps refresh, or backs
 * up and forwards again on a flaky connection, cannot double-post — which
 * matters more here than usual, because the audience is someone on one bar of
 * signal in a basement at 9pm.
 */

interface Answers {
  service_address: string | null;
  equipment: { description?: string } | null;
  intake_notes: string | null;
  callback_window: string | null;
  photos: unknown[];
}

interface Loaded extends Answers {
  businessName: string;
  brandColor: string | null;
  logoUrl: string | null;
  customerName: string | null;
  intakeCompletedAt: Date | null;
}

async function load(db: Db, leadId: string): Promise<Loaded | null> {
  const { rows } = await db.query<Loaded>(
    `select t.name              as "businessName",
            bp.brand_color      as "brandColor",
            bp.logo_url         as "logoUrl",
            l.name              as "customerName",
            l.service_address,
            l.equipment,
            l.intake_notes,
            l.callback_window,
            l.photos,
            l.intake_completed_at as "intakeCompletedAt"
       from leads l
       join tenants t on t.id = l.tenant_id
       left join business_profiles bp on bp.tenant_id = l.tenant_id
      where l.id = $1`,
    [leadId],
  );
  return rows[0] ?? null;
}

/** The stored columns, flattened to the shape the view asks questions in. */
function toAnswers(row: Answers): Record<string, string> {
  const out: Record<string, string> = {};
  if (row.service_address) out.service_address = row.service_address;
  if (row.equipment?.description) out.equipment = row.equipment.description;
  if (row.intake_notes) out.intake_notes = row.intake_notes;
  if (row.callback_window) out.callback_window = row.callback_window;
  return out;
}

/** Where to resume: the first question they have not answered. */
function firstUnanswered(answers: Record<string, string>, photoCount: number): number {
  const index = INTAKE_STEPS.findIndex((s) =>
    s.type === 'photos' ? photoCount === 0 : !answers[s.key],
  );
  return index === -1 ? INTAKE_STEPS.length : index;
}

function pageHeaders(reply: FastifyReply): FastifyReply {
  return reply
    .header('content-type', 'text/html; charset=utf-8')
    .header('cache-control', 'no-store, max-age=0')
    .header('referrer-policy', 'no-referrer')
    .header('x-robots-tag', 'noindex, nofollow');
}

const COLUMN: Record<string, string> = {
  service_address: 'service_address',
  intake_notes: 'intake_notes',
  callback_window: 'callback_window',
};

export default async function intakeRoutes(app: FastifyInstance) {
  const resolve = (
    req: FastifyRequest<{ Params: { token: string } }>,
    reply: FastifyReply,
  ): { tenantId: string; leadId: string } | null => {
    try {
      const payload = verifyToken(req.params.token, 'intake');
      return { tenantId: payload.t, leadId: payload.e };
    } catch (err) {
      if (err instanceof TokenSecretMissingError) {
        req.log.error('intake link opened but LEAD_LINK_SECRET is not set');
        void pageHeaders(reply)
          .code(503)
          .send(intakeMessagePage('Not available', 'Please try again in a little while.'));
        return null;
      }
      const reason = err instanceof InvalidTokenError ? err.reason : 'malformed';
      const expired = reason === 'expired';
      void pageHeaders(reply)
        .code(expired ? 410 : 404)
        .send(
          expired
            ? intakeMessagePage(
                'This link has expired',
                'No problem — just reply to the email we sent you and we will pick it up from there.',
              )
            : intakeMessagePage(
                'Link not found',
                'Check you opened this from the email we sent you.',
              ),
        );
      return null;
    }
  };

  // --- the questions -------------------------------------------------------
  app.get<{ Params: { token: string }; Querystring: { step?: string; done?: string; e?: string } }>(
    '/i/:token',
    async (req, reply) => {
      const resolved = resolve(req, reply);
      if (!resolved) return reply;

      const row = await withTenant(resolved.tenantId, async (db) => {
        const loaded = await load(db, resolved.leadId);
        // Stamped on first sight, so "started but did not finish" is a thing
        // the Monday report can count.
        if (loaded) {
          await db.query(
            `update leads set intake_started_at = coalesce(intake_started_at, now())
              where id = $1`,
            [resolved.leadId],
          );
        }
        return loaded;
      });

      if (!row) {
        return pageHeaders(reply)
          .code(404)
          .send(intakeMessagePage('Not found', 'We cannot find that enquiry any more.'));
      }

      const answers = toAnswers(row);
      const photoCount = Array.isArray(row.photos) ? row.photos.length : 0;
      const requested = Number(req.query.step);
      const stepIndex = Number.isInteger(requested)
        ? Math.max(0, Math.min(requested, INTAKE_STEPS.length))
        : firstUnanswered(answers, photoCount);

      const done = req.query.done === '1' || stepIndex >= INTAKE_STEPS.length;

      const data: IntakePageData = {
        businessName: row.businessName,
        brandColor: row.brandColor,
        logoUrl: row.logoUrl,
        customerName: row.customerName,
        stepIndex: Math.min(stepIndex, INTAKE_STEPS.length - 1),
        answers,
        photoCount,
        done,
        uploadsEnabled: storageConfigured(),
        // Carried through the redirect so a failed photo is explained on the
        // next screen rather than silently swallowed.
        error: typeof req.query.e === 'string' ? req.query.e.slice(0, 200) : null,
      };

      return pageHeaders(reply).send(intakePage(data, `/i/${req.params.token}`));
    },
  );

  // --- one answer ----------------------------------------------------------
  app.post<{ Params: { token: string } }>('/i/:token', async (req, reply) => {
    const resolved = resolve(req, reply);
    if (!resolved) return reply;

    const { tenantId, leadId } = resolved;
    const isMultipart = req.isMultipart?.() ?? false;

    let stepIndex = 0;
    let action = 'next';
    let value = '';
    const uploaded: unknown[] = [];
    let uploadError: string | null = null;

    if (isMultipart) {
      // Photos. Read the parts in order; the text fields ride along with them.
      let stored = 0;
      for await (const part of req.parts()) {
        if (part.type === 'field') {
          if (part.fieldname === 'step') stepIndex = Number(part.value) || 0;
          if (part.fieldname === 'action') action = String(part.value);
        } else if (part.fieldname === 'photos') {
          const buffer = await part.toBuffer().catch(() => null);
          if (!buffer || buffer.length === 0) continue;
          if (stored >= MAX_PHOTOS_PER_LEAD) {
            uploadError = `We can take ${MAX_PHOTOS_PER_LEAD} photos — the rest were not saved.`;
            continue;
          }
          if (!isAllowedImage(part.mimetype)) {
            uploadError = 'That file did not look like a photo, so it was not saved.';
            continue;
          }
          if (buffer.length > MAX_PHOTO_BYTES) {
            uploadError = 'That photo was too big to send. A smaller one works.';
            continue;
          }
          try {
            uploaded.push(await uploadIntakePhoto(tenantId, leadId, buffer, part.mimetype));
            stored++;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            req.log.error({ err: message, leadId }, 'intake photo upload failed');
            // Never a dead end: the customer keeps going, we lose the photo.
            uploadError = 'We could not save that photo, but everything else went through.';
          }
        }
      }
    } else {
      const body = (req.body ?? {}) as Record<string, string>;
      stepIndex = Number(body.step) || 0;
      action = typeof body.action === 'string' ? body.action : 'next';
      value = typeof body.value === 'string' ? body.value.trim() : '';
    }

    const step = INTAKE_STEPS[Math.max(0, Math.min(stepIndex, INTAKE_STEPS.length - 1))]!;
    const isLast = stepIndex >= INTAKE_STEPS.length - 1;

    await withTenant(tenantId, async (db) => {
      // Saved the moment it is given. A customer who gives up after three
      // questions has still told us three useful things.
      if (action !== 'skip' && value) {
        const column = COLUMN[step.key];
        if (column) {
          await db.query(`update leads set ${column} = $2 where id = $1`, [leadId, value.slice(0, 2000)]);
        } else if (step.key === 'equipment') {
          await db.query(
            `update leads set equipment = jsonb_build_object('description', $2::text) where id = $1`,
            [leadId, value.slice(0, 500)],
          );
        }
      }

      if (uploaded.length > 0) {
        await db.query(
          `update leads set photos = coalesce(photos, '[]'::jsonb) || $2::jsonb where id = $1`,
          [leadId, JSON.stringify(uploaded)],
        );
      }

      if (isLast) {
        await db.query(
          `update leads set intake_completed_at = coalesce(intake_completed_at, now())
            where id = $1`,
          [leadId],
        );
        await recordEvent(tenantId, 'lead.intake_completed', leadId, {}, db);
      }
    });

    logger.info(
      { tenantId, leadId, step: step.key, action, photos: uploaded.length },
      'intake answer saved',
    );

    // Post-then-redirect: a refresh re-runs the GET, never the write.
    const next = stepIndex + 1;
    const query = next >= INTAKE_STEPS.length ? 'done=1' : `step=${next}`;
    const suffix = uploadError ? `&e=${encodeURIComponent(uploadError)}` : '';
    return reply.code(303).header('location', `/i/${req.params.token}?${query}${suffix}`).send();
  });
}
