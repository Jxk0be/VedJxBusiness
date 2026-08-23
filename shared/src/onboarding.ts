/**
 * Turning a website into a business profile.
 *
 * The profile is what every reply this business ever sends is written from —
 * its services, its hours, its voice, what it treats as an emergency. Filling
 * it in by hand is a forty-minute call with the owner, and the owner does not
 * want a forty-minute call. Reading it off the site they already have takes
 * ninety seconds and gets most of it right.
 *
 * Most, not all. Nothing in here is ever written straight to
 * business_profiles: the model's output lands in profile_drafts and waits for
 * a person. A guessed set of opening hours is not a small error — it decides
 * whether a lead at 5:30pm gets the daytime reply or the after-hours one.
 */
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { anthropic, extractJson } from './ai.js';
import { crawlSite, type CrawlResult, type CrawledPage } from './crawl.js';
import { withAdmin, sql } from './db.js';
import { env } from './env.js';
import { recordEvent } from './jobs.js';
import { logger } from './logger.js';
import { DAY_KEYS } from './hours.js';
import type { BusinessProfile } from './types.js';

// ---------------------------------------------------------------------------
// What the model must return
// ---------------------------------------------------------------------------

/**
 * Free text, trimmed rather than rejected.
 *
 * The first real run of this died on `unknown_fields[1]` being 61 characters
 * against a 60-character cap: thirty fetched pages and a paid model call
 * thrown away because a note the reviewer reads was one character long. Length
 * limits here exist to stop a runaway generation filling a column, not to
 * adjudicate prose. Anything that is merely too long gets cut.
 */
const text = (max: number) =>
  z.string().transform((s) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s));

/** Same reasoning for lists: take the first n, do not fail the run. */
const list = <T extends z.ZodTypeAny>(item: T, max: number) =>
  z.array(item).transform((a) => a.slice(0, max));

const clock = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'times must be 24-hour HH:MM');

/**
 * A day we cannot read becomes null — but null already means "closed", so a
 * malformed "9-5" would silently shut the office on a Tuesday. `draftProfile`
 * compares what came in against what survived and says so in unknown_fields.
 */
const dayHours = z.union([z.object({ open: clock, close: clock }), z.null()]).catch(null);

/**
 * Keys are checked against sun..sat rather than trusted. The model reaches for
 * "monday" and "Mon" about one time in twenty, and a stray key would sit in
 * the profile looking like a configured day that isAfterHours never reads.
 */
const businessHours = z
  .record(z.string(), dayHours)
  .transform((raw) => {
    const out: Record<string, { open: string; close: string } | null> = {};
    for (const [key, value] of Object.entries(raw)) {
      const day = key.slice(0, 3).toLowerCase();
      if ((DAY_KEYS as readonly string[]).includes(day)) out[day] = value;
    }
    return out;
  });

export const profileDraftSchema = z.object({
  business_name: text(120),
  /** Not a business_profiles column — printed for review, not stored live. */
  phone: text(40).nullable(),
  // A combined HVAC, plumbing and drains shop legitimately lists forty. This
  // is a runaway-generation guard, not an opinion about how many services a
  // company may offer.
  services: list(text(80), 45),
  service_area: z.object({
    base: text(120).nullable(),
    towns: list(text(80), 40),
    radius_miles: z.number().int().positive().max(200).nullable(),
  }),
  business_hours: businessHours,
  timezone: z.string().min(3).max(60),
  tone_notes: text(1200),
  faq: list(z.object({ q: text(200), a: text(600) }), 12),
  emergency_criteria: list(text(200), 12),
  pricing_language: text(600),
  /** Fields the site did not answer. These are what the review is for. */
  unknown_fields: list(text(120), 20),
  /** One paragraph, plain English, on what was inferred rather than read. */
  notes: text(2000),
});

export type ProfileDraft = z.infer<typeof profileDraftSchema>;

// ---------------------------------------------------------------------------
// The prompt
// ---------------------------------------------------------------------------

export function buildProfilePrompt(domain: string): string {
  return `You are reading the website of a local service business — HVAC, plumbing, electrical or roofing — and writing the configuration file that an assistant will use to answer their enquiries in their name.

The site belongs to a real company at ${domain}. Everything you write will be reviewed by a person before it goes live, so say plainly when you do not know something instead of filling the gap.

WHAT EACH FIELD IS FOR

business_name — the company's own name for itself, as it appears in their logo or page titles. Not the domain.

phone — their main published number, digits as they write them. Null if the site does not show one.

services — the work they actually do, in their own words, as short noun phrases: "AC repair", "Water heater installation". This list is a hard boundary: the assistant is forbidden from mentioning a service that is not on it, so leaving one off costs a job and inventing one costs the owner's credibility. Do not add services a company like this "probably" offers.

service_area — base is the town they operate out of. towns are the places they say they serve. radius_miles only if they state one; do not convert a list of towns into a radius.

business_hours — keys are sun mon tue wed thu fri sat. Each is { "open": "HH:MM", "close": "HH:MM" } in 24-hour time, or null for a day they are closed. Only fill this in from hours actually printed on the site. If the site says "24/7 emergency service", that is an emergency line, not opening hours — do not write 00:00 to 23:59. If no hours are published, return {} and say so in unknown_fields; a wrong guess here decides whether a 5pm enquiry gets the daytime reply or the after-hours one.

timezone — an IANA name inferred from where they are, e.g. "America/New_York".

tone_notes — how *they* write, described so someone else could imitate it. Formal or plain? Do they say "we" or "I"? Long paragraphs or short lines? Do they use exclamation marks, scripture, "y'all", family history, veteran or family-owned framing? Quote a short phrase they actually use if it is characteristic. This is what stops the replies sounding like a national call centre.

faq — questions their own copy answers, with the answer in their words, compressed. Real ones only: do they charge for estimates, do they offer financing, are they licensed, which brands do they service, how fast do they get out. Skip anything the site does not answer.

emergency_criteria — what this trade would treat as an emergency, grounded in what the site says. Be concrete and testable, the way an office manager would phrase it: "No heat when the outdoor temperature is below 40F", "Any smell of gas", "Water actively leaking". These decide whether a 2am enquiry wakes the owner up, so they must be checkable against what a customer wrote, not vague ("urgent problems").

pricing_language — one or two sentences instructing the assistant how to talk about money for this business, written from their site's own policy (free estimates, service call fee, financing available). The assistant never quotes a number regardless; this is about how it declines to.

unknown_fields — names of the fields above you could not establish from the site. Be honest and complete: this list is the review checklist.

notes — a short paragraph for the person reviewing this: what you inferred rather than read, anything contradictory across pages, anything that looked out of date.

RULES
- Use only what is on these pages. Do not use outside knowledge about the company, and do not fill a gap with what is typical for the trade.
- Prefer a shorter, certain answer to a longer, plausible one.
- If two pages disagree (an old hours block and a new one), take the one that reads as current and mention it in notes.

OUTPUT
Return one JSON object and nothing else — no prose, no markdown fences:
{
  "business_name": string,
  "phone": string | null,
  "services": string[],
  "service_area": { "base": string | null, "towns": string[], "radius_miles": number | null },
  "business_hours": { "mon": { "open": "07:30", "close": "17:00" } | null, ... },
  "timezone": string,
  "tone_notes": string,
  "faq": [{ "q": string, "a": string }],
  "emergency_criteria": string[],
  "pricing_language": string,
  "unknown_fields": string[],
  "notes": string
}`;
}

/**
 * The crawled pages, in priority order, inside a character budget.
 *
 * Thirty pages of a wordy site is comfortably six figures of characters. The
 * budget is spent from the front, and the front is /, /contact, /about,
 * /services — so what gets dropped is the eleventh photo gallery.
 */
export function buildProfileUserPrompt(
  pages: CrawledPage[],
  opts: { maxChars?: number } = {},
): string {
  const budget = opts.maxChars ?? 60_000;
  const parts: string[] = [];
  let used = 0;
  let included = 0;

  for (const page of pages) {
    if (used >= budget) break;
    const room = budget - used;
    const text = page.text.length > room ? `${page.text.slice(0, room)}\n[truncated]` : page.text;
    parts.push(
      `--- PAGE ${included + 1}: ${page.url}${page.title ? `\n    title: ${page.title}` : ''}\n\n${text}`,
    );
    used += text.length;
    included++;
  }

  const dropped = pages.length - included;

  return [
    `Here are ${included} page(s) from the site${dropped > 0 ? `, of ${pages.length} crawled` : ''}.`,
    '',
    parts.join('\n\n'),
    '',
    'Write the configuration JSON for this business.',
  ].join('\n');
}

export interface DraftProfileInput {
  domain: string;
  pages: CrawledPage[];
  maxChars?: number;
  /**
   * Handed the model's raw reply before it is parsed. The crawl and the call
   * both cost something; if the parse fails anyway, the caller can still keep
   * what came back.
   */
  onRaw?: (raw: string) => void;
}

/**
 * Lists that hit their cap.
 *
 * `services` is the hard boundary the reply is written against — the assistant
 * may not mention anything that is not on it — so quietly dropping the tail
 * costs the client jobs in whatever got cut. Say which list was clipped.
 */
export function truncatedLists(raw: unknown, parsed: ProfileDraft): string[] {
  const source = raw as Record<string, unknown> | null;
  if (!source) return [];

  const sizes: [string, unknown, number][] = [
    ['services', source.services, parsed.services.length],
    [
      'service_area.towns',
      (source.service_area as { towns?: unknown } | undefined)?.towns,
      parsed.service_area.towns.length,
    ],
    ['faq', source.faq, parsed.faq.length],
    ['emergency_criteria', source.emergency_criteria, parsed.emergency_criteria.length],
  ];

  return sizes
    .filter(([, before, after]) => Array.isArray(before) && before.length > after)
    .map(
      ([field, before, after]) =>
        `${field} (${(before as unknown[]).length} found, only the first ${after} kept)`,
    );
}

/** Which days the model sent that we could not read. */
export function unreadableDays(raw: unknown, parsed: ProfileDraft['business_hours']): string[] {
  const hours = (raw as { business_hours?: Record<string, unknown> } | null)?.business_hours;
  if (!hours || typeof hours !== 'object') return [];

  const lost: string[] = [];
  for (const [key, value] of Object.entries(hours)) {
    const day = key.slice(0, 3).toLowerCase();
    if (!(DAY_KEYS as readonly string[]).includes(day)) continue;
    // The model said the office is open, and what survived says closed.
    if (value !== null && parsed[day] === null) lost.push(day);
  }
  return lost;
}

/** The real model call. Injectable at the call site so tests need no key. */
export async function draftProfile(input: DraftProfileInput): Promise<ProfileDraft> {
  const response = await anthropic().messages.create({
    model: env.ANTHROPIC_MODEL,
    max_tokens: 4000,
    system: buildProfilePrompt(input.domain),
    messages: [
      {
        role: 'user',
        content: buildProfileUserPrompt(input.pages, { maxChars: input.maxChars }),
      },
    ],
  });

  const text = response.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');

  logger.info(
    { in: response.usage.input_tokens, out: response.usage.output_tokens },
    'profile draft complete',
  );

  input.onRaw?.(text);

  let raw: unknown;
  try {
    raw = JSON.parse(extractJson(text));
  } catch (err) {
    throw new Error(
      `The model did not return JSON (${err instanceof Error ? err.message : String(err)}). ` +
        `It replied with ${text.length} characters starting: ${text.slice(0, 120)}`,
    );
  }

  const result = profileDraftSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`The model's profile did not match the expected shape:\n${issues}`);
  }

  const lost = unreadableDays(raw, result.data.business_hours);
  if (lost.length > 0) {
    // Silently dropping these would read as "closed on Tuesday", which is
    // exactly the mistake that sends a 5pm lead down the after-hours path.
    result.data.unknown_fields.push(`business_hours (${lost.join(', ')} unreadable)`);
  }
  // Everything the schema clipped goes on the reviewer's list too. A cap that
  // nobody is told about is the same bug as a wrong answer.
  result.data.unknown_fields.push(...truncatedLists(raw, result.data));

  return result.data;
}

// ---------------------------------------------------------------------------
// Storing and approving
// ---------------------------------------------------------------------------

export interface StoredDraft {
  id: string;
  tenantId: string;
  profile: ProfileDraft;
  pages: number;
}

/**
 * Write the draft and point the tenant row at it.
 *
 * A new draft supersedes an unreviewed one rather than piling up: two drafts
 * of the same site are a re-crawl, not two opinions worth keeping. Reviewed
 * ones stay, so you can see what the site said before its redesign.
 */
export async function storeDraft(
  tenantId: string,
  domain: string,
  profile: ProfileDraft,
  crawl: CrawlResult,
): Promise<StoredDraft> {
  const sources = crawl.pages.map((p) => ({
    url: p.url,
    title: p.title,
    chars: p.chars,
    text: p.text.slice(0, 8000),
  }));

  return withAdmin(async (db) => {
    await db.query(
      `delete from profile_drafts where tenant_id = $1 and status = 'draft'`,
      [tenantId],
    );
    const { rows } = await db.query<{ id: string }>(
      `insert into profile_drafts
         (tenant_id, source_domain, status, profile, sources, model_notes, model, pages_crawled)
       values ($1, $2, 'draft', $3::jsonb, $4::jsonb, $5, $6, $7)
       returning id`,
      [
        tenantId,
        domain,
        JSON.stringify(profile),
        JSON.stringify(sources),
        profile.notes,
        env.ANTHROPIC_MODEL,
        crawl.pages.length,
      ],
    );
    const id = rows[0]!.id;
    await db.query(`update tenants set draft_profile_id = $2 where id = $1`, [tenantId, id]);
    await recordEvent(
      tenantId,
      'onboarding.draft_created',
      id,
      { domain, pages: crawl.pages.length, unknown: profile.unknown_fields },
      db,
    );
    return { id, tenantId, profile, pages: crawl.pages.length };
  });
}

/** The columns of business_profiles a draft is allowed to fill. */
function profileColumns(draft: ProfileDraft) {
  return {
    services: draft.services,
    service_area: {
      ...(draft.service_area.base ? { base: draft.service_area.base } : {}),
      towns: draft.service_area.towns,
      ...(draft.service_area.radius_miles
        ? { radius_miles: draft.service_area.radius_miles }
        : {}),
    },
    business_hours: draft.business_hours,
    timezone: draft.timezone,
    tone_notes: draft.tone_notes,
    faq: draft.faq,
    emergency_criteria: draft.emergency_criteria,
    pricing_language: draft.pricing_language,
  };
}

/**
 * Promote a draft to the live profile.
 *
 * Deliberately does not touch owner_emails or any of the enable flags. Those
 * are configuration a person set, not something read off a website, and an
 * approved re-crawl must never quietly turn the kill switch back on.
 */
export async function approveDraft(draftId: string): Promise<{ tenantId: string }> {
  return withAdmin(async (db) => {
    const { rows } = await db.query<{
      id: string;
      tenant_id: string;
      profile: ProfileDraft;
      status: string;
    }>(`select id, tenant_id, profile, status from profile_drafts where id = $1`, [draftId]);

    const draft = rows[0];
    if (!draft) throw new Error(`No profile draft ${draftId}`);

    // Re-validated on the way out, not just on the way in: between the crawl
    // and this moment a person edited it in a textarea.
    const parsed = profileDraftSchema.safeParse(draft.profile);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new Error(
        `Draft ${draftId} is not a valid profile: ${first?.path.join('.')} ${first?.message}`,
      );
    }

    const cols = profileColumns(parsed.data);

    await db.query(
      `insert into business_profiles
         (tenant_id, services, service_area, business_hours, timezone, tone_notes,
          faq, emergency_criteria, pricing_language, approved_at)
       values ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, $6, $7::jsonb, $8::jsonb, $9, now())
       on conflict (tenant_id) do update
         set services           = excluded.services,
             service_area       = excluded.service_area,
             business_hours     = excluded.business_hours,
             timezone           = excluded.timezone,
             tone_notes         = excluded.tone_notes,
             faq                = excluded.faq,
             emergency_criteria = excluded.emergency_criteria,
             pricing_language   = excluded.pricing_language,
             approved_at        = now()`,
      [
        draft.tenant_id,
        JSON.stringify(cols.services),
        JSON.stringify(cols.service_area),
        JSON.stringify(cols.business_hours),
        cols.timezone,
        cols.tone_notes,
        JSON.stringify(cols.faq),
        JSON.stringify(cols.emergency_criteria),
        cols.pricing_language,
      ],
    );

    await db.query(
      `update profile_drafts set status = 'approved', reviewed_at = now() where id = $1`,
      [draftId],
    );
    await db.query(
      `update tenants set draft_profile_id = null where id = $1 and draft_profile_id = $2`,
      [draft.tenant_id, draftId],
    );
    await recordEvent(draft.tenant_id, 'onboarding.profile_approved', draftId, {}, db);

    return { tenantId: draft.tenant_id };
  });
}

/** Save edits made in the dashboard without promoting them. */
export async function updateDraft(draftId: string, profile: ProfileDraft): Promise<void> {
  await withAdmin(async (db) => {
    const { rowCount } = await db.query(
      `update profile_drafts set profile = $2::jsonb, model_notes = $3
        where id = $1 and status = 'draft'`,
      [draftId, JSON.stringify(profile), profile.notes],
    );
    if (rowCount === 0) throw new Error(`No editable draft ${draftId}`);
  });
}

// ---------------------------------------------------------------------------
// Is this client actually configured?
// ---------------------------------------------------------------------------

export interface ChecklistItem {
  key: 'domain' | 'dns' | 'snippet' | 'profile' | 'first_lead';
  label: string;
  done: boolean;
  detail: string;
}

/**
 * The five things that have to be true before a client is live.
 *
 * Derived on every read rather than stored. Four of the five are already facts
 * in other tables, and a checklist that can disagree with the domains table is
 * worse than no checklist — it tells you a client is configured while their
 * mail bounces.
 */
export async function onboardingChecklist(tenantId: string): Promise<ChecklistItem[]> {
  const [row] = await sql<{
    domain: string | null;
    snippet_seen_at: Date | null;
    snippet_checked_at: Date | null;
    verified_domain: string | null;
    spf_ok: boolean | null;
    dkim_ok: boolean | null;
    dmarc_ok: boolean | null;
    approved_at: Date | null;
    has_profile: boolean;
    draft_profile_id: string | null;
    answered_leads: number;
    total_leads: number;
  }>(
    `select t.domain,
            t.snippet_seen_at,
            t.snippet_checked_at,
            t.draft_profile_id,
            d.domain    as verified_domain,
            d.spf_ok,
            d.dkim_ok,
            d.dmarc_ok,
            bp.approved_at,
            (bp.tenant_id is not null)                                   as has_profile,
            coalesce(l.answered, 0)::int                                 as answered_leads,
            coalesce(l.total, 0)::int                                    as total_leads
       from tenants t
       left join lateral (
         select domain, spf_ok, dkim_ok, dmarc_ok
           from domains
          where tenant_id = t.id
          order by (status = 'verified') desc, verified_at desc nulls last
          limit 1
       ) d on true
       left join business_profiles bp on bp.tenant_id = t.id
       left join lateral (
         select count(*)::int as total,
                count(*) filter (where first_response_at is not null)::int as answered
           from leads where tenant_id = t.id
       ) l on true
      where t.id = $1`,
    [tenantId],
  );

  if (!row) throw new Error(`No tenant ${tenantId}`);

  const dnsOk = Boolean(row.spf_ok && row.dkim_ok && row.dmarc_ok);

  return [
    {
      key: 'domain',
      label: 'Sending domain registered',
      done: Boolean(row.verified_domain),
      detail: row.verified_domain
        ? `${row.verified_domain}`
        : 'Run pnpm onboard:domain <slug> <domain>',
    },
    {
      key: 'dns',
      label: 'SPF, DKIM and DMARC passing',
      done: dnsOk,
      detail: row.verified_domain
        ? [
            `SPF ${row.spf_ok ? 'ok' : 'missing'}`,
            `DKIM ${row.dkim_ok ? 'ok' : 'missing'}`,
            `DMARC ${row.dmarc_ok ? 'ok' : 'missing'}`,
          ].join(' · ')
        : 'No domain registered yet',
    },
    {
      key: 'snippet',
      label: 'Capture snippet live on their site',
      done: Boolean(row.snippet_seen_at),
      detail: row.snippet_seen_at
        ? `Seen ${row.snippet_seen_at.toISOString().slice(0, 10)}`
        : row.snippet_checked_at
          ? `Checked ${row.snippet_checked_at.toISOString().slice(0, 10)}, not found`
          : 'Never checked',
    },
    {
      key: 'profile',
      label: 'Business profile approved',
      done: Boolean(row.approved_at),
      detail: row.approved_at
        ? `Approved ${row.approved_at.toISOString().slice(0, 10)}`
        : row.draft_profile_id
          ? 'Draft waiting for review'
          : row.has_profile
            ? 'Profile exists but nobody has signed it off'
            : 'Run pnpm onboard <domain>',
    },
    {
      key: 'first_lead',
      label: 'First lead answered end to end',
      done: row.answered_leads > 0,
      detail:
        row.answered_leads > 0
          ? `${row.answered_leads} of ${row.total_leads} leads answered`
          : row.total_leads > 0
            ? `${row.total_leads} lead(s) received, none answered yet`
            : 'No leads yet — submit their contact form',
    },
  ];
}

export interface SnippetCheck {
  domain: string | null;
  found: boolean;
  reason: string;
}

/**
 * Fetch the client's homepage and look for our tag.
 *
 * The one item on the checklist nothing else can tell you. A site that was
 * redesigned by the owner's nephew last weekend still passes DNS, still has an
 * approved profile, and quietly stopped sending leads three weeks ago.
 */
export async function checkSnippet(
  tenantId: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<SnippetCheck> {
  const [tenant] = await sql<{ domain: string | null; site_key: string }>(
    `select domain, site_key from tenants where id = $1`,
    [tenantId],
  );
  if (!tenant) throw new Error(`No tenant ${tenantId}`);
  if (!tenant.domain) return { domain: null, found: false, reason: 'no domain on the tenant row' };

  const fetchImpl = opts.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15_000);

  let found = false;
  let reason: string;
  try {
    const url = /^https?:\/\//i.test(tenant.domain) ? tenant.domain : `https://${tenant.domain}`;
    const res = await fetchImpl(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': 'LeadLineBot/1.0 (+snippet check)' },
    });
    if (!res.ok) {
      reason = `HTTP ${res.status}`;
    } else {
      const html = await res.text();
      const hasKey = html.includes(tenant.site_key);
      const hasScript = /\/f(\.min)?\.js/i.test(html);
      found = hasKey && hasScript;
      reason = found
        ? 'snippet found'
        : hasScript
          ? 'f.js is on the page but with a different site key'
          : hasKey
            ? 'site key present but no f.js script tag'
            : 'no snippet on the homepage';
    }
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(timer);
  }

  await withAdmin(async (db) => {
    await db.query(
      `update tenants
          set snippet_checked_at = now(),
              snippet_seen_at = case when $2 then now() else snippet_seen_at end
        where id = $1`,
      [tenantId, found],
    );
  });

  return { domain: tenant.domain, found, reason };
}

// ---------------------------------------------------------------------------
// Creating the tenant itself
// ---------------------------------------------------------------------------

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\.(com|net|org|co|us|biz|info|services|plumbing|hvac)$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

export interface EnsureTenantInput {
  name: string;
  slug: string;
  domain: string;
}

export interface EnsuredTenant {
  id: string;
  name: string;
  slug: string;
  siteKey: string;
  created: boolean;
}

/**
 * Find or create the tenant row, its inbound address and an empty profile.
 *
 * Status starts at 'onboarding', which sendEmail treats as allowed to send —
 * you need a test lead to round-trip before the client is 'active', and a
 * status that blocks mail would make that impossible.
 */
export async function ensureTenant(input: EnsureTenantInput): Promise<EnsuredTenant> {
  const bare = input.domain.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');

  return withAdmin(async (db) => {
    const existing = await db.query<{ id: string; name: string; slug: string; site_key: string }>(
      `select id, name, slug, site_key from tenants where slug = $1 or lower(domain) = lower($2)`,
      [input.slug, bare],
    );

    if (existing.rows[0]) {
      const row = existing.rows[0];
      return { id: row.id, name: row.name, slug: row.slug, siteKey: row.site_key, created: false };
    }

    const { rows } = await db.query<{ id: string; name: string; slug: string; site_key: string }>(
      `insert into tenants (name, slug, domain, status, inbound_address)
       values ($1, $2, $3, 'onboarding', $4)
       returning id, name, slug, site_key`,
      [input.name, input.slug, bare, `${input.slug}@${env.QUOTES_DOMAIN}`],
    );
    const tenant = rows[0]!;

    // An empty profile row so every join downstream has something to find.
    // It stays unapproved until a person reads the draft.
    await db.query(
      `insert into business_profiles (tenant_id) values ($1) on conflict (tenant_id) do nothing`,
      [tenant.id],
    );
    await recordEvent(tenant.id, 'onboarding.tenant_created', tenant.id, { domain: bare }, db);

    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      siteKey: tenant.site_key,
      created: true,
    };
  });
}

export interface OnboardResult {
  tenant: EnsuredTenant;
  crawl: CrawlResult;
  draft: StoredDraft;
}

export interface OnboardOptions {
  name?: string;
  slug?: string;
  maxPages?: number;
  maxChars?: number;
  respectRobots?: boolean;
  /** Handed the model's raw reply, for saving it before anything can fail. */
  onRaw?: (raw: string) => void;
  /** Injected in tests. */
  crawl?: typeof crawlSite;
  draft?: typeof draftProfile;
}

/** Crawl a site, draft a profile from it, and park the draft for review. */
export async function onboardDomain(
  domain: string,
  opts: OnboardOptions = {},
): Promise<OnboardResult> {
  const crawler = opts.crawl ?? crawlSite;
  const drafter = opts.draft ?? draftProfile;
  const bare = domain.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');

  const crawl = await crawler(domain, {
    maxPages: opts.maxPages,
    respectRobots: opts.respectRobots,
  });
  if (crawl.pages.length === 0) {
    throw new Error(`Nothing readable at ${domain}. Is it a JavaScript-only site?`);
  }

  const profile = await drafter({
    domain: bare,
    pages: crawl.pages,
    maxChars: opts.maxChars,
    onRaw: opts.onRaw,
  });

  const tenant = await ensureTenant({
    name: opts.name ?? profile.business_name,
    slug: opts.slug ?? slugify(profile.business_name || bare),
    domain: bare,
  });

  const draft = await storeDraft(tenant.id, bare, profile, crawl);
  return { tenant, crawl, draft };
}

/** Shape returned to the dashboard: the live profile plus its pending draft. */
export interface ProfileReview {
  profile: BusinessProfile | null;
  draft: {
    id: string;
    status: string;
    sourceDomain: string;
    profile: ProfileDraft;
    sources: { url: string; title: string | null; chars: number; text: string }[];
    modelNotes: string | null;
    pagesCrawled: number;
    createdAt: Date;
  } | null;
}
