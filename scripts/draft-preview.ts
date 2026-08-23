/**
 * Runs the model against real leads and prints what it would send, without
 * sending anything.
 *
 *   pnpm draft:preview <tenant-slug> [count]
 *
 * This is the tool for the phase 04 acceptance test: read twenty of these and
 * decide whether you would sign your name to all twenty. Nothing else in the
 * build matters as much as the answer to that.
 */
import { sql, closePool, draftLeadReply, checkReply, violationSummary } from '../shared/src/index.js';
import type { BusinessProfile, Lead } from '../shared/src/types.js';

const DIVIDER = '-'.repeat(74);

async function main(): Promise<void> {
  const [slug, countArg] = process.argv.slice(2);
  if (!slug) {
    console.error('Usage: pnpm draft:preview <tenant-slug> [count]');
    process.exit(1);
  }
  const count = Number(countArg ?? 5);

  const [tenant] = await sql<{ id: string; name: string; profile: BusinessProfile }>(
    `select t.id, t.name, to_jsonb(bp.*) as profile
       from tenants t join business_profiles bp on bp.tenant_id = t.id
      where t.slug = $1`,
    [slug],
  );
  if (!tenant) {
    console.error(`No tenant with slug "${slug}".`);
    process.exit(1);
  }

  const leads = await sql<Lead>(
    `select * from leads where tenant_id = $1 order by received_at desc limit $2`,
    [tenant.id, count],
  );
  if (leads.length === 0) {
    console.error('That tenant has no leads yet.');
    process.exit(1);
  }

  let blocked = 0;

  for (const lead of leads) {
    console.log(`\n${DIVIDER}`);
    console.log(`LEAD  ${lead.name ?? '(no name)'}  <${lead.email ?? 'no email'}>`);
    console.log(`      ${(lead.message ?? '').replace(/\s+/g, ' ').slice(0, 200)}`);
    console.log(DIVIDER);

    const started = Date.now();
    try {
      const draft = await draftLeadReply({
        businessName: tenant.name,
        profile: tenant.profile,
        lead,
      });

      const violations = checkReply(draft.reply_text, draft.reply_html);
      const words = draft.reply_text.trim().split(/\s+/).length;

      console.log(
        `  ${draft.urgency.toUpperCase()} · ${draft.service_type} · value ${draft.est_value_band}` +
          `${draft.is_spam ? ' · SPAM' : ''} · ${words} words · ${Date.now() - started}ms`,
      );
      console.log(`  asks: ${draft.qualifying_question}`);
      console.log('');
      for (const line of draft.reply_text.split('\n')) console.log(`  ${line}`);

      if (violations.length > 0) {
        blocked++;
        console.log(`\n  BLOCKED — ${violationSummary(violations)}`);
        console.log('  The owner would get a plain notification instead.');
      }
    } catch (err) {
      blocked++;
      console.log(`  MODEL FAILED — ${err instanceof Error ? err.message : String(err)}`);
      console.log('  The owner would get a plain notification instead.');
    }
  }

  console.log(`\n${DIVIDER}`);
  console.log(`${leads.length} drafted, ${blocked} would be withheld.`);
  console.log('Nothing was sent.');
}

main()
  .then(closePool)
  .catch(async (err) => {
    console.error(err instanceof Error ? err.message : err);
    await closePool().catch(() => {});
    process.exit(1);
  });
