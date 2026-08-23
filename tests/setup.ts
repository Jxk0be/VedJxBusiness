import { afterAll } from 'vitest';
import { config } from 'dotenv';

config({ path: new URL('../.env', import.meta.url).pathname, quiet: true });

// Report links are signed, and the suite exercises signing. A fixed test key
// keeps `pnpm test` working on a clone whose .env has no LEAD_LINK_SECRET yet,
// without ever becoming a default the app itself could fall back to.
// Falsy rather than ??=: a key present but blank in .env (RESEND_WEBHOOK_SECRET=)
// is an empty string, which ??= will not replace, and which the app then reads
// as unset. The suite must not care which of the two it is.
if (!process.env.LEAD_LINK_SECRET) {
  process.env.LEAD_LINK_SECRET = 'test-only-lead-link-secret-not-for-any-real-use';
}

// Same reasoning for inbound mail: the sender-allowlist check is the security
// boundary of phase 06, and a suite that skips it because a secret is missing
// is worse than no suite at all.
if (!process.env.RESEND_WEBHOOK_SECRET) {
  process.env.RESEND_WEBHOOK_SECRET = 'whsec_bGVhZGxpbmUtdGVzdC13ZWJob29rLXNpZ25pbmcta2V5';
}
if (!process.env.RESEND_INBOUND_WEBHOOK_SECRET) {
  process.env.RESEND_INBOUND_WEBHOOK_SECRET = process.env.RESEND_WEBHOOK_SECRET;
}

// The inbound route falls back to the delivery secret when they share one, so
// this covers both webhooks. INBOUND_REPLIES_ENABLED is deliberately left at
// its default of false - the suite asserts that default explicitly.

// The ops API declines to register without a token, so the suite would be
// asserting 404s instead of 401s. Same falsy check as above: ADMIN_TOKEN= in
// .env is an empty string, not an absent key.
if (!process.env.ADMIN_TOKEN) {
  process.env.ADMIN_TOKEN = 'test-only-admin-token-not-for-any-real-use';
}

// One pool per test file, closed once when that file is done. Individual
// suites must not close it — a second suite in the same file would then find
// a dead pool.
afterAll(async () => {
  const { closePool } = await import('../shared/src/db.js');
  await closePool();
});
