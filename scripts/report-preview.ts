/**
 * Builds a real Monday report and writes it to a file. Sends nothing.
 *
 *   pnpm report:preview <tenant-slug>              last week, real data
 *   pnpm report:preview <tenant-slug> --seed-data  two weeks of fixtures first
 *   pnpm report:preview <tenant-slug> --at 2026-08-24T12:00:00Z
 *
 * The phase 05 acceptance test is "does this read well on a phone", and the
 * only way to answer it is to open the thing. --seed-data lays down two weeks
 * of leads across the seed tenant so the report has after-hours arrivals, a
 * won job with a value, leads still waiting, and a week to compare against.
 */
import { config as loadEnv } from 'dotenv';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
loadEnv({ path: path.resolve(here, '../.env'), quiet: true });

// A preview with no secret still has to render, so borrow one for this process
// only. Set before shared/env.ts is imported, and only when .env has none.
let ephemeralSecret = false;
if (!process.env.LEAD_LINK_SECRET) {
  process.env.LEAD_LINK_SECRET = randomBytes(32).toString('hex');
  ephemeralSecret = true;
}

const { withAdmin, withTenant, sql, closePool, env } = await import('../shared/src/db.js').then(
  async (db) => ({ ...db, env: (await import('../shared/src/env.js')).env }),
);
const { reportPeriod, gatherWeeklyStats, gatherInternalDigest } = await import(
  '../shared/src/report.js'
);
const { renderWeeklyReport, renderInternalDigest } = await import('../shared/src/report-email.js');
const { leadLinkUrl, quoteLinkUrl } = await import('../shared/src/tokens.js');
const { formatDuration } = await import('../shared/src/report-email.js');
import type { BusinessProfile } from '../shared/src/types.js';

const FIXTURE_MARK = '#preview-fixture';
const OUT_DIR = path.resolve(here, '../.preview');

interface Fixture {
  name: string;
  phone: string;
  message: string;
  service: string;
  urgency: string;
  status: string;
  /** Hours after the start of the reported week. 0 = Monday 00:00 local. */
  hoursIn: number;
  /** Seconds until the automatic reply. Null for leads never answered. */
  respondedIn: number | null;
  valueCents?: number;
  weekOffset?: 0 | -1;
  spam?: boolean;
}

/**
 * Deliberately uneven: a 9pm Saturday emergency is the story the product is
 * sold on, and a week that is all tidy 10am enquiries proves nothing.
 */
const FIXTURES: Fixture[] = [
  // --- the week being reported on (hoursIn is local, from Monday 00:00) ----
  // Mon 9:00
  { name: 'Dana Whitfield', phone: '865-555-0117', hoursIn: 9,
    message: 'Upstairs AC is blowing warm air and it is 94 out. House built 2006. Can someone look at it today?',
    service: 'AC repair', urgency: 'emergency', status: 'won', respondedIn: 41, valueCents: 128_000 },
  // Tue 10:15
  { name: 'Marcus Bell', phone: '865-555-0142', hoursIn: 34.25,
    message: 'Getting quotes to replace a 19 year old gas furnace before winter. 2200 sq ft in Farragut.',
    service: 'Furnace installation', urgency: 'routine', status: 'contacted', respondedIn: 52 },
  // Tue 16:00 — spam, filtered before it ever reached the owner
  { name: 'crypto deals', phone: '000-000-0000', hoursIn: 40,
    message: 'INCREASE YOUR RANKINGS click here for backlinks',
    service: 'Unknown', urgency: 'routine', status: 'spam', respondedIn: null, spam: true },
  // Wed 11:00
  { name: 'Jo Ellen Mabry', phone: '865-555-0344', hoursIn: 59,
    message: 'Air just feels stale upstairs. Do you do anything for indoor air quality?',
    service: 'Indoor air quality', urgency: 'routine', status: 'lost', respondedIn: 49 },
  // Wed 14:30
  { name: 'Priya Raman', phone: '865-555-0188', hoursIn: 62.5,
    message: 'What do you charge for a maintenance plan? Just moved to Powell.',
    service: 'Maintenance plans', urgency: 'price_shopping', status: 'new', respondedIn: 38 },
  // Thu 8:45
  { name: 'Wes Tanner', phone: '865-555-0203', hoursIn: 80.75,
    message: 'Heat pump is icing over and making a grinding noise. Halls area.',
    service: 'Heat pump service', urgency: 'urgent', status: 'won', respondedIn: 47, valueCents: 41_500 },
  // Fri 19:40 — after hours, they close at 4 on a Friday
  { name: 'Colleen Ayers', phone: '865-555-0261', hoursIn: 115.67,
    message: 'Second floor never gets cool. Someone said our ductwork is undersized. Can you take a look?',
    service: 'Ductwork', urgency: 'routine', status: 'new', respondedIn: 44 },
  // Sat 21:20 — the lead the whole product is sold on
  { name: 'Ray Nunez', phone: '865-555-0299', hoursIn: 141.33,
    message: 'No cooling at all and the baby is here. Anything you can do tonight?',
    service: 'AC repair', urgency: 'emergency', status: 'contacted', respondedIn: 36 },
  // Sun 8:30 — closed all day
  { name: 'Hollis Pruitt', phone: '865-555-0310', hoursIn: 152.5,
    message: 'Furnace smells like burning when it kicks on. Turned it off for now.',
    service: 'Furnace repair', urgency: 'emergency', status: 'new', respondedIn: 55 },

  // --- the week before, so there is something to compare against ----------
  // Tue 6:30 — before they open
  { name: 'Terrance Igo', phone: '865-555-0401', hoursIn: 30.5, weekOffset: -1,
    message: 'Furnace is 21 years old and the heat exchanger is cracked. Need a price on replacing it.',
    service: 'Furnace installation', urgency: 'routine', status: 'won', respondedIn: 43,
    valueCents: 845_000 },
  // Wed 9:00
  { name: 'Sandra Kwon', phone: '865-555-0422', hoursIn: 57, weekOffset: -1,
    message: 'Annual service on two units, please.', service: 'Maintenance plans',
    urgency: 'routine', status: 'won', respondedIn: 39, valueCents: 24_000 },
  // Thu 13:00
  { name: 'Bill Hardaway', phone: '865-555-0455', hoursIn: 85, weekOffset: -1,
    message: 'Thermostat reads 80 but the house feels colder. Alcoa.', service: 'AC repair',
    urgency: 'routine', status: 'lost', respondedIn: 58 },
  // Sat 20:00
  { name: 'Nia Frost', phone: '865-555-0470', hoursIn: 140, weekOffset: -1,
    message: 'Upstairs unit leaking water into the ceiling.', service: 'AC repair',
    urgency: 'emergency', status: 'contacted', respondedIn: 45 },
];

function customerEmail(name: string): string {
  const handle = name.toLowerCase().replace(/[^a-z]+/g, '.').replace(/^\.|\.$/g, '');
  const base = env.DEV_TEST_EMAIL;
  if (!base) return `${handle}@example.com`;
  const [user, domain] = base.split('@');
  return `${user}+${handle}@${domain}`;
}

async function seedFixtures(tenantId: string, periodStart: Date): Promise<number> {
  return withAdmin(async (db) => {
    const { rowCount } = await db.query(
      `delete from leads where tenant_id = $1 and page_url like $2`,
      [tenantId, `%${FIXTURE_MARK}`],
    );
    if (rowCount) console.log(`  removed ${rowCount} previous fixture lead(s)`);

    for (const f of FIXTURES) {
      const offsetMs =
        (f.weekOffset === -1 ? -7 * 24 : 0) * 3_600_000 + f.hoursIn * 3_600_000;
      const receivedAt = new Date(periodStart.getTime() + offsetMs);
      const respondedAt =
        f.respondedIn === null ? null : new Date(receivedAt.getTime() + f.respondedIn * 1000);

      await db.query(
        `insert into leads (tenant_id, source, name, email, phone, message, page_url,
                            consent_text, service_type, urgency, status, est_value_cents,
                            received_at, first_response_at, ai_status,
                            outcome_marked_at, outcome_source)
         values ($1, 'web_form', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          tenantId,
          f.name,
          customerEmail(f.name),
          f.phone,
          f.message,
          `https://volunteerheatair.example/contact${FIXTURE_MARK}`,
          'By submitting this form you agree to be contacted about your request.',
          f.service,
          f.urgency,
          f.status,
          f.valueCents ?? null,
          receivedAt,
          respondedAt,
          f.spam ? 'spam' : respondedAt ? 'replied' : 'pending',
          // Only a person marking it won produces a value in the report.
          f.valueCents ? respondedAt : null,
          f.valueCents ? 'owner_link' : null,
        ],
      );
    }
    return FIXTURES.length;
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const slug = args.find((a) => !a.startsWith('--'));
  const wantsSeed = args.includes('--seed-data');
  const atArg = args[args.indexOf('--at') + 1];
  const at = args.includes('--at') && atArg ? new Date(atArg) : new Date();

  if (!slug) {
    console.error('Usage: pnpm report:preview <tenant-slug> [--seed-data] [--at <iso>]');
    process.exit(1);
  }

  const [tenant] = await sql<{ id: string; name: string; profile: BusinessProfile | null }>(
    `select t.id, t.name, to_jsonb(bp.*) as profile
       from tenants t left join business_profiles bp on bp.tenant_id = t.id
      where t.slug = $1`,
    [slug],
  );
  if (!tenant) {
    console.error(`No tenant with slug "${slug}". Run pnpm seed first.`);
    process.exit(1);
  }
  if (!tenant.profile) {
    console.error(`Tenant "${slug}" has no business_profile.`);
    process.exit(1);
  }

  const timezone = tenant.profile.timezone;
  const period = await reportPeriod(timezone, at);

  console.log(`\nTenant     ${tenant.name} (${slug})`);
  console.log(`Timezone   ${timezone}`);
  console.log(`Week       ${period.weekStart}  (${period.periodStart.toISOString()} → ${period.periodEnd.toISOString()})`);

  if (wantsSeed) {
    console.log('\nSeeding two weeks of fixture leads...');
    const n = await seedFixtures(tenant.id, period.periodStart);
    console.log(`  inserted ${n} lead(s) across two weeks`);
  }

  const stats = await withTenant(tenant.id, (db) =>
    gatherWeeklyStats({
      db,
      tenantId: tenant.id,
      businessName: tenant.name,
      timezone,
      businessHours: tenant.profile!.business_hours,
      period,
    }),
  );

  const email = renderWeeklyReport(stats, {
    leadUrl: (leadId) => leadLinkUrl(tenant.id, leadId),
    quoteUrl: (quoteId) => quoteLinkUrl(tenant.id, quoteId),
    brandColor: tenant.profile.brand_color,
    logoUrl: tenant.profile.logo_url,
  });

  const digest = renderInternalDigest(await gatherInternalDigest(period));

  await fs.mkdir(OUT_DIR, { recursive: true });
  const files = {
    html: path.join(OUT_DIR, 'weekly-report.html'),
    text: path.join(OUT_DIR, 'weekly-report.txt'),
    digest: path.join(OUT_DIR, 'internal-digest.txt'),
  };
  await fs.writeFile(files.html, email.html, 'utf8');
  await fs.writeFile(files.text, email.text, 'utf8');
  await fs.writeFile(files.digest, digest.text, 'utf8');

  console.log('\n--- what it says -------------------------------------------------');
  console.log(`Subject    ${email.subject}`);
  console.log(`Leads      ${stats.total} (previous week ${stats.previousTotal}, change ${stats.weekOverWeek >= 0 ? '+' : ''}${stats.weekOverWeek})`);
  console.log(`After hrs  ${stats.afterHours}${stats.hoursConfigured ? '' : '  (no business hours configured)'}`);
  console.log(`Median     ${stats.medianResponseSeconds === null ? 'n/a' : formatDuration(stats.medianResponseSeconds)}`);
  console.log(`Waiting    ${stats.awaiting}`);
  console.log(`Spam       ${stats.spam}`);
  console.log(`Attributed ${(stats.attributedRevenueCents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })} across ${stats.attributedJobs} job(s)`);
  console.log(`Open quotes ${stats.openQuotes.length}, ${(stats.openQuoteValueCents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })} still out`);

  console.log('\n--- files --------------------------------------------------------');
  console.log(`  ${files.html}`);
  console.log(`  ${files.text}`);
  console.log(`  ${files.digest}`);

  if (stats.leads[0]) {
    console.log('\n--- open one lead page -------------------------------------------');
    console.log(`  ${leadLinkUrl(tenant.id, stats.leads[0].id)}`);
    console.log('  (start the API with pnpm dev:api first)');
  }

  if (ephemeralSecret) {
    console.log(
      '\n  ! LEAD_LINK_SECRET is not in .env, so the links above were signed with a\n' +
        '    throwaway key and will be rejected by a running API. Generate one:\n' +
        '      node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
    );
  }
  console.log('');
}

main()
  .then(closePool)
  .catch(async (err) => {
    console.error(err);
    await closePool().catch(() => {});
    process.exit(1);
  });
