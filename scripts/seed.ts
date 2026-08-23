/**
 * Seeds one fictional HVAC tenant with a fully filled-in business profile, so
 * every phase after this can be developed against real-looking data.
 * Idempotent: re-running updates the same tenant rather than duplicating it.
 */
import { withAdmin, closePool } from '../shared/src/db.js';
import { env } from '../shared/src/env.js';

const SLUG = 'volunteer-heat-air';

function plus(tag: string): string {
  const base = env.DEV_TEST_EMAIL;
  if (!base) return `${tag}@volunteerheatair.example`;
  const [user, domain] = base.split('@');
  return `${user}+${tag}@${domain}`;
}

const ownerEmail = () => plus('owner');
const customerEmail = () => plus('customer');

const profile = {
  services: [
    'AC repair', 'AC installation', 'Furnace repair', 'Furnace installation',
    'Heat pump service', 'Ductwork', 'Indoor air quality', 'Maintenance plans',
  ],
  service_area: {
    base: 'Knoxville, TN',
    towns: ['Knoxville', 'Farragut', 'Powell', 'Halls', 'Maryville', 'Alcoa', 'Seymour', 'Oak Ridge'],
    radius_miles: 30,
  },
  business_hours: {
    mon: { open: '07:30', close: '17:00' },
    tue: { open: '07:30', close: '17:00' },
    wed: { open: '07:30', close: '17:00' },
    thu: { open: '07:30', close: '17:00' },
    fri: { open: '07:30', close: '16:00' },
    sat: { open: '08:00', close: '12:00' },
    sun: null,
  },
  timezone: 'America/New_York',
  tone_notes:
    'Plain and neighborly, never salesy. Short sentences. We say "we" not "I". ' +
    'We thank people for reaching out, we never oversell, and we never talk down ' +
    'about the equipment they have.',
  faq: [
    { q: 'Do you charge for estimates?', a: 'Estimates on replacement systems are free. Diagnostic visits on a repair carry a service call fee.' },
    { q: 'How fast can you get out here?', a: 'Most repair calls are same day or next morning during the week.' },
    { q: 'Do you work on my brand?', a: 'We service every major brand, including Trane, Carrier, Goodman, Lennox and Rheem.' },
    { q: 'Do you offer financing?', a: 'Yes, on new system installs, with approved credit.' },
    { q: 'Are you licensed and insured?', a: 'Licensed and insured in the state of Tennessee.' },
  ],
  emergency_criteria: [
    'No heat when the outdoor temperature is below 40F',
    'No cooling when the outdoor temperature is above 90F',
    'Any smell of gas or burning',
    'Water actively leaking from an indoor unit',
    'A household member with a medical need for climate control',
  ],
  pricing_language:
    'Never quote a number. Say that pricing depends on what we find and that the ' +
    'technician will go over the cost before any work starts.',
  // .example never resolves, so a live send would hard-bounce. Point dev mail
  // at a real inbox via DEV_TEST_EMAIL; plus-addressing keeps the two sides of
  // the conversation separable in one Gmail account.
  // Both the plus-address and the bare one. Gmail sends from the bare account
  // address, so a BCC'd estimate arrives From: jakeshoffner27@gmail.com - and
  // the inbound allowlist checks exactly that. Without the bare address every
  // real test estimate is rejected as sender_not_allowed.
  owner_emails: [...new Set([ownerEmail(), env.DEV_TEST_EMAIL].filter(Boolean))] as string[],
  ai_replies_enabled: true,
  // Phase 07. Christmas and July 4th are closed regardless of the weekly
  // pattern; the promise is the owner's own words for what happens overnight.
  holidays: ['2026-12-24', '2026-12-25', '2026-07-04', '2026-11-26'],
  after_hours_promise: null,
  after_hours_enabled: true,
  brand_color: '#0E4C6B',
};

const leads = [
  {
    name: 'Dana Whitfield', email: customerEmail(), phone: '865-555-0117',
    message: 'Our upstairs AC is blowing warm air and it is 94 out. House was built in 2006. Can someone come look at it today?',
    service_type: 'AC repair', urgency: 'emergency', status: 'new', hours_ago: 2,
  },
  {
    name: 'Marcus Bell', email: customerEmail(), phone: '865-555-0142',
    message: 'Getting quotes to replace a 19 year old gas furnace before winter. 2200 sq ft in Farragut.',
    service_type: 'Furnace installation', urgency: 'routine', status: 'contacted', hours_ago: 26,
  },
  {
    name: 'Priya Raman', email: customerEmail(), phone: '865-555-0188',
    message: 'What do you charge for a maintenance plan? Just moved to Powell.',
    service_type: 'Maintenance plans', urgency: 'price_shopping', status: 'new', hours_ago: 51,
  },
];

async function main(): Promise<void> {
  await withAdmin(async (db) => {
    // Where the owner BCCs estimates (phase 06). Public by design — the
    // owner_emails allowlist is what actually authenticates a sender.
    const inboundAddress = `${SLUG}@${env.QUOTES_DOMAIN}`;

    const { rows } = await db.query<{ id: string; site_key: string }>(
      `insert into tenants (name, slug, domain, status, inbound_address)
       values ($1, $2, $3, 'active', $4)
       on conflict (slug) do update set name = excluded.name,
                                        domain = excluded.domain,
                                        inbound_address = excluded.inbound_address
       returning id, site_key`,
      ['Volunteer Heating & Air', SLUG, 'volunteerheatair.example', inboundAddress],
    );
    const tenant = rows[0]!;

    await db.query(
      `insert into business_profiles (
         tenant_id, services, service_area, business_hours, timezone, tone_notes,
         faq, emergency_criteria, pricing_language, owner_emails, ai_replies_enabled,
         holidays, after_hours_enabled, after_hours_promise, brand_color, approved_at)
       values ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, $6, $7::jsonb, $8::jsonb, $9, $10::jsonb,
               $11, $12::jsonb, $13, $14, $15, now())
       on conflict (tenant_id) do update set
         services = excluded.services,
         service_area = excluded.service_area,
         business_hours = excluded.business_hours,
         timezone = excluded.timezone,
         tone_notes = excluded.tone_notes,
         faq = excluded.faq,
         emergency_criteria = excluded.emergency_criteria,
         pricing_language = excluded.pricing_language,
         owner_emails = excluded.owner_emails,
         holidays = excluded.holidays,
         after_hours_enabled = excluded.after_hours_enabled,
         after_hours_promise = excluded.after_hours_promise,
         brand_color = excluded.brand_color,
         -- This profile was written by hand, not crawled, so it counts as
         -- reviewed. Without it the seed tenant shows up half-configured in
         -- the ops dashboard forever.
         approved_at = coalesce(business_profiles.approved_at, now())`,
      [
        tenant.id,
        JSON.stringify(profile.services),
        JSON.stringify(profile.service_area),
        JSON.stringify(profile.business_hours),
        profile.timezone,
        profile.tone_notes,
        JSON.stringify(profile.faq),
        JSON.stringify(profile.emergency_criteria),
        profile.pricing_language,
        JSON.stringify(profile.owner_emails),
        profile.ai_replies_enabled,
        JSON.stringify(profile.holidays),
        profile.after_hours_enabled,
        profile.after_hours_promise,
        profile.brand_color,
      ],
    );

    const { rows: existing } = await db.query<{ n: string }>(
      'select count(*)::text as n from leads where tenant_id = $1',
      [tenant.id],
    );
    if (Number(existing[0]!.n) === 0) {
      for (const lead of leads) {
        await db.query(
          `insert into leads (tenant_id, source, name, email, phone, message, page_url,
                              consent_text, service_type, urgency, status, received_at)
           values ($1, 'web_form', $2, $3, $4, $5, $6, $7, $8, $9, $10,
                   now() - make_interval(hours => $11::int))`,
          [
            tenant.id, lead.name, lead.email, lead.phone, lead.message,
            'https://volunteerheatair.example/contact',
            'By submitting this form you agree to be contacted about your request.',
            lead.service_type, lead.urgency, lead.status, lead.hours_ago,
          ],
        );
      }
    }

    // Dashboard access for the same addresses that get the notifications.
    // The phase 09 migration backfills these for existing tenants; a reset and
    // re-seed has to produce the same thing, or the owner app has nobody who
    // can log in.
    for (const email of profile.owner_emails) {
      await db.query(
        `insert into owner_users (tenant_id, email, role)
         values ($1, lower($2), 'owner')
         on conflict do nothing`,
        [tenant.id, email],
      );
    }

    console.log('\nSeeded tenant');
    console.log(`  name      Volunteer Heating & Air`);
    console.log(`  slug      ${SLUG}`);
    console.log(`  id        ${tenant.id}`);
    console.log(`  site_key  ${tenant.site_key}`);
    console.log(`  bcc       ${inboundAddress}`);
    console.log(`  leads     ${leads.length}`);
    console.log(`  dashboard ${profile.owner_emails.join(', ')}\n`);
  });
}

main()
  .then(closePool)
  .catch(async (err) => {
    console.error(err);
    await closePool().catch(() => {});
    process.exit(1);
  });
