/**
 * Passwordless access to the owner's dashboard.
 *
 * No password anywhere in the system, and that is a product decision rather
 * than a security one: an owner-operator who meets a password field will hit
 * the reset flow once and never come back, and a dashboard nobody opens is a
 * subscription that gets cancelled in month seven. The magic link *is* the
 * credential.
 *
 * The threat model is honest about what that means. Whoever holds the owner's
 * inbox can already read every lead — the notification emails contain them,
 * and the Monday report has thirty-day links that mark jobs won. A login link
 * in that same inbox is the same order of trust, not a new one.
 *
 * What that buys in exchange: the token is signed, scoped to one tenant and
 * one person, and expires. The role is read from the database on every
 * request, never from the token, so removing somebody's access takes effect on
 * their next tap rather than in ninety days.
 */
import { sendEmail, idempotencyKeyFor } from './email.js';
import { withAdmin, withTenant, type Db } from './db.js';
import { recordEvent } from './jobs.js';
import { logger } from './logger.js';
import { appLoginUrl, verifyToken, InvalidTokenError, type TokenFailure } from './tokens.js';
import { escapeHtml } from './report-email.js';

export type OwnerRole = 'owner' | 'staff';

export interface OwnerUser {
  id: string;
  tenantId: string;
  email: string;
  role: OwnerRole;
  name: string | null;
  disabledAt: Date | null;
}

export interface OwnerSession {
  user: OwnerUser;
  tenantId: string;
  businessName: string;
  /** Seconds left on the token, so the API can decide whether to reissue. */
  expiresIn: number;
}

/**
 * Look up an address across every tenant.
 *
 * The one query in the whole app that is not tenant-scoped, and it has to be:
 * "email me a link" arrives with an address and nothing else. It returns ids
 * only, never content, and the caller immediately drops back into
 * `withTenant()` for everything that follows.
 *
 * An address with access to two businesses gets a link for each. Rare, but the
 * alternative is silently picking one for them.
 */
export async function ownerUsersByEmail(email: string): Promise<OwnerUser[]> {
  return withAdmin(async (db) => {
    const { rows } = await db.query<OwnerUser>(
      `select u.id,
              u.tenant_id   as "tenantId",
              u.email,
              u.role,
              u.name,
              u.disabled_at as "disabledAt"
         from owner_users u
         join tenants t on t.id = u.tenant_id
        where lower(u.email) = lower($1)
          and u.disabled_at is null
          and t.status <> 'cancelled'`,
      [email.trim()],
    );
    return rows;
  });
}

/** Load one user inside an existing tenant transaction. */
export async function ownerUserById(db: Db, id: string): Promise<OwnerUser | null> {
  const { rows } = await db.query<OwnerUser>(
    `select id, tenant_id as "tenantId", email, role, name, disabled_at as "disabledAt"
       from owner_users where id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export class SessionInvalidError extends Error {
  override readonly name = 'SessionInvalidError';
  constructor(readonly reason: TokenFailure | 'unknown_user' | 'disabled') {
    super(`Session rejected: ${reason}`);
  }
}

/**
 * Turn a cookie into a person.
 *
 * Verifies the signature, then re-reads the user from the database. Both
 * halves matter: the signature proves the token was minted here, and the row
 * proves the person still has access — a token stays valid for ninety days,
 * and access has to be revocable inside that.
 */
async function resolvePrincipal(
  token: string,
  purpose: 'app_session' | 'app_login',
): Promise<OwnerSession> {
  let payload;
  try {
    payload = verifyToken(token, purpose);
  } catch (err) {
    throw new SessionInvalidError(err instanceof InvalidTokenError ? err.reason : 'malformed');
  }

  const resolved = await withTenant(payload.t, async (db) => {
    const user = await ownerUserById(db, payload.e);
    if (!user) return null;
    const { rows } = await db.query<{ name: string }>(
      `select name from tenants where id = public.current_tenant_id()`,
    );
    return { user, businessName: rows[0]?.name ?? '' };
  });

  if (!resolved) throw new SessionInvalidError('unknown_user');
  if (resolved.user.disabledAt) throw new SessionInvalidError('disabled');

  return {
    user: resolved.user,
    tenantId: payload.t,
    businessName: resolved.businessName,
    expiresIn: payload.x - Math.floor(Date.now() / 1000),
  };
}

export const resolveSession = (token: string) => resolvePrincipal(token, 'app_session');

/** Verify a magic link and return who it belongs to. Does not mint a session. */
export const resolveLoginToken = (token: string) => resolvePrincipal(token, 'app_login');

/**
 * Stamp the login.
 *
 * This is the whole of the "lightweight event log" the guide asks for. Login
 * frequency is a churn signal — a client who has not opened the dashboard in a
 * month is a cancellation forming — and it belongs in the internal digest, not
 * in a table nobody reads.
 */
export async function recordLogin(tenantId: string, userId: string): Promise<void> {
  await withTenant(tenantId, async (db) => {
    await db.query(
      `update owner_users
          set last_login_at = now(), login_count = login_count + 1
        where id = $1`,
      [userId],
    );
    await recordEvent(tenantId, 'app.login', userId, {}, db);
  });
}

/** Which part of the one screen they opened. Throttled by the client. */
export async function recordAppView(
  tenantId: string,
  userId: string,
  section: string,
): Promise<void> {
  await withTenant(tenantId, (db) =>
    recordEvent(tenantId, 'app.view', userId, { section }, db),
  );
}

// ---------------------------------------------------------------------------
// The email
// ---------------------------------------------------------------------------

function loginEmail(businessName: string, url: string, brandColor: string | null) {
  const colour = brandColor && /^#[0-9a-f]{6}$/i.test(brandColor) ? brandColor : '#0E4C6B';
  const text = [
    `Here is your link into the ${businessName} dashboard:`,
    '',
    url,
    '',
    'It opens without a password and stays signed in on this device for 90 days.',
    'The link itself stops working in 24 hours.',
    '',
    'If you did not ask for this, you can ignore it — nothing has changed.',
  ].join('\n');

  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:16px;line-height:1.6;color:#12171b">
  <p>Here is your link into the <strong>${escapeHtml(businessName)}</strong> dashboard.</p>
  <p style="margin:26px 0">
    <a href="${escapeHtml(url)}"
       style="background:${colour};color:#fff;text-decoration:none;padding:14px 22px;border-radius:4px;display:inline-block;font-weight:600">
      Open my dashboard
    </a>
  </p>
  <p style="color:#54616c;font-size:14px">
    No password. It stays signed in on this device for 90 days, and the link
    above stops working in 24 hours.
  </p>
  <p style="color:#54616c;font-size:14px">
    If you did not ask for this, ignore it — nothing has changed.
  </p>
</div>`;

  return { text, html };
}

export interface SendLoginLinkResult {
  sent: number;
  /** Never surfaced to the caller of the endpoint. See the note below. */
  matched: number;
}

/**
 * Mail a login link, if that address has access.
 *
 * The endpoint above this always answers the same way whether or not the
 * address exists. Telling a stranger "no account here" turns the box into a
 * way to enumerate which local businesses are clients, which is a list worth
 * something to a competitor and worth nothing to us.
 */
export async function sendLoginLink(
  email: string,
  deps: { send?: typeof sendEmail } = {},
): Promise<SendLoginLinkResult> {
  const send = deps.send ?? sendEmail;
  const users = await ownerUsersByEmail(email);
  let sent = 0;

  for (const user of users) {
    const context = await withTenant(user.tenantId, async (db) => {
      const { rows } = await db.query<{ name: string; brand_color: string | null }>(
        `select t.name, bp.brand_color
           from tenants t
           left join business_profiles bp on bp.tenant_id = t.id
          where t.id = public.current_tenant_id()`,
      );
      return rows[0] ?? null;
    });
    if (!context) continue;

    const body = loginEmail(context.name, appLoginUrl(user.tenantId, user.id), context.brand_color);

    try {
      await send({
        tenantId: user.tenantId,
        to: user.email,
        subject: `Your ${context.name} dashboard link`,
        html: body.html,
        text: body.text,
        // One link per address per minute. A second tap on a slow connection
        // is the same request; a script hammering the box is not a mail flood.
        idempotencyKey: idempotencyKeyFor([
          'app_login',
          user.id,
          Math.floor(Date.now() / 60_000),
        ]),
        tags: { kind: 'app_login' },
      });
      sent++;
      await recordEvent(user.tenantId, 'app.login_link_sent', user.id, {});
    } catch (err) {
      // A tenant whose domain is unverified or paused cannot send. That is not
      // something to tell whoever typed the address.
      logger.warn(
        { tenant: user.tenantId, err: err instanceof Error ? err.message : String(err) },
        'could not send owner login link',
      );
    }
  }

  return { sent, matched: users.length };
}
