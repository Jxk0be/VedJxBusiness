import { env, logger } from '@leadline/shared';

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export type TurnstileVerdict = 'pass' | 'fail' | 'skipped';

/**
 * Verify a Cloudflare Turnstile token.
 *
 * Fails **open** when Turnstile is not configured, and when Cloudflare itself
 * is unreachable. Spam that gets through costs a fraction of a cent of Haiku
 * and an eyebrow raise; a dropped lead costs the client a job and costs you the
 * client. The honeypot still runs either way.
 */
export async function verifyTurnstile(token: string | undefined, ip?: string): Promise<TurnstileVerdict> {
  if (!env.TURNSTILE_SECRET_KEY) return 'skipped';
  if (!token) return 'fail';

  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token });
  if (ip) body.set('remoteip', ip);

  try {
    const res = await fetch(VERIFY_URL, {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(5000),
    });
    const json = (await res.json()) as { success?: boolean; 'error-codes'?: string[] };
    if (json.success) return 'pass';
    logger.warn({ errors: json['error-codes'] }, 'turnstile rejected a token');
    return 'fail';
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'turnstile unreachable, allowing submission through',
    );
    return 'skipped';
  }
}
