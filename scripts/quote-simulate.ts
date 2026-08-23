/**
 * Run a BCC'd estimate through the real ingestion path, locally.
 *
 *   pnpm quote:simulate <tenant-slug>              extract and schedule
 *   pnpm quote:simulate <tenant-slug> --send-now   also send follow-up #1
 *   pnpm quote:simulate <tenant-slug> --vague      pretend the model was unsure
 *   pnpm quote:simulate <tenant-slug> --reply      pretend the customer replied
 *
 * Resend inbound needs an MX record and a public webhook URL, neither of which
 * exists on a laptop. So this stubs exactly one thing — the call that fetches
 * the received message from Resend — and runs everything else for real: the
 * same handler, the same Haiku extraction, the same scheduling, the same
 * database. What you see here is what will happen when the DNS is live.
 */
import { randomUUID } from 'node:crypto';
import { sql, withAdmin, withTenant, closePool } from '../shared/src/db.js';
import { env } from '../shared/src/env.js';
import { logger } from '../shared/src/logger.js';
import { weekdayOf } from '../shared/src/quotes.js';
import { createIngestQuote } from '../worker/src/handlers/ingest-quote.js';
import { createSendFollowUp } from '../worker/src/handlers/send-follow-up.js';
import type { ReceivedEmail } from '../shared/src/inbound.js';
import type { Job } from '../shared/src/types.js';

const ESTIMATE = `Hi Dana,

Good to meet you Tuesday. Here is the estimate for replacing the furnace and
getting the upstairs runs sorted out.

  Carrier 96% two-stage furnace, 80k BTU, installed        $6,850.00
  Replace the return in the upstairs hallway                 $1,150.00
  New media filter cabinet                                     $450.00
  Permit and inspection                                        $   0.00
  ------------------------------------------------------------------
  Total                                                      $8,450.00

That includes hauling the old unit away and the 10 year parts warranty. The
price holds for 30 days. We could get it in next week if you want to move on it.

Give us a shout with any questions.

Joe
Volunteer Heating & Air`;

function customerAddress(): string {
  const base = env.DEV_TEST_EMAIL;
  if (!base) return 'dana@example.com';
  const [user, domain] = base.split('@');
  return `${user}+customer@${domain}`;
}

function fakeJob<P>(tenantId: string, type: string, payload: P): Job<P> {
  return {
    id: randomUUID(),
    tenant_id: tenantId,
    type,
    payload,
    status: 'running',
    attempts: 1,
    max_attempts: 5,
    run_after: new Date(),
    last_error: null,
    created_at: new Date(),
  } as Job<P>;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const slug = args.find((a) => !a.startsWith('--'));
  const sendNow = args.includes('--send-now');
  const vague = args.includes('--vague');
  const withReply = args.includes('--reply');

  if (!slug) {
    console.error('Usage: pnpm quote:simulate <tenant-slug> [--send-now] [--vague] [--reply]');
    process.exit(1);
  }

  const [tenant] = await sql<{
    id: string; name: string; timezone: string; owner_emails: string[]; inbound_address: string | null;
  }>(
    `select t.id, t.name, t.inbound_address,
            bp.timezone, bp.owner_emails
       from tenants t join business_profiles bp on bp.tenant_id = t.id
      where t.slug = $1`,
    [slug],
  );
  if (!tenant) {
    console.error(`No tenant with slug "${slug}". Run pnpm seed first.`);
    process.exit(1);
  }

  const bcc = tenant.inbound_address ?? `${slug}@${env.QUOTES_DOMAIN}`;
  const owner = tenant.owner_emails?.[0] ?? 'owner@example.com';
  const customer = customerAddress();
  const emailId = `sim_${randomUUID().slice(0, 12)}`;

  console.log(`\nTenant     ${tenant.name} (${slug})`);
  console.log(`BCC to     ${bcc}`);
  console.log(`From       ${owner}`);
  console.log(`To         ${customer}`);
  console.log(`Timezone   ${tenant.timezone}`);

  const email: ReceivedEmail = {
    id: emailId,
    from: `${tenant.name} <${owner}>`,
    to: [customer],
    cc: [],
    bcc: [bcc],
    received_for: [bcc],
    subject: 'Your furnace estimate',
    text: ESTIMATE,
    html: null,
    message_id: `<${randomUUID()}@mail.local>`,
    headers: { date: new Date().toUTCString() },
    attachments: [],
  };

  // Record the inbound row the webhook would have written, so the ingestion
  // path sees exactly the state it would see in production.
  await withAdmin((db) =>
    db.query(
      `insert into inbound_emails (tenant_id, provider_id, from_address, to_addresses,
                                   received_for, message_id, subject, outcome)
       values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, 'accepted')
       on conflict (provider_id) do nothing`,
      [tenant.id, emailId, owner, JSON.stringify([customer]), JSON.stringify([bcc]),
       email.message_id, email.subject],
    ),
  );

  console.log('\n--- extracting (real Haiku call) ---------------------------------');

  const started = Date.now();
  await withTenant(tenant.id, (db) =>
    createIngestQuote({
      // The only stub: Resend is not going to hand us a message that never
      // passed through it.
      fetchEmail: async () => email,
      ...(vague
        ? {
            extract: async () => ({
              customer_name: null,
              customer_email: null,
              amount_cents: null,
              service: 'Furnace installation',
              confidence: 0.35,
              reasoning: 'Two totals appeared and it may be an invoice for finished work.',
            }),
          }
        : {}),
    })({
      db,
      job: fakeJob(tenant.id, 'ingest_quote', { emailId }) as never,
      log: logger,
    } as never),
  );

  const [quote] = await sql<{
    id: string; customer_name: string | null; customer_email: string | null;
    amount_cents: number | null; service: string | null; confidence: number;
    needs_review: boolean; subject: string | null;
  }>(
    `select id, customer_name, customer_email, amount_cents, service,
            confidence, needs_review, subject
       from quotes where source_email_id = $1`,
    [emailId],
  );

  if (!quote) {
    console.error('No quote was created. Check the worker log above.');
    process.exit(1);
  }

  console.log(`  read in    ${Date.now() - started}ms`);
  console.log(`  customer   ${quote.customer_name ?? '(not found)'} <${quote.customer_email ?? 'none'}>`);
  console.log(`  service    ${quote.service ?? '(not found)'}`);
  console.log(
    `  total      ${quote.amount_cents === null ? '(not found)' : '$' + (quote.amount_cents / 100).toLocaleString('en-US')}`,
  );
  console.log(`  certainty  ${Math.round(Number(quote.confidence) * 100)}%`);

  if (quote.needs_review) {
    console.log('\n  Below the confidence floor, so no follow-ups were scheduled and the');
    console.log(`  owner was emailed to confirm. Check ${owner}.`);
    return;
  }

  const steps = await sql<{ sequence_step: number; scheduled_for: Date; status: string }>(
    `select sequence_step, scheduled_for, status from follow_ups
      where quote_id = $1 order by sequence_step`,
    [quote.id],
  );

  console.log('\n--- follow-ups scheduled -----------------------------------------');
  for (const s of steps) {
    const local = new Intl.DateTimeFormat('en-US', {
      timeZone: tenant.timezone, dateStyle: 'medium', timeStyle: 'short',
    }).format(s.scheduled_for);
    console.log(
      `  step ${s.sequence_step}   ${weekdayOf(s.scheduled_for, tenant.timezone)} ${local}   (${s.status})`,
    );
  }

  if (withReply) {
    await withAdmin((db) =>
      db.query(
        `insert into messages (tenant_id, direction, channel, subject, body, in_reply_to)
         values ($1, 'inbound', 'email', 'Re: Your furnace estimate',
                 'Looks good - can you do it the week after next?', $2)`,
        [tenant.id, email.message_id],
      ),
    );
    console.log('\n  Pretended the customer replied.');
  }

  if (!sendNow) {
    console.log('\nNothing was emailed. Re-run with --send-now to fire follow-up #1.');
    return;
  }

  console.log('\n--- sending follow-up #1 (real send) ------------------------------');
  const [first] = await sql<{ id: string }>(
    `select id from follow_ups where quote_id = $1 order by sequence_step limit 1`,
    [quote.id],
  );

  await withTenant(tenant.id, (db) =>
    createSendFollowUp()({
      db,
      job: fakeJob(tenant.id, 'send_follow_up', {
        followUpId: first!.id, quoteId: quote.id, step: 1,
      }) as never,
      log: logger,
    } as never),
  );

  const [after] = await sql<{ status: string; skipped_reason: string | null }>(
    `select status, skipped_reason from follow_ups where id = $1`,
    [first!.id],
  );
  console.log(`  step 1 is now: ${after!.status}${after!.skipped_reason ? ` (${after!.skipped_reason})` : ''}`);
  if (after!.status === 'sent') console.log(`  check ${customer}`);
}

main()
  .then(closePool)
  .catch(async (err) => {
    console.error(err);
    await closePool().catch(() => {});
    process.exit(1);
  });
