/**
 * Sends one real email through the whole path — tenant lookup, verified-domain
 * check, From/Reply-To construction, messages row, Resend.
 *
 *   pnpm mail:test <tenant-slug> <your@email.com>
 *
 * Then open it in Gmail, hit "Show original", and confirm all three of SPF,
 * DKIM and DMARC say PASS. That is the phase 02 acceptance test, and it is the
 * difference between a product that feels real and one that lands in spam.
 */
import { sendEmail, idempotencyKeyFor, sql, closePool } from '../shared/src/index.js';

const html = (name: string) => `
<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.6;color:#12171b">
  <p>Hi there,</p>
  <p>Thanks for reaching out to ${name}. This is a test message confirming that
     mail from this domain is set up correctly.</p>
  <p>If you can read this in your inbox rather than your spam folder, the DNS
     records are doing their job.</p>
  <p>&mdash; ${name}</p>
</div>`;

const text = (name: string) =>
  [
    'Hi there,',
    '',
    `Thanks for reaching out to ${name}. This is a test message confirming that`,
    'mail from this domain is set up correctly.',
    '',
    'If you can read this in your inbox rather than your spam folder, the DNS',
    'records are doing their job.',
    '',
    `-- ${name}`,
  ].join('\n');

async function main(): Promise<void> {
  const [slug, to] = process.argv.slice(2);
  if (!slug || !to) {
    console.error('Usage: pnpm mail:test <tenant-slug> <your@email.com>');
    process.exit(1);
  }

  const [tenant] = await sql<{ id: string; name: string }>(
    'select id, name from tenants where slug = $1',
    [slug],
  );
  if (!tenant) {
    console.error(`No tenant with slug "${slug}".`);
    process.exit(1);
  }

  const result = await sendEmail({
    tenantId: tenant.id,
    to,
    subject: `Test from ${tenant.name}`,
    html: html(tenant.name),
    text: text(tenant.name),
    // Timestamped so repeated runs actually send instead of being deduped.
    idempotencyKey: idempotencyKeyFor(['mail:test', tenant.id, to, Date.now()]),
    tags: { kind: 'deliverability_test' },
  });

  console.log(`\nSent.\n  message   ${result.messageId}\n  provider  ${result.providerMessageId}`);
  console.log(`
Now open it in Gmail and click the three dots -> "Show original".
You want all three of these to read PASS:

  SPF:   PASS with domain ...
  DKIM:  PASS with domain ...
  DMARC: PASS

Anything else and mail will eventually land in spam, no matter how good the
copy is.
`);
}

main()
  .then(closePool)
  .catch(async (err) => {
    console.error('\n' + (err instanceof Error ? err.message : String(err)));
    await closePool().catch(() => {});
    process.exit(1);
  });
