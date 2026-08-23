import { describe, it, expect, afterAll } from 'vitest';
import {
  crawlSite,
  extractTitle,
  pageText,
  parseRobots,
  stripCommonLines,
  type CrawledPage,
} from '../shared/src/crawl.js';
import {
  approveDraft,
  buildProfileUserPrompt,
  checkSnippet,
  ensureTenant,
  onboardingChecklist,
  profileDraftSchema,
  slugify,
  unreadableDays,
  truncatedLists,
  storeDraft,
  type ProfileDraft,
} from '../shared/src/onboarding.js';
import { sql, withAdmin } from '../shared/src/db.js';

// ---------------------------------------------------------------------------
// A fake site
// ---------------------------------------------------------------------------

const NAV = `<nav><a href="/">Home</a><a href="/about">About</a><a href="/services">Services</a>
  <a href="/contact">Contact</a><a href="/blog/spring-tips">Blog</a></nav>`;

const page = (body: string, title = 'Volunteer Heat & Air') =>
  `<!doctype html><html><head><title>${title}</title>
   <style>.x{color:red}</style><script>var a=1;</script></head>
   <body>${NAV}<main>${body}</main>
   <footer>Call us at 865-555-0100 · Licensed and insured in Tennessee</footer></body></html>`;

const SITE: Record<string, string> = {
  'https://example.com/': page(
    'We are a family HVAC company serving Knoxville since 1998. ' +
      'Heating and cooling repair, installation and maintenance for homes across East Tennessee.',
  ),
  'https://example.com/about': page(
    'Volunteer Heat and Air was started by Ray in 1998 and is still family run. ' +
      'Our technicians are NATE certified and we treat your home like our own.',
    'About us',
  ),
  'https://example.com/contact': page(
    'Office hours Monday to Friday 7:30am to 5pm, Saturday 8am to noon. ' +
      'We are closed Sunday. Emergency service is available around the clock for no heat calls.',
    'Contact',
  ),
  'https://example.com/services': page(
    'AC repair, AC installation, furnace repair, furnace installation, heat pump service, ' +
      'ductwork and indoor air quality testing for the whole Knoxville area.',
    'Services',
  ),
  'https://example.com/blog/spring-tips': page(
    'Spring is a good time to change your filter and clear the leaves away from the outdoor unit ' +
      'so the system can breathe properly through the summer months ahead.',
    'Spring tips',
  ),
};

function fakeFetch(pages: Record<string, string> = SITE, robots = ''): typeof fetch {
  return (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/robots.txt')) {
      return new Response(robots, {
        status: robots ? 200 : 404,
        headers: { 'content-type': 'text/plain' },
      });
    }
    const body = pages[url] ?? pages[url.replace(/\/$/, '')];
    if (!body) return new Response('gone', { status: 404 });
    return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }) as unknown as typeof fetch;
}

const crawl = (opts: Parameters<typeof crawlSite>[1] = {}) =>
  crawlSite('example.com', { delayMs: 0, fetchImpl: fakeFetch(), ...opts });

// ---------------------------------------------------------------------------

describe('the crawler', () => {
  it('reads a site, follows its own links and strips script and nav tags', async () => {
    const result = await crawl();

    expect(result.origin).toBe('https://example.com');
    expect(result.pages.length).toBe(5);
    expect(result.pages[0]!.url).toBe('https://example.com/');

    const text = result.pages.map((p) => p.text).join('\n');
    expect(text).not.toContain('var a=1');
    expect(text).not.toContain('color:red');
    expect(text).toContain('family HVAC company');
  });

  it('reads the pages that describe the business before the blog', async () => {
    // Three pages of budget: home, contact and about are worth more than a
    // post about changing your filter.
    const result = await crawl({ maxPages: 3 });
    const paths = result.pages.map((p) => new URL(p.url).pathname);

    expect(paths).toHaveLength(3);
    expect(paths).toContain('/contact');
    expect(paths).not.toContain('/blog/spring-tips');
  });

  it('never leaves the site it was given', async () => {
    const pages = {
      'https://example.com/': `<html><body>
        <a href="https://facebook.com/them">Facebook</a>
        <a href="mailto:ray@example.com">Email</a>
        <a href="/brochure.pdf">Brochure</a>
        <a href="https://www.example.com/about">About</a>
        <p>${'Enough prose to be worth keeping in the crawl results. '.repeat(4)}</p>
      </body></html>`,
      'https://www.example.com/about': `<html><body><p>${'About the company. '.repeat(12)}</p></body></html>`,
    };
    const result = await crawlSite('example.com', {
      delayMs: 0,
      fetchImpl: fakeFetch(pages),
    });

    const urls = result.pages.map((p) => p.url);
    expect(urls).toHaveLength(2);
    // www and the bare host are the same business; facebook, mailto and the
    // PDF are not pages of it.
    expect(urls[1]).toContain('example.com/about');
    expect(urls.join(' ')).not.toContain('facebook');
  });

  it('obeys robots.txt', async () => {
    const result = await crawlSite('example.com', {
      delayMs: 0,
      fetchImpl: fakeFetch(SITE, 'User-agent: *\nDisallow: /blog\n'),
    });
    expect(result.pages.map((p) => p.url).join(' ')).not.toContain('/blog/');
  });

  it('throws when the homepage itself cannot be read', async () => {
    await expect(
      crawlSite('example.com', { delayMs: 0, fetchImpl: fakeFetch({}) }),
    ).rejects.toThrow(/404|Is the site up/);
  });

  it('parses the disallow rules that apply to us', () => {
    const rules = parseRobots(
      ['# comment', 'User-agent: Googlebot', 'Disallow: /nope', '', 'User-agent: *', 'Disallow: /admin', 'Disallow: /cart', 'Allow: /'].join('\n'),
    );
    expect(rules).toEqual(['/admin', '/cart']);
  });

  it('drops the lines that appear on every page', () => {
    const boilerplate = 'Call us at 865-555-0100\n24/7 Emergency Service\n';
    const pages: CrawledPage[] = ['home', 'about', 'services', 'contact', 'faq'].map((name) => ({
      url: `https://example.com/${name}`,
      title: name,
      text: `${boilerplate}Something only the ${name} page says.`,
      chars: 0,
    }));

    const stripped = stripCommonLines(pages);

    // The homepage keeps everything: on a five-page site the header may be the
    // only place the phone number appears at all.
    expect(stripped[0]!.text).toContain('865-555-0100');
    expect(stripped[1]!.text).not.toContain('865-555-0100');
    expect(stripped[1]!.text).toContain('only the about page says');
  });

  it('does not let one section of SEO landing pages eat the whole budget', async () => {
    // Chancey & Reynolds, verbatim shape: twenty machine-written
    // /service-area/* pages, near identical, town names swapped. The first
    // real run spent 20 of 30 slots on them and never read /services at all.
    const body = (extra: string) =>
      `<html><body><a href="/services">Services</a><a href="/about-us">About</a>
       <a href="/contact-us">Contact</a>
       ${Array.from(
         { length: 20 },
         (_, i) => `<a href="/service-area/elite-hvac-in-town-${i}">Town ${i}</a>`,
       ).join('')}
       <p>${extra} ${'Distinct prose about this particular page. '.repeat(4)}</p>
       </body></html>`;

    const pages: Record<string, string> = {
      'https://example.com/': body('Home'),
      'https://example.com/services': body('Services'),
      'https://example.com/about-us': body('About'),
      'https://example.com/contact-us': body('Contact'),
    };
    for (let i = 0; i < 20; i++) {
      pages[`https://example.com/service-area/elite-hvac-in-town-${i}`] = body(`Town ${i}`);
    }

    const result = await crawlSite('example.com', {
      delayMs: 0,
      maxPages: 12,
      fetchImpl: fakeFetch(pages),
    });

    const paths = result.pages.map((p) => new URL(p.url).pathname);
    const doorways = paths.filter((p) => p.startsWith('/service-area/'));

    // The quota is a penalty, not a filter: the doorway pages still fill the
    // slots nothing else wants, but only after the real pages are read.
    expect(paths).toContain('/services');
    expect(paths).toContain('/about-us');
    expect(paths).toContain('/contact-us');
    expect(doorways.length).toBeLessThanOrEqual(9);
    expect(paths.slice(0, 4).filter((p) => p.startsWith('/service-area/'))).toHaveLength(0);
  });

  it('reads the title and leaves entities decoded', () => {
    expect(extractTitle('<html><head><title>Ray &amp; Sons</title></head></html>')).toBe(
      'Ray & Sons',
    );
    expect(pageText('<nav>Menu</nav><p>Real&nbsp;words here</p>')).toBe('Real words here');
  });
});

// ---------------------------------------------------------------------------

describe('the drafted profile', () => {
  const valid: ProfileDraft = {
    business_name: 'Volunteer Heat & Air',
    phone: '865-555-0100',
    services: ['AC repair'],
    service_area: { base: 'Knoxville, TN', towns: ['Knoxville'], radius_miles: 30 },
    business_hours: { mon: { open: '07:30', close: '17:00' }, sun: null },
    timezone: 'America/New_York',
    tone_notes: 'Plain and neighborly.',
    faq: [{ q: 'Do you charge for estimates?', a: 'Not on replacements.' }],
    emergency_criteria: ['No heat below 40F'],
    pricing_language: 'Never quote a number.',
    unknown_fields: [],
    notes: 'Hours came from the contact page.',
  };

  it('accepts a well-formed profile', () => {
    expect(profileDraftSchema.parse(valid).business_name).toBe('Volunteer Heat & Air');
  });

  it('normalises the day names the model actually returns', () => {
    const parsed = profileDraftSchema.parse({
      ...valid,
      business_hours: {
        Monday: { open: '07:30', close: '17:00' },
        TUE: { open: '07:30', close: '17:00' },
        sunday: null,
      },
    });
    expect(Object.keys(parsed.business_hours).sort()).toEqual(['mon', 'sun', 'tue']);
  });

  it('drops keys that are not days of the week', () => {
    const parsed = profileDraftSchema.parse({
      ...valid,
      business_hours: { mon: { open: '08:00', close: '17:00' }, holidays: null },
    });
    expect(parsed.business_hours).not.toHaveProperty('holidays');
  });

  it('drops a day it cannot read rather than failing the whole run', () => {
    // '7:30' and '5pm' are not a shape isAfterHours can use. The day is
    // dropped — but null already means "closed", so the caller is told.
    const parsed = profileDraftSchema.parse({
      ...valid,
      business_hours: { mon: { open: '7:30', close: '5pm' }, tue: { open: '07:30', close: '17:00' } },
    });
    expect(parsed.business_hours.mon).toBeNull();
    expect(parsed.business_hours.tue).toEqual({ open: '07:30', close: '17:00' });

    expect(
      unreadableDays({ business_hours: { mon: { open: '7:30', close: '5pm' } } }, parsed.business_hours),
    ).toEqual(['mon']);
    // A day the model itself said was closed is not a lost day.
    expect(unreadableDays({ business_hours: { mon: null } }, parsed.business_hours)).toEqual([]);
  });

  it('trims prose that runs long instead of throwing the crawl away', () => {
    // The first real run died here: unknown_fields[1] was 61 characters
    // against a 60-character cap, after thirty fetches and a paid model call.
    const parsed = profileDraftSchema.parse({
      ...valid,
      unknown_fields: ['business_hours — the site only advertises 24/7 emergency service, '.repeat(4)],
      services: Array.from({ length: 60 }, (_, i) => `Service ${i}`),
      notes: 'x'.repeat(4000),
    });

    expect(parsed.unknown_fields[0]!.length).toBeLessThanOrEqual(120);
    expect(parsed.unknown_fields[0]).toMatch(/…$/);
    expect(parsed.services).toHaveLength(45);
    expect(parsed.notes.length).toBeLessThanOrEqual(2000);
  });

  it('says which list it clipped, because services is a hard boundary', () => {
    const raw = { ...valid, services: Array.from({ length: 50 }, (_, i) => `Service ${i}`) };
    const parsed = profileDraftSchema.parse(raw);

    // The assistant may not mention a service that is not on this list, so the
    // five that were cut are five jobs it will decline to talk about.
    expect(truncatedLists(raw, parsed)).toEqual(['services (50 found, only the first 45 kept)']);
    expect(truncatedLists(valid, profileDraftSchema.parse(valid))).toEqual([]);
  });

  it('still refuses a profile that is the wrong shape entirely', () => {
    // Leniency is about length, not about types. A timezone that is a number
    // would be written into business_profiles and read by Intl at send time.
    expect(() => profileDraftSchema.parse({ ...valid, timezone: 5 })).toThrow();
    expect(() => profileDraftSchema.parse({ ...valid, services: 'AC repair' })).toThrow();
  });

  it('spends the prompt budget on the first pages, which are the best ones', () => {
    const pages: CrawledPage[] = [
      { url: 'https://example.com/', title: 'Home', text: 'A'.repeat(400), chars: 400 },
      { url: 'https://example.com/contact', title: 'Contact', text: 'B'.repeat(400), chars: 400 },
      { url: 'https://example.com/blog/1', title: 'Blog', text: 'C'.repeat(400), chars: 400 },
    ];
    const prompt = buildProfileUserPrompt(pages, { maxChars: 500 });

    expect(prompt).toContain('AAA');
    expect(prompt).toContain('[truncated]');
    expect(prompt).not.toContain('CCC');
    expect(prompt).toContain('of 3 crawled');
  });

  it('makes a usable slug out of a business name or a domain', () => {
    expect(slugify('Volunteer Heat & Air')).toBe('volunteer-heat-air');
    expect(slugify('https://www.raysplumbing.com')).toBe('raysplumbing');
  });
});

// ---------------------------------------------------------------------------
// Against the real database
// ---------------------------------------------------------------------------

const created: string[] = [];

afterAll(async () => {
  for (const id of created) {
    await withAdmin((db) => db.query('delete from tenants where id = $1', [id]));
  }
});

async function makeTenant(label: string) {
  const slug = `test-onboard-${label}-${Math.random().toString(36).slice(2, 8)}`;
  const tenant = await ensureTenant({
    name: `Test ${label}`,
    slug,
    domain: `${slug}.example`,
  });
  created.push(tenant.id);
  return tenant;
}

const draftFor = (name: string): ProfileDraft => ({
  business_name: name,
  phone: null,
  services: ['Furnace repair'],
  service_area: { base: 'Knoxville, TN', towns: ['Knoxville', 'Powell'], radius_miles: null },
  business_hours: { mon: { open: '08:00', close: '16:30' } },
  timezone: 'America/New_York',
  tone_notes: 'Short sentences.',
  faq: [],
  emergency_criteria: ['No heat below 40F'],
  pricing_language: 'Never quote a number.',
  unknown_fields: ['faq'],
  notes: 'Read from four pages.',
});

const emptyCrawl = (url: string) => ({
  origin: url,
  pages: [{ url, title: 'Home', text: 'Some text from the homepage.', chars: 28 }],
  skipped: [],
});

describe('storing and approving a draft', () => {
  it('creates the tenant once, and finds it again on a second run', async () => {
    const first = await makeTenant('ensure');
    expect(first.created).toBe(true);

    const again = await ensureTenant({
      name: 'Different name',
      slug: first.slug,
      domain: 'whatever.example',
    });
    expect(again.created).toBe(false);
    expect(again.id).toBe(first.id);

    // An empty profile row exists from the start, so every join finds one.
    const [profile] = await sql<{ approved_at: Date | null }>(
      'select approved_at from business_profiles where tenant_id = $1',
      [first.id],
    );
    expect(profile).toBeDefined();
    expect(profile!.approved_at).toBeNull();
  });

  it('parks the draft on the tenant row and replaces an unreviewed one', async () => {
    const tenant = await makeTenant('draft');

    const first = await storeDraft(
      tenant.id,
      'first.example',
      draftFor('First read'),
      emptyCrawl('https://first.example/'),
    );
    const [afterFirst] = await sql<{ draft_profile_id: string }>(
      'select draft_profile_id from tenants where id = $1',
      [tenant.id],
    );
    expect(afterFirst!.draft_profile_id).toBe(first.id);

    const second = await storeDraft(
      tenant.id,
      'first.example',
      draftFor('Second read'),
      emptyCrawl('https://first.example/'),
    );
    const drafts = await sql<{ id: string }>(
      `select id from profile_drafts where tenant_id = $1`,
      [tenant.id],
    );
    // A re-crawl supersedes; it does not pile up a second opinion.
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.id).toBe(second.id);
  });

  it('promotes an approved draft without touching the switches', async () => {
    const tenant = await makeTenant('approve');

    // Somebody turned the AI off for this client. Approving a crawled profile
    // must not quietly turn it back on.
    await withAdmin((db) =>
      db.query('update business_profiles set ai_replies_enabled = false where tenant_id = $1', [
        tenant.id,
      ]),
    );

    const draft = await storeDraft(
      tenant.id,
      'approve.example',
      draftFor('Approved Co'),
      emptyCrawl('https://approve.example/'),
    );
    await approveDraft(draft.id);

    const [profile] = await sql<{
      services: string[];
      timezone: string;
      approved_at: Date | null;
      ai_replies_enabled: boolean;
    }>(
      `select services, timezone, approved_at, ai_replies_enabled
         from business_profiles where tenant_id = $1`,
      [tenant.id],
    );
    expect(profile!.services).toEqual(['Furnace repair']);
    expect(profile!.approved_at).not.toBeNull();
    expect(profile!.ai_replies_enabled).toBe(false);

    const [row] = await sql<{ draft_profile_id: string | null; status: string }>(
      `select t.draft_profile_id, p.status
         from tenants t join profile_drafts p on p.id = $2
        where t.id = $1`,
      [tenant.id, draft.id],
    );
    expect(row!.draft_profile_id).toBeNull();
    expect(row!.status).toBe('approved');
  });

  it('refuses to promote a draft that was edited into nonsense', async () => {
    const tenant = await makeTenant('invalid');
    const draft = await storeDraft(
      tenant.id,
      'invalid.example',
      draftFor('Invalid Co'),
      emptyCrawl('https://invalid.example/'),
    );
    await withAdmin((db) =>
      db.query(
        `update profile_drafts set profile = jsonb_set(profile, '{timezone}', '5') where id = $1`,
        [draft.id],
      ),
    );
    await expect(approveDraft(draft.id)).rejects.toThrow(/not a valid profile/);
  });
});

describe('the onboarding checklist', () => {
  it('reports what is still missing, derived from the other tables', async () => {
    const tenant = await makeTenant('checklist');
    const before = await onboardingChecklist(tenant.id);

    expect(before.map((i) => i.key)).toEqual([
      'domain',
      'dns',
      'snippet',
      'profile',
      'first_lead',
    ]);
    expect(before.every((i) => !i.done)).toBe(true);
    expect(before.find((i) => i.key === 'profile')!.detail).toMatch(/nobody has signed it off/);

    const draft = await storeDraft(
      tenant.id,
      'checklist.example',
      draftFor('Checklist Co'),
      emptyCrawl('https://checklist.example/'),
    );
    const waiting = await onboardingChecklist(tenant.id);
    expect(waiting.find((i) => i.key === 'profile')!.detail).toBe('Draft waiting for review');

    await approveDraft(draft.id);
    const approved = await onboardingChecklist(tenant.id);
    expect(approved.find((i) => i.key === 'profile')!.done).toBe(true);
  });

  it('finds the snippet on the live site, or says why not', async () => {
    const tenant = await makeTenant('snippet');
    const [row] = await sql<{ site_key: string; domain: string }>(
      'select site_key, domain from tenants where id = $1',
      [tenant.id],
    );
    const siteKey = row!.site_key;

    const withoutTag = await checkSnippet(tenant.id, {
      fetchImpl: (async () =>
        new Response('<html><body>Nothing here</body></html>', {
          headers: { 'content-type': 'text/html' },
        })) as unknown as typeof fetch,
    });
    expect(withoutTag.found).toBe(false);
    expect(withoutTag.reason).toMatch(/no snippet/);

    const withTag = await checkSnippet(tenant.id, {
      fetchImpl: (async () =>
        new Response(
          `<html><body><script src="https://api.example/f.js" data-site-key="${siteKey}"></script></body></html>`,
          { headers: { 'content-type': 'text/html' } },
        )) as unknown as typeof fetch,
    });
    expect(withTag.found).toBe(true);

    const checklist = await onboardingChecklist(tenant.id);
    expect(checklist.find((i) => i.key === 'snippet')!.done).toBe(true);
  });

  it("does not accept somebody else's site key", async () => {
    const tenant = await makeTenant('wrongkey');
    const result = await checkSnippet(tenant.id, {
      fetchImpl: (async () =>
        new Response(
          '<html><body><script src="/f.js" data-site-key="someone-elses-key"></script></body></html>',
          { headers: { 'content-type': 'text/html' } },
        )) as unknown as typeof fetch,
    });
    expect(result.found).toBe(false);
    expect(result.reason).toMatch(/different site key/);
  });
});
