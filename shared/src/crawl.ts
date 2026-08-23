/**
 * A small, polite crawler for reading a local service business's website.
 *
 * This is not a general web crawler. It reads one site — twenty or thirty
 * pages of hand-written HTML on a five-page contractor site — well enough that
 * Haiku can turn it into a business profile. Everything here is tuned for that
 * and nothing else: no JS rendering, no sitemaps, no concurrency.
 *
 * Two decisions worth knowing about:
 *
 *   Boilerplate is removed statistically, not structurally. Stripping <nav>
 *   and <footer> catches the sites built this decade; the ones we are pitching
 *   to are usually a table layout from 2011 with the phone number in a <div>.
 *   A line that appears on most pages is navigation whatever tag it is in.
 *
 *   Pages are visited in a priority order, not discovery order. If the cap is
 *   reached partway through, we would rather have read /contact and /services
 *   than four blog posts about seasonal maintenance.
 */
import { htmlToText } from './inbound.js';
import { logger } from './logger.js';

export interface CrawledPage {
  url: string;
  title: string | null;
  /** Boilerplate-stripped visible text. */
  text: string;
  chars: number;
}

export interface SkippedPage {
  url: string;
  reason: string;
}

export interface CrawlResult {
  origin: string;
  pages: CrawledPage[];
  skipped: SkippedPage[];
}

export interface CrawlOptions {
  maxPages?: number;
  /** Per-request timeout. Contractor sites on cheap shared hosting are slow. */
  timeoutMs?: number;
  /** Politeness gap between requests. */
  delayMs?: number;
  /** Longest text kept per page, before the boilerplate pass. */
  maxCharsPerPage?: number;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
  /** Set false only for a site you own. Defaults to obeying robots.txt. */
  respectRobots?: boolean;
}

export const USER_AGENT =
  'LeadLineBot/1.0 (+onboarding crawl; contact the site owner who commissioned it)';

const DEFAULTS = {
  maxPages: 30,
  timeoutMs: 15_000,
  delayMs: 250,
  maxCharsPerPage: 12_000,
  respectRobots: true,
};

/** Extensions that are never a page of prose about the business. */
const BINARY = /\.(pdf|jpe?g|png|gif|webp|avif|svg|ico|mp4|mov|webm|mp3|zip|gz|dmg|exe|css|js|json|xml|rss|woff2?|ttf|eot)$/i;

/** Blocks that are chrome on every site that uses them. */
const CHROME =
  /<(script|style|noscript|svg|template|iframe|form|nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi;

/**
 * Paths worth reading first. A contractor's hours, service area and voice live
 * on almost exactly these pages; everything else is photographs.
 */
const PRIORITY: [RegExp, number][] = [
  [/^\/?$/, 0],
  [/contact/i, 1],
  [/about/i, 2],
  [/service-?area|areas?-we-serve|locations?/i, 3],
  [/services?|what-we-do|repair|install/i, 4],
  [/faq|questions/i, 5],
  [/hours|schedule|emergency/i, 6],
  [/financing|pricing|estimates?/i, 7],
  [/review|testimonial/i, 8],
];

/**
 * Rank, plus a penalty for depth.
 *
 * `/service-area` is worth reading. `/service-area/elite-hvac-repair-in-powell`
 * is one of twenty SEO doorway pages that say the same thing with the town
 * swapped, and without the depth penalty all twenty outrank `/services`.
 */
function priorityOf(pathname: string): number {
  const depth = pathname.split('/').filter(Boolean).length;
  for (const [pattern, rank] of PRIORITY) if (pattern.test(pathname)) return rank + depth;
  return 30 + depth;
}

/** First path segment. '' for the homepage. */
function sectionOf(pathname: string): string {
  return pathname.split('/').filter(Boolean)[0] ?? '';
}

/** Accepts 'example.com', 'https://example.com/', 'www.example.com/about'. */
export function normalizeOrigin(input: string): string {
  const withScheme = /^https?:\/\//i.test(input) ? input : `https://${input}`;
  const url = new URL(withScheme);
  return url.origin;
}

/** www.example.com and example.com are the same business. */
function sameSite(a: URL, b: URL): boolean {
  const strip = (h: string) => h.toLowerCase().replace(/^www\./, '');
  return strip(a.hostname) === strip(b.hostname);
}

/** Dedupe key: the fragment and tracking query are not a different page. */
function canonical(url: URL): string {
  const clean = new URL(url.toString());
  clean.hash = '';
  for (const key of [...clean.searchParams.keys()]) {
    if (/^(utm_|fbclid|gclid|ref$|source$)/i.test(key)) clean.searchParams.delete(key);
  }
  const path = clean.pathname.replace(/\/index\.(html?|php)$/i, '/').replace(/\/{2,}/g, '/');
  clean.pathname = path.length > 1 ? path.replace(/\/$/, '') : '/';
  return clean.toString();
}

export function extractTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return null;
  const text = htmlToText(match[1] ?? '').trim();
  return text.length > 0 ? text.slice(0, 200) : null;
}

export function extractLinks(html: string, base: URL): URL[] {
  const out: URL[] = [];
  const anchor = /<a\b[^>]*href\s*=\s*["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = anchor.exec(html)) !== null) {
    const href = (match[1] ?? '').trim();
    if (!href || /^(mailto:|tel:|javascript:|#|data:)/i.test(href)) continue;
    try {
      out.push(new URL(href, base));
    } catch {
      // A malformed href on somebody's homepage is not worth a log line.
    }
  }
  return out;
}

/** Chrome tags out, entities decoded, whitespace collapsed. */
export function pageText(html: string): string {
  return htmlToText(html.replace(CHROME, ' '));
}

/**
 * Drop lines that appear on most pages.
 *
 * The phone number in the header, the "24/7 Emergency Service" banner and the
 * eleven-item menu are on every page of the site. They are not wrong, they are
 * just repeated, and thirty copies of them crowd out the one page that
 * actually says which towns they cover. The homepage keeps everything: on a
 * five-page site the header text may be the only statement of what they do.
 */
export function stripCommonLines(pages: CrawledPage[]): CrawledPage[] {
  if (pages.length < 4) return pages;

  const counts = new Map<string, number>();
  for (const page of pages) {
    const seen = new Set<string>();
    for (const line of page.text.split('\n')) {
      const key = line.trim().toLowerCase();
      if (key.length < 3 || key.length > 120) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  const threshold = Math.max(3, Math.ceil(pages.length * 0.6));

  return pages.map((page, index) => {
    if (index === 0) return page;
    const text = page.text
      .split('\n')
      .filter((line) => {
        const key = line.trim().toLowerCase();
        if (key.length < 3 || key.length > 120) return true;
        return (counts.get(key) ?? 0) < threshold;
      })
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return { ...page, text, chars: text.length };
  });
}

/** The subset of robots.txt that matters: Disallow paths for everyone. */
export function parseRobots(body: string): string[] {
  const disallowed: string[] = [];
  let applies = false;
  for (const raw of body.split('\n')) {
    const line = raw.split('#')[0]!.trim();
    if (line === '') continue;
    const [field = '', ...rest] = line.split(':');
    const value = rest.join(':').trim();
    const name = field.trim().toLowerCase();
    if (name === 'user-agent') {
      applies = value === '*' || /leadline/i.test(value);
      continue;
    }
    if (applies && name === 'disallow' && value !== '') disallowed.push(value);
  }
  return disallowed;
}

function blockedByRobots(pathname: string, rules: string[]): boolean {
  return rules.some((rule) => pathname.startsWith(rule.replace(/\*$/, '')));
}

async function get(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  /** robots.txt is text/plain; every other fetch here wants HTML only. */
  accept: 'html' | 'text' = 'html',
): Promise<{ ok: boolean; status: number; contentType: string; body: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' },
    });
    const contentType = res.headers.get('content-type') ?? '';
    const wanted = accept === 'text' || /html/i.test(contentType);
    const body = res.ok && wanted ? await res.text() : '';
    return { ok: res.ok, status: res.status, contentType, body };
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read up to `maxPages` pages of one site, best pages first.
 *
 * Never throws for a page-level problem — a 404 on /old-specials is expected
 * and lands in `skipped`. It throws only when the homepage itself cannot be
 * fetched, because then there is nothing to draft a profile from.
 */
export async function crawlSite(domain: string, opts: CrawlOptions = {}): Promise<CrawlResult> {
  const maxPages = opts.maxPages ?? DEFAULTS.maxPages;
  const timeoutMs = opts.timeoutMs ?? DEFAULTS.timeoutMs;
  const delayMs = opts.delayMs ?? DEFAULTS.delayMs;
  const maxChars = opts.maxCharsPerPage ?? DEFAULTS.maxCharsPerPage;
  const respectRobots = opts.respectRobots ?? DEFAULTS.respectRobots;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const origin = normalizeOrigin(domain);
  const originUrl = new URL(origin);

  let robots: string[] = [];
  if (respectRobots) {
    try {
      const res = await get(`${origin}/robots.txt`, fetchImpl, timeoutMs, 'text');
      if (res.ok) robots = parseRobots(res.body || '');
    } catch {
      // No robots.txt, or it timed out. Absence means allowed.
    }
  }

  const queue: { url: string; priority: number; section: string }[] = [
    { url: origin + '/', priority: 0, section: '' },
  ];
  const seen = new Set<string>([canonical(new URL(origin + '/'))]);
  const pages: CrawledPage[] = [];
  const skipped: SkippedPage[] = [];
  const read = new Map<string, number>();
  let requests = 0;

  /**
   * How many pages one section may take before the rest of the site goes
   * first.
   *
   * Chancey & Reynolds has twenty `/service-area/*` landing pages, machine
   * written, near identical, town names swapped. Left alone they ate two
   * thirds of a thirty-page budget and `/services` was never read at all.
   *
   * The cap is soft on purpose: it is a penalty in the ordering, not a filter.
   * A site whose only real content is twelve genuine service pages still gets
   * them, once everything else has had its turn.
   */
  const quota = Math.max(4, Math.floor(maxPages / 4));
  const rank = (item: { priority: number; section: string }) =>
    item.priority + ((read.get(item.section) ?? 0) >= quota ? 1000 : 0);

  while (queue.length > 0 && pages.length < maxPages) {
    let pick = 0;
    for (let i = 1; i < queue.length; i++) {
      if (rank(queue[i]!) < rank(queue[pick]!)) pick = i;
    }
    const next = queue.splice(pick, 1)[0]!;
    read.set(next.section, (read.get(next.section) ?? 0) + 1);

    if (requests > 0) await sleep(delayMs);
    requests++;

    let res: Awaited<ReturnType<typeof get>>;
    try {
      res = await get(next.url, fetchImpl, timeoutMs);
    } catch (err) {
      skipped.push({ url: next.url, reason: err instanceof Error ? err.message : String(err) });
      if (pages.length === 0) {
        throw new Error(
          `Could not fetch ${next.url}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      continue;
    }

    if (!res.ok) {
      skipped.push({ url: next.url, reason: `HTTP ${res.status}` });
      if (pages.length === 0) {
        throw new Error(`${next.url} returned HTTP ${res.status}. Is the site up?`);
      }
      continue;
    }
    if (!res.body) {
      skipped.push({ url: next.url, reason: `not html (${res.contentType || 'unknown'})` });
      continue;
    }

    const text = pageText(res.body).slice(0, maxChars);
    // A nav-only page — a photo gallery, a thank-you page — tells the model
    // nothing and costs tokens.
    if (text.length < 120) {
      skipped.push({ url: next.url, reason: 'too little text' });
    } else {
      pages.push({
        url: next.url,
        title: extractTitle(res.body),
        text,
        chars: text.length,
      });
    }

    for (const link of extractLinks(res.body, new URL(next.url))) {
      if (!/^https?:$/i.test(link.protocol)) continue;
      if (!sameSite(link, originUrl)) continue;
      if (BINARY.test(link.pathname)) continue;
      if (respectRobots && blockedByRobots(link.pathname, robots)) continue;
      const key = canonical(link);
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({
        url: key,
        priority: priorityOf(link.pathname),
        section: sectionOf(link.pathname),
      });
    }
  }

  // What was left on the floor, and where the budget went. A crawl that reads
  // thirty pages of one section is the failure this logs.
  const sections = Object.fromEntries([...read.entries()].sort((a, b) => b[1] - a[1]));
  logger.info(
    {
      origin,
      pages: pages.length,
      skipped: skipped.length,
      requests,
      unread: queue.length,
      sections,
    },
    'crawl complete',
  );

  return { origin, pages: stripCommonLines(pages), skipped };
}
