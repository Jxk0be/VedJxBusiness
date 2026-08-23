import { describe, it, expect } from 'vitest';
import {
  signToken,
  verifyToken,
  InvalidTokenError,
  TOKEN_TTL_DAYS,
  warnIfLinksAreLocal,
  publicUrlIsLocal,
  appLoginOrigin,
  appLoginUrl,
} from '../shared/src/tokens.js';
import { env } from '../shared/src/env.js';

const TENANT = '299b4747-07ce-41c3-90cf-a4a8ac88676d';
const LEAD = '86344e53-b8a9-448f-920e-4973f4ce800b';
const OTHER = 'f71f510a-73a2-4779-baec-6c0fb3947909';

function reason(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof InvalidTokenError ? err.reason : `unexpected: ${String(err)}`;
  }
  return 'no error thrown';
}

describe('report link tokens', () => {
  it('round-trips the tenant, the lead and the expiry', () => {
    const token = signToken('lead', TENANT, LEAD);
    const payload = verifyToken(token, 'lead');

    expect(payload.t).toBe(TENANT);
    expect(payload.e).toBe(LEAD);
    expect(payload.p).toBe('lead');
    const days = (payload.x * 1000 - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(TOKEN_TTL_DAYS - 1);
    expect(days).toBeLessThanOrEqual(TOKEN_TTL_DAYS);
  });

  // The token lands in the plain-text half of an email. Mail clients wrap long
  // URLs, and a wrapped URL is a dead link on the one feature that has to work.
  it('stays short enough to survive an email client', () => {
    expect(signToken('lead', TENANT, LEAD).length).toBeLessThan(100);
  });

  it('rejects a payload edited to point at another lead', () => {
    const token = signToken('lead', TENANT, LEAD);
    const [body, signature] = token.split('.') as [string, string];

    const forged = Buffer.from(body, 'base64url');
    Buffer.from(OTHER.replace(/-/g, ''), 'hex').copy(forged, 18);

    expect(reason(() => verifyToken(`${forged.toString('base64url')}.${signature}`, 'lead')))
      .toBe('bad_signature');
  });

  it('rejects a tampered signature, a truncated token and junk', () => {
    const token = signToken('lead', TENANT, LEAD);
    const [body, signature] = token.split('.') as [string, string];

    expect(reason(() => verifyToken(`${body}.${'A'.repeat(signature.length)}`, 'lead')))
      .toBe('bad_signature');
    expect(reason(() => verifyToken(body, 'lead'))).toBe('malformed');
    expect(reason(() => verifyToken('', 'lead'))).toBe('malformed');
    expect(reason(() => verifyToken('not.atoken', 'lead'))).toBe('malformed');
  });

  it('expires, and expiry cannot be extended by the holder', () => {
    const longAgo = new Date(Date.now() - (TOKEN_TTL_DAYS + 1) * 86_400_000);
    expect(reason(() => verifyToken(signToken('lead', TENANT, LEAD, { now: longAgo }), 'lead')))
      .toBe('expired');

    // Rewriting the expiry bytes breaks the signature rather than buying time.
    const token = signToken('lead', TENANT, LEAD, { now: longAgo });
    const [body, signature] = token.split('.') as [string, string];
    const stretched = Buffer.from(body, 'base64url');
    stretched.writeUInt32BE(Math.floor(Date.now() / 1000) + 86_400, 34);

    expect(reason(() => verifyToken(`${stretched.toString('base64url')}.${signature}`, 'lead')))
      .toBe('bad_signature');
  });

  // The intake link goes to a customer about tonight's problem, not to the
  // owner about their week. Minting one with the report TTL by accident would
  // leave a link to somebody's home address live for a month.
  it('gives the intake link a shorter life than the report links', () => {
    const lead = verifyToken(signToken('lead', TENANT, LEAD), 'lead');
    const intake = verifyToken(signToken('intake', TENANT, LEAD), 'intake');
    const days = (p: { x: number }) => Math.round((p.x * 1000 - Date.now()) / 86_400_000);

    expect(days(lead)).toBe(TOKEN_TTL_DAYS);
    expect(days(intake)).toBe(14);
  });

  it('signs differently for every lead', () => {
    expect(signToken('lead', TENANT, LEAD)).not.toBe(signToken('lead', TENANT, OTHER));
  });
});

describe('links that would be dead outside this machine', () => {
  // Two independent conditions, so count each by its own text rather than
  // counting warnings — one firing must not mask or inflate the other.
  const warnings = () => {
    const said: string[] = [];
    warnIfLinksAreLocal((message) => said.push(message));
    return said;
  };

  it('spots a localhost PUBLIC_API_URL', () => {
    // The default exists so the repo boots with no config. It is also how a
    // real customer got sent http://localhost:3000/i/... in an after-hours
    // reply, which is a dead link on the one thing that reply is offering.
    const dead = warnings().filter((m) => m.includes('dead for anyone else'));
    expect(dead).toHaveLength(publicUrlIsLocal() ? 1 : 0);
  });

  it('spots an API and an app on different sites', () => {
    const split = warnings().filter((m) => m.includes('different sites'));
    expect(split).toHaveLength(appLoginOrigin().rehomed ? 1 : 0);
  });
});

describe('the dashboard login link', () => {
  /** Last two labels, with every loopback spelling folded together. */
  const site = (hostname: string) => {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return 'localhost';
    return host.split('.').slice(-2).join('.');
  };

  it('is minted on a host that is same-site with APP_URL', () => {
    // This is the whole contract. /a/<token> sets the session cookie, the
    // cookie is SameSite=Lax, and the browser drops it on the redirect if the
    // two are on different sites — which reads as an infinite sign-in loop,
    // not as an auth error. It held once with the API on a tunnel and the app
    // on localhost, and it has to hold in every topology.
    const url = new URL(appLoginUrl(TENANT, LEAD));
    expect(site(url.hostname)).toBe(site(new URL(env.APP_URL).hostname));
  });

  it('uses the configured public URL when nothing needs rehoming', () => {
    const { origin, rehomed } = appLoginOrigin();
    if (!rehomed) expect(origin).toBe(env.PUBLIC_API_URL.replace(/\/+$/, ''));
    else expect(new URL(origin).hostname).toBe(new URL(env.APP_URL).hostname);
  });
});
