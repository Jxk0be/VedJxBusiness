import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Precedence, strongest first: the real environment, then `.env.local`, then
 * `.env`.
 *
 * `.env.local` is written by `pnpm dev` and holds the URLs of whatever is
 * actually running — chiefly PUBLIC_API_URL, which is the ngrok tunnel rather
 * than localhost. It beats `.env` so a script started in a second terminal
 * builds the same links the running API and worker do, which is the fix for
 * the trap in CLAUDE.md: PUBLIC_API_URL defaulting to localhost and that
 * default reaching a real customer's inbox.
 *
 * But it must not beat a variable the caller actually exported. dotenv's
 * `override` overrides `process.env` too, so `FOO=x pnpm something` would be
 * silently ignored — including in tests. The snapshot below puts the real
 * environment back on top afterwards.
 */
const inherited = { ...process.env };
loadEnv({ path: path.resolve(here, '../../.env'), quiet: true });
loadEnv({ path: path.resolve(here, '../../.env.local'), override: true, quiet: true });
for (const [key, value] of Object.entries(inherited)) {
  if (value !== undefined) process.env[key] = value;
}

/** Treat an empty line in .env (FOO=) as unset, so defaults still apply. */
const blankAsUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  SUPABASE_URL: z.string().optional(),
  SUPABASE_ANON_KEY: z.string().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  PORT: z.coerce.number().int().positive().default(3000),

  // --- Mail (phase 02) ---------------------------------------------------
  // Optional so the repo boots without them; sendEmail() fails loudly with
  // instructions the first time it needs one.
  /** Sending-only key. This is what the API and worker run with. */
  RESEND_API_KEY: blankAsUndefined(z.string().startsWith('re_').optional()),
  /**
   * Full-access key, used only by the onboard/verify CLIs to create and check
   * domains. Kept separate so a leaked server key cannot touch your domains.
   */
  RESEND_ADMIN_API_KEY: blankAsUndefined(z.string().startsWith('re_').optional()),
  RESEND_WEBHOOK_SECRET: blankAsUndefined(z.string().optional()),
  /**
   * Signing secret for the inbound webhook. Resend issues one secret per
   * webhook, and inbound is a separate webhook from delivery events. Falls
   * back to RESEND_WEBHOOK_SECRET when they happen to share one.
   */
  RESEND_INBOUND_WEBHOOK_SECRET: blankAsUndefined(z.string().optional()),
  /**
   * Whether replies may be pointed at reply+<token>@INBOUND_DOMAIN.
   *
   * Off by default and deliberately explicit: this needs an MX record on
   * INBOUND_DOMAIN, and nothing else in the config can prove one exists. Turn
   * it on only after a real reply has round-tripped, because the failure mode
   * is a customer's message bouncing rather than reaching anyone.
   */
  INBOUND_REPLIES_ENABLED: blankAsUndefined(
    z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  ),
  /** Platform domain. Reply addresses live at reply+<token>@inbound.<this>. */
  APP_DOMAIN: blankAsUndefined(z.string().default('frontedesk.com')),
  INBOUND_DOMAIN: blankAsUndefined(z.string().default('inbound.frontedesk.com')),
  /** Where internal alerts (bounce spikes, paused tenants) go. */
  INTERNAL_ALERT_EMAIL: blankAsUndefined(z.string().email().optional()),
  /** Bounce rate above this pauses the tenant. 0.05 = 5%. */
  BOUNCE_PAUSE_THRESHOLD: blankAsUndefined(z.coerce.number().min(0).max(1).default(0.05)),

  // --- Lead capture (phase 03) -------------------------------------------
  /** Public origin of the API, used by the embed snippet. */
  PUBLIC_API_URL: blankAsUndefined(z.string().url().default('http://localhost:3000')),
  /** Cloudflare Turnstile. Optional: without it only the honeypot guards the form. */
  TURNSTILE_SITE_KEY: blankAsUndefined(z.string().optional()),
  TURNSTILE_SECRET_KEY: blankAsUndefined(z.string().optional()),
  /** Salt for hashing submitter IPs. Rotating it resets rate-limit history. */
  IP_HASH_SALT: blankAsUndefined(z.string().default('leadline-dev-salt')),
  RATE_LIMIT_PER_IP_PER_MIN: blankAsUndefined(z.coerce.number().int().positive().default(5)),
  RATE_LIMIT_PER_SITE_PER_HOUR: blankAsUndefined(z.coerce.number().int().positive().default(20)),

  // --- Model (phase 04) ---------------------------------------------------
  ANTHROPIC_API_KEY: blankAsUndefined(z.string().optional()),
  /** Haiku for everything. A few thousand tokens per lead is cents per month. */
  ANTHROPIC_MODEL: blankAsUndefined(z.string().default('claude-haiku-4-5')),

  /**
   * Where seed/dev mail goes. The seed profile uses .example addresses, which
   * hard-bounce against a real sending domain and count toward the tenant's
   * bounce rate — set this to a real inbox before running anything live.
   */
  DEV_TEST_EMAIL: blankAsUndefined(z.string().email().optional()),
  // --- Quote follow-up (phase 06) -----------------------------------------
  /**
   * Subdomain the per-tenant BCC addresses live on. Needs an MX record
   * pointing at Resend inbound before a single quote can arrive.
   */
  QUOTES_DOMAIN: blankAsUndefined(z.string().default('quotes.frontedesk.com')),
  /**
   * Below this the model is guessing, so we ask the owner instead. A wrong
   * customer name on a $12k estimate costs more than one clarifying email.
   */
  QUOTE_CONFIDENCE_FLOOR: blankAsUndefined(z.coerce.number().min(0).max(1).default(0.6)),
  /** Days after the estimate that each nudge goes out. */
  FOLLOW_UP_DAYS: blankAsUndefined(
    z.string().default('3,7,14').transform((v) =>
      v.split(',').map((n) => Number(n.trim())).filter((n) => Number.isFinite(n) && n > 0),
    ),
  ),
  /** Local hour follow-ups are sent at. */
  FOLLOW_UP_HOUR: blankAsUndefined(z.coerce.number().int().min(0).max(23).default(8)),

  // --- The Monday report (phase 05) ---------------------------------------
  /**
   * Signs the passwordless links in the weekly report. Required before any
   * report can go out; there is deliberately no default, because a shared one
   * would let anyone who read the source mark another business's leads won.
   *   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   */
  LEAD_LINK_SECRET: blankAsUndefined(
    z.string().min(32, 'LEAD_LINK_SECRET must be at least 32 characters').optional(),
  ),
  /** Local hour on Monday the owner's report goes out. */
  REPORT_HOUR: blankAsUndefined(z.coerce.number().int().min(0).max(23).default(7)),
  /** How often the scheduler checks whether any tenant's Monday has arrived. */
  REPORT_TICK_MS: blankAsUndefined(z.coerce.number().int().positive().default(300_000)),
  /** Timezone the internal cross-tenant digest is scheduled in — yours. */
  INTERNAL_REPORT_TZ: blankAsUndefined(z.string().default('America/New_York')),
  /** Whole-scheduler kill switch, for when you are replaying jobs by hand. */
  REPORTS_ENABLED: blankAsUndefined(
    z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  ),

  // --- The owner's dashboard (phase 09) -----------------------------------
  /**
   * Where the owner-facing app is served. The magic link lands on the API,
   * which sets the session cookie and redirects here.
   *
   * In production this should sit under the same registrable domain as
   * PUBLIC_API_URL (app.frontedesk.com and api.frontedesk.com), because the
   * session cookie is SameSite=Lax. A different domain needs SameSite=None,
   * which needs HTTPS on both and a third-party-cookie policy that is getting
   * worse every year, not better.
   */
  APP_URL: blankAsUndefined(z.string().url().default('http://localhost:5174')),
  /**
   * Marks the session cookie Secure and hardens it. Off in development
   * because localhost is http and the cookie would simply never be stored.
   */
  APP_COOKIE_SECURE: blankAsUndefined(
    z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  ),

  // --- Ops dashboard (phase 08) -------------------------------------------
  /**
   * Shared secret for /admin. One internal user, one secret, no login flow.
   *
   * The guide reaches for Supabase auth here. This dashboard reads across every
   * tenant as the owner role — it has to, a bounce-rate table is inherently
   * cross-tenant — so an identity provider would be a login screen in front of
   * the same query, not a security boundary. A bearer token is that same gate
   * with fewer moving parts, and the only person who needs it already has this
   * file open. Without it set, /admin is not registered at all.
   *   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   */
  ADMIN_TOKEN: blankAsUndefined(
    z.string().min(24, 'ADMIN_TOKEN must be at least 24 characters').optional(),
  ),

  WORKER_POLL_MS: z.coerce.number().int().positive().default(5000),
  WORKER_BATCH_SIZE: z.coerce.number().int().positive().default(5),
  WORKER_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
  throw new Error(`Invalid environment:\n${issues}\n\nCopy .env.example to .env and fill it in.`);
}

export const env = parsed.data;
export type Env = typeof env;
