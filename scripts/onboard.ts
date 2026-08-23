/**
 * Turns a website into a client.
 *
 *   pnpm onboard <domain> [--name "Company"] [--slug company] [--pages 30]
 *                         [--dry-run] [--approve]
 *
 * Creates the tenant if it does not exist, crawls their site, and drafts a
 * business profile from it. The draft is parked for review — approve it in the
 * ops dashboard, or pass --approve if you have read what this printed and
 * agree with it.
 *
 * --dry-run crawls and drafts but writes nothing, which is how you check what
 * a prospect's site actually yields before you have decided to take them on.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  approveDraft,
  crawlSite,
  draftProfile,
  onboardDomain,
  onboardingChecklist,
  closePool,
  env,
  type ProfileDraft,
} from '../shared/src/index.js';

const previewDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.preview');

/**
 * Keep the model's raw reply.
 *
 * A crawl is thirty fetches of somebody's site and the call costs real money.
 * If the parse fails after all that, the answer itself is usually fine and
 * worth reading — so this is awaited in a `finally`, not fired and forgotten.
 * The first version of it was fire-and-forget and never once reached disk.
 */
async function saveRaw(domain: string, raw: string): Promise<string> {
  const name = domain.replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '-').replace(/-+$/, '');
  const file = path.join(previewDir, `onboard-${name}.json`);
  await fs.mkdir(previewDir, { recursive: true });
  await fs.writeFile(file, raw, 'utf8');
  return file;
}

/** Runs the draft, and writes down what came back whether it parsed or not. */
async function drafting<T>(domain: string, run: (onRaw: (raw: string) => void) => Promise<T>) {
  let raw = '';
  try {
    return await run((value) => {
      raw = value;
    });
  } finally {
    if (raw) {
      const file = await saveRaw(domain, raw);
      console.log(`\nThe model's raw reply: ${path.relative(process.cwd(), file)}`);
    }
  }
}

interface Args {
  domain: string;
  name?: string;
  slug?: string;
  pages: number;
  dryRun: boolean;
  approve: boolean;
}

function usage(): never {
  console.error(`Usage: pnpm onboard <domain> [options]

  --name "Company Name"   override the name read off the site
  --slug company-name     override the generated slug
  --pages 30              how many pages to read (default 30)
  --dry-run               crawl and draft, write nothing
  --approve               promote the draft to the live profile immediately
`);
  process.exit(1);
}

function parseArgs(argv: string[]): Args {
  const [domain, ...rest] = argv;
  if (!domain || domain.startsWith('-')) usage();

  const args: Args = { domain, pages: 30, dryRun: false, approve: false };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    switch (flag) {
      case '--name':
        args.name = rest[++i];
        break;
      case '--slug':
        args.slug = rest[++i];
        break;
      case '--pages':
        args.pages = Number(rest[++i]);
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--approve':
        args.approve = true;
        break;
      default:
        console.error(`Unknown option ${flag}`);
        usage();
    }
  }
  if (!Number.isFinite(args.pages) || args.pages < 1) usage();
  return args;
}

const bullet = (s: string) => `  • ${s}`;

function printProfile(profile: ProfileDraft): void {
  const area = profile.service_area;
  const hours = Object.entries(profile.business_hours);

  console.log(`\n${'='.repeat(70)}`);
  console.log(profile.business_name);
  console.log('='.repeat(70));
  console.log(`\nPhone:     ${profile.phone ?? '(none found)'}`);
  console.log(`Timezone:  ${profile.timezone}`);
  console.log(`Based in:  ${area.base ?? '(not stated)'}`);

  console.log(`\nServices (${profile.services.length})`);
  for (const s of profile.services) console.log(bullet(s));

  console.log(`\nService area (${area.towns.length} towns)`);
  console.log(`  ${area.towns.join(', ') || '(none found)'}`);
  if (area.radius_miles) console.log(`  radius: ${area.radius_miles} miles`);

  console.log('\nHours');
  if (hours.length === 0) {
    console.log('  (none published on the site)');
  } else {
    for (const [day, h] of hours) {
      console.log(`  ${day}  ${h ? `${h.open}–${h.close}` : 'closed'}`);
    }
  }

  console.log('\nTone notes');
  console.log(`  ${profile.tone_notes.replace(/\n/g, '\n  ')}`);

  console.log(`\nFAQ (${profile.faq.length})`);
  for (const f of profile.faq) console.log(`  Q ${f.q}\n  A ${f.a}\n`);

  console.log(`Emergency criteria (${profile.emergency_criteria.length})`);
  for (const c of profile.emergency_criteria) console.log(bullet(c));

  console.log('\nPricing language');
  console.log(`  ${profile.pricing_language}`);

  if (profile.unknown_fields.length > 0) {
    console.log(`\nCould not establish from the site`);
    for (const f of profile.unknown_fields) console.log(bullet(f));
  }

  console.log('\nModel notes');
  console.log(`  ${profile.notes.replace(/\n/g, '\n  ')}`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (!env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is not set — the crawl would have nothing to read it with.');
    process.exit(1);
  }

  console.log(`Crawling ${args.domain} (up to ${args.pages} pages)...`);

  if (args.dryRun) {
    const crawl = await crawlSite(args.domain, { maxPages: args.pages });
    console.log(`Read ${crawl.pages.length} page(s), skipped ${crawl.skipped.length}.`);
    for (const p of crawl.pages) console.log(`  ${String(p.chars).padStart(6)}  ${p.url}`);
    if (crawl.pages.length === 0) {
      console.error('\nNothing readable. A JavaScript-only site needs a different approach.');
      process.exit(1);
    }
    const profile = await drafting(args.domain, (onRaw) =>
      draftProfile({ domain: args.domain, pages: crawl.pages, onRaw }),
    );
    printProfile(profile);
    console.log('\n--dry-run: nothing was written to the database.');
    return;
  }

  const result = await drafting(args.domain, (onRaw) =>
    onboardDomain(args.domain, {
      name: args.name,
      slug: args.slug,
      maxPages: args.pages,
      onRaw,
    }),
  );

  console.log(
    `Read ${result.crawl.pages.length} page(s), skipped ${result.crawl.skipped.length}.`,
  );
  printProfile(result.draft.profile);

  console.log(`\n${'-'.repeat(70)}`);
  console.log(
    result.tenant.created
      ? `Created tenant "${result.tenant.name}" (${result.tenant.slug})`
      : `Tenant "${result.tenant.name}" (${result.tenant.slug}) already existed`,
  );
  console.log(`  id:        ${result.tenant.id}`);
  console.log(`  site key:  ${result.tenant.siteKey}`);
  console.log(`  draft:     ${result.draft.id}`);

  if (args.approve) {
    await approveDraft(result.draft.id);
    console.log('\nDraft approved and promoted to the live profile.');
  }

  console.log('\nSnippet to paste into their site, before </body>:\n');
  console.log(
    `  <script src="${env.PUBLIC_API_URL}/f.js" data-site-key="${result.tenant.siteKey}"></script>`,
  );

  const checklist = await onboardingChecklist(result.tenant.id);
  console.log('\nOnboarding checklist');
  for (const item of checklist) {
    console.log(`  [${item.done ? 'x' : ' '}] ${item.label}  —  ${item.detail}`);
  }

  console.log(`
Next:
  1. Read the profile above. The model is confident and sometimes wrong.
  2. ${args.approve ? 'Profile is live.' : `Approve it: dashboard, or re-run with --approve`}
  3. Set owner_emails on the profile — nothing can be sent without them.
  4. pnpm onboard:domain ${result.tenant.slug} <their-sending-domain>
  5. Add the DNS records, then pnpm verify:domain ${result.tenant.slug}
  6. Paste the snippet, submit their form, watch the reply arrive.
`);
}

main()
  .then(closePool)
  .catch(async (err) => {
    console.error('\n' + (err instanceof Error ? err.message : String(err)));
    await closePool().catch(() => {});
    process.exit(1);
  });
