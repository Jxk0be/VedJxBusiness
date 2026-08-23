import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { env } from './env.js';

/**
 * Signed links for the Monday report.
 *
 * No password, no login, no session: the owner taps a row in an email he read
 * in a truck and lands on a page that can mark that one lead won. A password
 * would kill the feature — he would hit the reset flow once and never come
 * back — so the token *is* the credential, and it is scoped as tightly as the
 * job allows: one tenant, one lead, one purpose, thirty days.
 *
 * Stateless on purpose. A DB-backed token table would be one more thing to
 * clean up and one more query on a page that has to open instantly on bad
 * signal. Expiry is inside the signed payload, so it cannot be extended by
 * anyone holding the link.
 *
 * The payload is packed binary rather than JSON because the token ends up in
 * the plain-text half of an email, and a 230-character URL gets line-wrapped
 * by mail clients — which breaks the one link the whole feature depends on.
 * 38 packed bytes and a signature come to ~95 characters, which survives.
 */

export const TOKEN_TTL_DAYS = 30;

/**
 * How long each kind of link lives, keyed to the purpose rather than left to
 * whoever mints it.
 *
 * The report links go to the owner and stay useful for a month. The intake
 * link goes to a *customer* about a problem happening tonight, so it is short:
 * a link that still works in a month is a link sitting in a stranger's inbox
 * pointing at somebody's home address.
 */
const PURPOSE_TTL_DAYS: Record<TokenPurpose, number> = {
  lead: TOKEN_TTL_DAYS,
  quote: TOKEN_TTL_DAYS,
  intake: 14,
  // A login link mailed on demand is a credential sitting in an inbox, so it
  // is short. The one embedded in the Monday report is minted with the same
  // 30 days as every other link in that email — a link that dies before the
  // email it lives in is a support call, and that email already lets its
  // holder read every customer's phone number.
  app_login: 1,
  // The session itself. Ninety days because the alternative is a login prompt
  // for somebody who opens this once a week from a truck, and a login prompt
  // is how small-business dashboards die.
  app_session: 90,
};

export type TokenPurpose = 'lead' | 'quote' | 'intake' | 'app_login' | 'app_session';

/** On the wire as one byte, so the set is closed and versioned with V1. */
const PURPOSE_CODE: Record<TokenPurpose, number> = {
  lead: 1,
  quote: 2,
  intake: 3,
  app_login: 4,
  app_session: 5,
};
const PURPOSE_BY_CODE: Record<number, TokenPurpose> = {
  1: 'lead',
  2: 'quote',
  3: 'intake',
  4: 'app_login',
  5: 'app_session',
};

const VERSION = 1;
const PAYLOAD_BYTES = 38; // 1 version + 1 purpose + 16 tenant + 16 entity + 4 expiry

export interface TokenPayload {
  v: 1;
  p: TokenPurpose;
  /** tenant id */
  t: string;
  /** entity id (a lead, for now) */
  e: string;
  /** expiry, unix seconds */
  x: number;
}

export class TokenSecretMissingError extends Error {
  override readonly name = 'TokenSecretMissingError';
}

export type TokenFailure = 'malformed' | 'bad_signature' | 'expired' | 'wrong_purpose';

export class InvalidTokenError extends Error {
  override readonly name = 'InvalidTokenError';
  constructor(readonly reason: TokenFailure) {
    super(`Invalid link: ${reason}`);
  }
}

/**
 * Refusing to sign without a secret is deliberate. A default would mean every
 * install shares one, and anyone who read this file could mark another
 * business's leads won and read their customers' phone numbers.
 */
function secret(): Buffer {
  if (!env.LEAD_LINK_SECRET) {
    throw new TokenSecretMissingError(
      'LEAD_LINK_SECRET is not set, so report links cannot be signed.\n' +
        'Generate one and put it in .env:\n' +
        '  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
    );
  }
  return Buffer.from(env.LEAD_LINK_SECRET, 'utf8');
}

/** A fresh secret, for the generate-one-and-paste-it path. */
export function generateLinkSecret(): string {
  return randomBytes(32).toString('hex');
}

function sign(body: Buffer): Buffer {
  return createHmac('sha256', secret()).update(body).digest();
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidToBytes(value: string): Buffer {
  if (!UUID_RE.test(value)) throw new TypeError(`Not a uuid: ${value}`);
  return Buffer.from(value.replace(/-/g, ''), 'hex');
}

function bytesToUuid(buf: Buffer): string {
  const hex = buf.toString('hex');
  return [
    hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32),
  ].join('-');
}

export function signToken(
  purpose: TokenPurpose,
  tenantId: string,
  entityId: string,
  opts: { ttlDays?: number; now?: Date } = {},
): string {
  const now = opts.now ?? new Date();
  const ttlDays = opts.ttlDays ?? PURPOSE_TTL_DAYS[purpose] ?? TOKEN_TTL_DAYS;
  const expiry = Math.floor(now.getTime() / 1000) + ttlDays * 86_400;

  const body = Buffer.alloc(PAYLOAD_BYTES);
  body.writeUInt8(VERSION, 0);
  body.writeUInt8(PURPOSE_CODE[purpose], 1);
  uuidToBytes(tenantId).copy(body, 2);
  uuidToBytes(entityId).copy(body, 18);
  body.writeUInt32BE(expiry, 34);

  return `${body.toString('base64url')}.${sign(body).toString('base64url')}`;
}

/**
 * Verify signature first, then expiry, then purpose.
 *
 * Order matters: reading anything out of an unsigned payload — even to decide
 * what error to show — treats attacker input as trusted.
 */
export function verifyToken(
  token: string,
  expected: TokenPurpose | TokenPurpose[],
): TokenPayload {
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new InvalidTokenError('malformed');

  const body = Buffer.from(parts[0]!, 'base64url');
  if (body.length !== PAYLOAD_BYTES) throw new InvalidTokenError('malformed');

  const given = Buffer.from(parts[1]!, 'base64url');
  const expectedSig = sign(body);
  if (given.length !== expectedSig.length || !timingSafeEqual(given, expectedSig)) {
    throw new InvalidTokenError('bad_signature');
  }

  if (body.readUInt8(0) !== VERSION) throw new InvalidTokenError('malformed');
  const purpose = PURPOSE_BY_CODE[body.readUInt8(1)];
  if (!purpose) throw new InvalidTokenError('malformed');

  const expiry = body.readUInt32BE(34);
  if (expiry * 1000 <= Date.now()) throw new InvalidTokenError('expired');
  const allowed = Array.isArray(expected) ? expected : [expected];
  if (!allowed.includes(purpose)) throw new InvalidTokenError('wrong_purpose');

  return {
    v: VERSION,
    p: purpose,
    t: bytesToUuid(body.subarray(2, 18)),
    e: bytesToUuid(body.subarray(18, 34)),
    x: expiry,
  };
}

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i;

/**
 * Whether the links we mint would be dead outside this machine.
 *
 * `PUBLIC_API_URL` defaults to localhost so the repo boots with no config, and
 * that default is fine right up until a real reply goes to a real customer
 * carrying `http://localhost:3000/i/...` — a dead link on the one feature the
 * after-hours reply exists to offer. Checked at boot and said loudly, because
 * nothing about the send path can tell the difference.
 */
export function publicUrlIsLocal(): boolean {
  return LOCAL.test(env.PUBLIC_API_URL);
}

export function warnIfLinksAreLocal(warn: (message: string) => void): void {
  const login = appLoginOrigin();
  if (login.rehomed) {
    warn(
      `PUBLIC_API_URL and APP_URL are on different sites, so dashboard login links ` +
        `are minted on ${login.origin} — local-only. Same registrable domain in production.`,
    );
  }
  if (!publicUrlIsLocal()) return;
  warn(
    `PUBLIC_API_URL is ${env.PUBLIC_API_URL}, so every link in outgoing mail — ` +
      'the after-hours intake page, the Monday report rows, the dashboard login — ' +
      'points at this machine and is dead for anyone else. Fine locally; set it to ' +
      'your ngrok or public URL before sending anything to a real customer.',
  );
}

/**
 * Last two labels of a hostname — an approximation of the registrable domain.
 *
 * Exact would mean shipping the public suffix list, which is a dependency and
 * a monthly update for a check whose only job is to catch two hosts that are
 * obviously unrelated. Erring toward "different" is the safe direction: the
 * worst case is a login link on the app's own host, which always works.
 */
function siteOf(hostname: string): string {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return 'localhost';
  return host.split('.').slice(-2).join('.');
}

/**
 * Where a dashboard login link must point.
 *
 * `/a/<token>` sets the session cookie, and a cookie set by one host is only
 * sent to that host — so the origin that handles the magic link has to be
 * same-site with `APP_URL`, or the browser drops it on the redirect and the
 * app opens to the sign-in box again. Forever: the loop looks like a broken
 * token, and is really a cookie that was never sent.
 *
 * In production this is a non-event — api.frontedesk.com and app.frontedesk.com
 * are one site. It fires in development, where the API is on a tunnel and the
 * app is on localhost, and the fix is to mint the link on the API as reached
 * from the app's own host. That link is local-only, which is correct: it is a
 * link to a dashboard that is also local-only.
 */
export function appLoginOrigin(): { origin: string; rehomed: boolean } {
  const trimmed = env.PUBLIC_API_URL.replace(/\/+$/, '');
  let api: URL;
  let app: URL;
  try {
    api = new URL(env.PUBLIC_API_URL);
    app = new URL(env.APP_URL);
  } catch {
    return { origin: trimmed, rehomed: false };
  }
  if (siteOf(api.hostname) === siteOf(app.hostname)) return { origin: trimmed, rehomed: false };
  // The app's scheme, not the API's: the API on the app's host is the local
  // one, and a tunnel being https says nothing about what localhost speaks.
  return { origin: `${app.protocol}//${app.hostname}:${env.PORT}`, rehomed: true };
}

function linkUrl(purpose: TokenPurpose, tenantId: string, id: string, opts?: { now?: Date }) {
  return `${env.PUBLIC_API_URL.replace(/\/+$/, '')}/r/${signToken(purpose, tenantId, id, opts)}`;
}

/** The URL that goes in a report row. */
export function leadLinkUrl(tenantId: string, leadId: string, opts?: { now?: Date }): string {
  return linkUrl('lead', tenantId, leadId, opts);
}

/** Same idea for an outstanding estimate. */
export function quoteLinkUrl(tenantId: string, quoteId: string, opts?: { now?: Date }): string {
  return linkUrl('quote', tenantId, quoteId, opts);
}

/**
 * The after-hours intake page, at /i/ rather than /r/.
 *
 * Shorter TTL than the report links on purpose: this one goes to a *customer*,
 * not the owner, and it is only useful while the job is still live. Fourteen
 * days is generous for "tell us about the thing that broke tonight".
 */
export function intakeLinkUrl(tenantId: string, leadId: string, opts?: { now?: Date }): string {
  return `${env.PUBLIC_API_URL.replace(/\/+$/, '')}/i/${signToken('intake', tenantId, leadId, opts)}`;
}

/**
 * The magic link into the owner dashboard, at /a/.
 *
 * Lands on the API rather than the app: the API verifies the token, sets the
 * session cookie and redirects. A cookie can only be set by the origin it
 * belongs to, and the app is static files that cannot set one.
 *
 * The origin comes from `appLoginOrigin()` rather than straight from
 * PUBLIC_API_URL — this is the one link whose host must be same-site with
 * APP_URL, because it is the one link that sets a cookie.
 *
 * `ttlDays` is the caller's choice because the two callers are genuinely
 * different — a link mailed on request lives a day, the one printed in the
 * Monday report lives as long as that report's other links.
 */
export function appLoginUrl(
  tenantId: string,
  ownerUserId: string,
  opts: { ttlDays?: number; now?: Date } = {},
): string {
  return `${appLoginOrigin().origin}/a/${signToken('app_login', tenantId, ownerUserId, opts)}`;
}

/** The cookie value. Not a URL — it never appears in one. */
export function appSessionToken(
  tenantId: string,
  ownerUserId: string,
  opts: { ttlDays?: number; now?: Date } = {},
): string {
  return signToken('app_session', tenantId, ownerUserId, opts);
}
