# LeadLine

The lead layer that sits behind the static websites you build for local service
businesses. A form submission gets a real reply from the owner's address within
a minute, every estimate gets chased, and Monday morning the owner gets one
email showing what it caught.

Multi-tenant: one API and one worker serve every client site. No per-client
deploys, ever.

## Stack

| Piece | Choice |
| --- | --- |
| API | Fastify 5 (`api/`) |
| Background work | Polling worker over a `jobs` table (`worker/`) |
| Database | Supabase Postgres, RLS on every table |
| Internal dashboard | Vue 3 + Vite (`dash/`), talks to `/admin` |
| Owner dashboard | Vue 3 + Vite (`app/`), passwordless, talks to `/app` |
| Shared code | types, db client, zod schemas (`shared/`) |
| Runtime | Node 20+, TypeScript strict, run with `tsx` |

## Layout

```
api/      Fastify HTTP server          worker/   job runner
dash/     internal ops dashboard       app/      the owner's dashboard
shared/   db client, types, schemas    scripts/  db-push, seed, onboard
supabase/ migrations                   tests/    cross-package tests (RLS)
```

## Setup

Two commands. The first is once, the second is every time.

```bash
pnpm bootstrap
```

Installs, creates `.env` from the example, generates `LEAD_LINK_SECRET` and
`ADMIN_TOKEN`, applies migrations and seeds the tenant. It stops and tells you
what to paste if `DATABASE_URL` is missing, and is safe to re-run — every step
checks whether it is already done. `pnpm bootstrap --check` reports and changes
nothing; `pnpm bootstrap --reset` drops and re-applies the schema first.
(Named `bootstrap` rather than `setup` because pnpm reserves `pnpm setup` for
installing itself, and would quietly run that instead.)

```bash
pnpm dev
```

Starts everything, in one terminal:

| | |
| --- | --- |
| ngrok tunnel | `https://$NGROK_DOMAIN` → `:3000` |
| API | http://localhost:3000 |
| Worker | jobs and the report scheduler |
| Owner app | http://localhost:5174 |
| Ops dashboard | http://localhost:5173 |
| Demo site | http://localhost:8080 |

The tunnel comes up **first**, and its URL is handed to the API and worker as
`PUBLIC_API_URL` before they boot. `env` is read once at boot, so the old
sequence — start everything, start ngrok, edit `.env`, restart everything —
could not be got right by accident. Now it cannot be got wrong.

It also writes the live URLs to `.env.local`, which [shared/src/env.ts](shared/src/env.ts)
loads over `.env`. A script run in a second terminal (`pnpm quote:simulate`,
`pnpm app:link`) builds links against the same tunnel without being told.

```bash
pnpm dev --local              # no tunnel; links point at localhost and reach nobody
pnpm dev --only api,worker    # any of: api, worker, app, dash, demo
```

Ctrl-C stops all of it.

`DATABASE_URL` must be a **session-mode** connection string (port 5432). The
transaction pooler on 6543 does not support `SET LOCAL ROLE`, which tenant
isolation depends on.

## Run everything from WSL, not Windows

`node_modules` holds platform-native binaries (esbuild, behind `tsx` and
`vitest`). Installing from one side and running from the other fails with a
wall of esbuild text about `@esbuild/win32-x64` vs `@esbuild/linux-x64`, and
rewrites `node_modules/.bin`, which breaks the other side until you reinstall.

Pick one. This repo is installed from **WSL**. `pnpm bootstrap` and `pnpm dev` both
check this first and say so plainly rather than letting five processes each
fail differently.

Recovery, if the two get mixed:

```bash
rm -rf node_modules */node_modules && pnpm install
```

The working copy is on `/mnt/c/...` under WSL 1, which shares the Windows
network stack — so `localhost:3000` is the same port on both sides, and WSL
processes appear in Windows `netstat` with PIDs Windows cannot kill. Expected,
not a conflict. Moving the checkout into the WSL filesystem (`~/leadline`)
would be faster and would retire this whole class of problem.

## Commands

| Command | What it does |
| --- | --- |
| `pnpm bootstrap` | Install, configure, migrate, seed. Once. `--check` reports only, `--reset` re-applies the schema |
| `pnpm dev` | Tunnel, API, worker, owner app, ops dash and demo site in one terminal. `--local`, `--only` |
| `pnpm db:push` | Apply pending migrations, tracked in `app_migrations` |
| `pnpm db:reset --yes` | Drop LeadLine's tables, then re-apply everything |
| `pnpm seed` | Create/refresh the seed tenant, prints its id and site key |
| `pnpm onboard <domain>` | Crawl a site, draft a business profile from it, create the tenant |
| `pnpm onboard <domain> --dry-run` | Same, writing nothing — what a prospect's site yields |
| `pnpm dev --only dash` | Just the ops dashboard on http://localhost:5173 (needs `ADMIN_TOKEN`) |
| `pnpm dev --only app` | Just the owner dashboard on http://localhost:5174 |
| `pnpm app:link [slug] [email]` | Print a magic link into the owner dashboard, sending no mail |
| `pnpm onboard:domain <slug> <domain>` | Register a client domain with Resend, print its DNS records |
| `pnpm verify:domain <slug> [--watch]` | Poll until SPF/DKIM/DMARC pass, then allow sending |
| `pnpm mail:test <slug> <you@email>` | Send one real email through the whole path |
| `pnpm build:snippet` | Minify the embed snippet and check it against the 4KB budget |
| `pnpm draft:preview <slug> [n]` | Print what the model would reply to recent leads, sending nothing |
| `pnpm report:preview <slug> [--seed-data]` | Build a real Monday report into `.preview/`, sending nothing |
| `pnpm quote:simulate <slug> [--send-now]` | Run a BCC'd estimate through the real ingestion path, locally |
| `pnpm test` | Vitest against a real Postgres (needs `DATABASE_URL`) |
| `pnpm typecheck` | `tsc --noEmit` across every package |

## How tenancy works

Every table has `tenant_id`, RLS enabled, and one policy scoping rows to
`current_setting('app.tenant_id')`.

The API and worker connect as an owner-level role, but every request-scoped
query runs through `withTenant()`, which does two inseparable things inside one
transaction:

```sql
set local role app_api;              -- non-owner role, no BYPASSRLS
select set_tenant_context($1::uuid); -- what the policies read
```

So a forgotten `WHERE tenant_id = ...` returns nothing instead of returning
another client's leads. Admin work — migrations, seeding, cross-tenant internal
reporting — goes through `withAdmin()` and bypasses RLS deliberately.

## How background work works

Nothing slow happens inside an HTTP request. Slow things are rows in `jobs`.

- The worker polls every 5s and claims with `FOR UPDATE SKIP LOCKED`, so two
  workers can run without double-sending anyone's customer an email.
- `attempts` increments at claim time, so a process that dies mid-job burns an
  attempt instead of retrying forever.
- Failures back off 30s, 2m, 10m, 1h, then `failed` at 5 attempts.
- A job stuck `running` for 10 minutes is assumed dead and requeued.
- **Every handler must be idempotent.** Jobs get replayed.

Enqueue from anywhere:

```ts
await enqueue(tenantId, 'answer_lead', { leadId }, { dedupeKey: `answer:${leadId}` });
```

## How mail works

Mail always goes out **as the client, from the client's own domain** — never
from `frontedesk.com`. `sendEmail()` refuses to send at all until that domain
has SPF, DKIM and DMARC passing, because a reply landing in spam is the fastest
way to make the whole product look fake.

Onboarding a client's domain:

```bash
pnpm onboard:domain volunteer-heat-air volunteerheatair.com   # prints DNS records
# add the records at their registrar (you control it — you built their site)
pnpm verify:domain volunteer-heat-air --watch                 # polls until green
pnpm mail:test volunteer-heat-air you@yourmail.com            # then read the headers
```

Two safety properties worth knowing:

- **Sends are claimed before they are sent.** The `messages` row is inserted
  with its `idempotency_key` first; only then does the Resend call happen. A
  replayed job finds the key taken and returns instead of emailing someone
  twice.
- **A paused tenant sends nothing.** If a tenant's bounce rate crosses
  `BOUNCE_PAUSE_THRESHOLD` over a 7-day window (with at least 20 sends, so a
  small sample can't trip it), the webhook pauses them and emails you. One
  client's bad list can sink deliverability for everyone on the account.

Customer replies currently go to the owner's own inbox. They move to a tracked
`reply+<token>@inbound.frontedesk.com` address once inbound MX is configured —
pointing replies at a domain with no MX would bounce a real customer's message,
so the fallback is deliberate.

## How capture works

One script tag and one attribute, on any static site you have ever built:

```html
<form data-leadline> ... </form>
<script src="https://api.frontedesk.com/f.js" data-site-key="..."></script>
```

The snippet finds any `form[data-leadline]`, adds an off-screen honeypot and a
visible consent line above the button, and takes over submit. It injects no CSS
at all — the form keeps whatever the site already gave it, which is why this
looks native everywhere without per-client work. 3.5KB minified, 1.5KB gzipped.

`POST /v1/leads` answers 200 immediately and does nothing slow inline. The lead
insert and the `answer_lead` job are enqueued **in the same transaction**, so a
lead cannot exist with nothing scheduled to answer it.

Four things guard the endpoint:

| Guard | Behaviour |
| --- | --- |
| Honeypot | Answers 200 and writes nothing, so the bot believes it worked and does not retry with a new shape |
| Turnstile | Optional. Fails **open** when unconfigured or when Cloudflare is unreachable — a dropped lead costs more than spam |
| Rate limit | 5/min per IP, 20/hour per site key, with `Retry-After` |
| Site key | Unknown keys get 401 |

Submitter IPs are stored only as a salted hash, never raw.

Run the demo page against a local API:

```bash
pnpm dev                       # then open http://localhost:8080
```

Serving the demo on a different port than the API is deliberate — it exercises
the real cross-origin path a client site takes, which is where the interesting
failures live. `pnpm dev` serves it rather than `python -m http.server` so the
snippet's `src` can be rewritten to whatever the API is actually on; a
hardcoded `localhost:3000` in the page is a broken snippet the moment there is
a tunnel.

## How the reply works

`answer_lead` loads the tenant's profile and the lead, makes one Haiku call
returning strict JSON, then decides what to do with it. The model is asked for
a classification *and* a draft in the same call, because the cheapest call is
the one you do not make twice.

**The guardrails are in code, not in the prompt.** The prompt says not to quote
prices or promise times; `checkReply()` in [shared/src/guardrails.ts](shared/src/guardrails.ts)
checks whether it listened, across both the text and the HTML body. Any of
these withholds the reply entirely:

| Rule | Catches |
| --- | --- |
| `no_price` | `$450`, `450 dollars`, `1200 USD`, `€900` |
| `no_clock_time` | `3pm`, `15:30`, `3:30pm`, `8 o'clock` — including truthful opening hours |
| `no_appointment_promise` | "we'll be there today", "booked you in" |

The clock-time rule is deliberately blunt. The reply has no reason to contain a
time, and *"we open at 7:30"* is one comma away from *"we'll be there at 7:30"*.

Every path that is not an AI reply ends the same way: **the owner gets a plain
notification email with the lead's details.** Kill switch off, model failed,
JSON unparseable, guardrail tripped, no email address on the lead — the owner
always hears about the lead. Nothing is ever silently dropped.

The kill switch is one SQL update:

```sql
update business_profiles set ai_replies_enabled = false where tenant_id = '...';
```

Spam is the only path that sends nothing: the lead is marked `spam` and stops.

## How the Monday report works

An owner who cannot see what happened cancels, no matter how well it worked.
This is the renewal engine, so it ships with v1.

### Scheduling

Monday at 7am **in each tenant's own timezone**. There is no crontab: a single
UTC cron would mail a Phoenix client at 4am, so the schedule is a query. Every
`REPORT_TICK_MS` the worker asks Postgres which tenants' local Monday 7am has
passed without a report going out, and enqueues a `weekly_report` job for each.

That also means a worker that was down all Monday morning still sends the
report when it comes back, instead of missing a tick and skipping the week.

Local wall-clock arithmetic is done in SQL with `at time zone`, so DST is
Postgres's problem, not ours — the week containing a fall-back Sunday is
correctly 169 hours long. The reverse direction (an instant, rendered in the
tenant's zone, to decide if a lead arrived after hours) is done in JS with
`Intl`, in [shared/src/hours.ts](shared/src/hours.ts).

A tenant is skipped when they are paused, have no profile, or were created
after the week being reported on — a client onboarded on Thursday should not
open with an email about a week they were not a customer for.

### Not sending it twice

Sending an owner two copies of his week looks worse than sending none, so three
layers stop it:

| Layer | What it catches |
| --- | --- |
| `report_runs` unique on `(tenant_id, kind, week_start)` | Two jobs for the same week |
| `sent_at`, stamped only after the send | A run claimed by a process that then died — the retry finishes it |
| `sendEmail` idempotency key | Everything else. This is the one that actually guarantees it |

A tenant with no `owner_emails` gets `skipped_reason` recorded rather than
retrying forever; that is an onboarding gap, not a transient failure.

### What it says

One sentence first, because some people read nothing else:

> 8 leads last week, 3 of them after hours, answered in under a minute.

Then the running attributed-revenue total, then every lead as a tappable row,
then a service-type breakdown. Spam is excluded from every figure and mentioned
once as a count — it is evidence of work done, not a lead.

"Still waiting on you" means a lead nothing has happened to since the automatic
reply (`status = 'new'`). Once inbound mail exists it can mean something
stronger; today that would be a claim we cannot back up.

A zero-lead week still sends. It is information the client is paying for, and
the internal digest flags them to you separately so you hear about it first.

### The passwordless lead page

Every row links to `/r/<token>` — no password, no login, no session. A password
is the single biggest killer of small-business dashboard use: he would hit the
reset flow once and never come back. So the signed token *is* the credential,
scoped to one tenant, one lead, one purpose, thirty days.

- **Stateless.** Payload is packed binary (38 bytes) plus an HMAC, which keeps
  the whole URL near 120 characters. That matters: mail clients line-wrap long
  URLs in the plain-text half of a message, and a wrapped URL is a dead link on
  the one feature the report depends on.
- **`GET` never mutates.** Mail gateways and link scanners fetch every URL in a
  message before a human sees it. A "mark won" `GET` would have every lead won
  by Monday lunchtime. All state changes are `POST`.
- **No JavaScript.** Plain form posts, so it works in every email client's
  in-app browser and on bad signal.
- **One tap to mark won.** The job value is asked for *after* the tap and is
  optional. If marking a lead won took a form, it would not get done.
- The token names the tenant the query runs as, so **RLS**, not a `WHERE`
  clause, is what stops one business's link reaching another's leads.

Set `LEAD_LINK_SECRET` before any report can go out — there is deliberately no
default, because a shared one would let anyone who read the source mark another
business's leads won:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### The number that renews the subscription

Attributed revenue is `sum(est_value_cents)` over leads that are `won` **and**
have `outcome_marked_at` set. That second condition is the point: only a person
tapping the link (or, later, the dashboard) sets it, so nothing a model guessed
and nothing a bad import wrote can ever inflate the figure you point at when
the client asks what they are paying for. `est_value_band` — the model's guess
— lives in a different column and never touches it.

### Preview it

```bash
pnpm report:preview volunteer-heat-air --seed-data
```

Lays down two weeks of fixture leads on the seed tenant — after-hours arrivals,
a 9pm Saturday emergency, won jobs with values, leads still waiting, spam — then
writes `.preview/weekly-report.html`, the text alternative, and the internal
digest. Sends nothing. Open the HTML at 390px wide; that is the only width that
matters.

Re-running replaces its own fixtures and leaves real leads alone.

### Your internal digest

One email to you covering every tenant: volume, week-over-week, answered count,
guardrail blocks, failed jobs, bounce rate, and last-lead timestamp. It exists
for one line in particular — **zero leads this week** — because a silent tenant
is a cancellation forming, and you want to hear about it on a Monday rather
than as a cancellation in November. Needs `INTERNAL_ALERT_EMAIL`.

## How quote follow-up works

The owner adds one address to the BCC field of the estimate they were already
sending. That is the whole integration.

```
joes-heating@quotes.frontedesk.com
```

### What happens to it

`email.received` from Resend carries **metadata only** — no body, no headers,
no attachment content. So the webhook does the three things that must be
synchronous and nothing else: check the signature, work out which client the
mail was delivered for, and check the sender is allowed. Then it enqueues.
Fetching the message, reading a PDF and calling a model are slow, and slow work
is a row in `jobs` — a webhook that does them inline times out, Resend retries,
and you chase one customer twice.

`received_for` is the field that identifies us. On a BCC our address never
appears in `to` — `to` is the customer — so matching on `to` would silently
ingest nothing at all.

### The two things that would lose a client

**Guessing.** One Haiku call returns the customer, the total and its own
confidence. Below `QUOTE_CONFIDENCE_FLOOR` we email the owner showing exactly
what we read and schedule nothing. A clarifying email costs one email; a
follow-up addressed to the wrong person about the wrong number costs the
relationship.

**Restating the price.** The prompt says never to name a number, and
`checkReply()` — the same guardrail as the 60-second reply — proves it. A model
that re-types $8,450 as $8,540 has quietly altered a contract, and the owner
finds out when the customer holds them to it.

### The sender allowlist is the security boundary

The BCC address is public by design: anyone who sees a BCC header learns it.
What stops a stranger injecting a fake estimate is that the `From` must be on
that client's `owner_emails`. Without it, follow-ups would go out over the
owner's name to a customer they never quoted.

### When the nudges land

+3, +7 and +14 days, at 8am **in the client's timezone**, never on a weekend —
a Saturday or Sunday date moves to the following Tuesday. Tuesday rather than
Monday is deliberate: Monday morning is the fullest inbox of the week and the
worst moment to ask someone to decide on a big number.

Each step is a job with `run_after` set to its date, so nothing polls for due
follow-ups; a step scheduled a fortnight out simply waits in `jobs`.

### Stopping

Checked **at send time**, not at schedule time — that is what makes it safe to
schedule the whole sequence up front. A customer who replies on day six must
not get the day seven nudge. The sequence halts when:

- the customer replies
- the owner marks the estimate won or lost from the Monday report
- the quote is expired

`stopped_at` is separate from `status` on purpose: a customer replying ends the
chase without the job being won or lost yet.

Follow-ups thread under the original estimate via `In-Reply-To` and
`References`. Without that they start a new conversation and read as automated,
which is the one thing they must not do.

### Try it without any DNS

```bash
pnpm quote:simulate volunteer-heat-air
```

Stubs exactly one thing — the call that fetches the message from Resend — and
runs everything else for real: the same handler, the same Haiku extraction, the
same scheduling, the same database. Add `--send-now` to fire follow-up #1,
`--vague` to see the ask-the-owner path, `--reply` to prove a customer reply
cancels the rest.

### Before it can run on real mail

| | |
| --- | --- |
| Public HTTPS URL | Resend posts the webhook; `localhost` is unreachable. A tunnel is enough for development |
| `RESEND_WEBHOOK_SECRET` | From the webhook you create at resend.com/webhooks |
| MX on `quotes.<domain>` | Points inbound mail at Resend |
| Inbound enabled | A separate Resend feature from sending |

## How after hours works

Mostly a routing rule on phase 04, which is why it is cheap to build and sounds
expensive.

`answer_lead` compares the lead's arrival against the client's `business_hours`
in their own timezone, with `holidays` checked first — otherwise the one lead
that arrives on Christmas gets a cheerful "we're open until five". The result
is **written onto the lead**, not recomputed later: an owner editing their hours
in November must not be able to rewrite what September's report said.

Out of hours, the reply changes shape. It says plainly in the first sentence
that the office is closed, says when someone will actually get back to them —
computed from the next real opening, or the owner's own words in
`after_hours_promise` — and asks for **more** than the daytime reply would,
because no human is stepping in until morning.

`nextOpening()` does the honest-expectation part: a Saturday 9pm lead is told
*Monday morning*, not *tomorrow*, because Sunday is closed.

The phase 04 guardrails still apply unchanged. "Monday morning" is not a clock
time and not an appointment promise, so it passes — there is a test for exactly
that, because an after-hours reply that gets withheld every time would be a
feature that silently never ships.

### The intake page

The after-hours reply carries a signed link to `/i/<token>`, styled with the
client's own colours and logo.

- **One question per screen.** A ten-field form at 9pm gets abandoned.
- **Every answer saves the moment it is given.** Someone who gives up after two
  questions has still told us two useful things, and the owner arrives knowing
  them. That is the whole reason for the shape.
- **Post-then-redirect.** A refresh on one bar of signal re-runs the GET, never
  the write.
- **No JavaScript**, and skippable throughout. Nothing here is worth losing the
  lead over.
- **14 days, not 30.** Shorter than the report links because this one goes to a
  customer and points at their home address. The TTL is keyed to the token
  purpose so no caller can mint a long-lived one by accident.

Photos go to a **private** Supabase bucket (`intake-photos`) under
`<tenantId>/<leadId>/<uuid>`, and are only ever read back through a signed URL
that expires. They are pictures of the inside of someone's house; a permanent
public link is a link that ends up forwarded in two years.

Without `SUPABASE_SERVICE_ROLE_KEY` the page still works and skips the photo
question rather than failing.

### Emergencies

If the classifier says `emergency` **and** the profile actually lists emergency
criteria, the owner gets a separate `[URGENT]` email immediately, whatever the
hour, with everything known so far and a `tel:` link.

It fires **before** the guardrail check on purpose. If the drafted customer
reply is withheld for a bad sentence, the owner still needs to know within
seconds that somebody has no heat tonight — the alert must not be collateral
damage from a different email.

`urgent_alert_sent_at` makes it once-only, so a replayed job cannot wake anyone
twice.

## How onboarding works

Phase 08. Two commands and one screen turn a website into a working client.

### Reading their site

```bash
pnpm onboard theirdomain.com               # crawl, draft, create the tenant
pnpm onboard theirdomain.com --dry-run     # crawl and draft, write nothing
pnpm onboard theirdomain.com --approve     # ...and make the profile live
```

The crawler reads up to 30 pages, obeys `robots.txt`, and visits them in
priority order rather than discovery order — `/`, `/contact`, `/about`,
`/services` before anything else — so hitting the page cap costs you a blog
post rather than their opening hours.

Boilerplate is removed **statistically**, not structurally. Stripping `<nav>`
and `<footer>` works on sites built this decade; the ones worth pitching to are
usually a table layout from 2011 with the phone number in a `<div>`. A line
that appears on more than 60% of pages is navigation whatever tag it is in. The
homepage is exempt — on a five-page site its header may be the only statement
of what the company does.

A **soft per-section quota** (`maxPages / 4`) keeps one section from taking the
whole budget. This is not hypothetical: the first real target had twenty
machine-written `/service-area/<slug>-in-<town>-tn` landing pages, which took 20
of 30 slots and left `/hvac-services` and `/plumbing-services` unread. The quota
is an ordering penalty rather than a filter, so a site whose real content *is*
twelve service pages still gets them once everything else has had its turn.

One Haiku call turns that into a draft profile: services, service area, hours,
timezone, tone notes, FAQ, emergency criteria, pricing language, plus an
explicit list of what it could **not** establish. That last list is the review
checklist, and the prompt is written to prefer a short certain answer to a long
plausible one.

Length limits in that schema **truncate rather than reject**. They exist to stop
a runaway generation filling a column, not to adjudicate prose — and a crawl is
thirty fetches of somebody's site plus a paid model call, far too expensive to
throw away because a note was one character over. Anything clipped, and any day
of `business_hours` that could not be read, is appended to `unknown_fields` so
the reviewer sees it. Wrong *types* and malformed clock times still fail.

The model's raw reply is written to `.preview/onboard-<domain>.json` before
anything is allowed to throw, so a failed parse still leaves you the answer.

### Nothing crawled is ever live on arrival

The draft lands in `profile_drafts` and `tenants.draft_profile_id` points at
it. It is not read at send time by anything; the live config is always
`business_profiles`.

That separation is not ceremony. The model is confident about opening hours it
inferred from a "24/7 emergency service" banner, and hours are what decide
whether a 5pm enquiry gets the daytime reply or the after-hours one. A profile
nobody has read is the most likely cause of a reply that embarrasses a client.

Approving copies the draft into `business_profiles` and stamps `approved_at`.
It deliberately does not touch `owner_emails` or any of the enable flags —
those are configuration a person set, and an approved re-crawl must never
quietly switch the AI back on for a client you turned it off for.

### The five things that have to be true

The checklist is **derived on every read**, not stored:

| | Where it comes from |
| --- | --- |
| Sending domain registered | `domains` |
| SPF, DKIM and DMARC passing | `domains.spf_ok` / `dkim_ok` / `dmarc_ok` |
| Snippet live on their site | `tenants.snippet_seen_at` |
| Profile approved | `business_profiles.approved_at` |
| First lead answered end to end | `leads.first_response_at` |

Four of the five are already facts in other tables. A checklist table that can
disagree with `domains` is worse than no checklist: it tells you a client is
configured while their mail bounces.

Only the snippet check needs its own column, because "we fetched their homepage
and found our tag" is not recorded anywhere else — and it is the one that
catches a site redesigned by the owner's nephew last weekend, which passes
every other check and quietly stopped sending leads three weeks ago.

### The ops dashboard

```bash
pnpm dev                 # http://localhost:5173, alongside everything else
```

Vue 3, no router, no component library. Four screens:

- **Clients** — leads this week and last, answered, guardrail blocks, bounce
  rate, failed jobs, last lead received, and what is still unfinished.
- **One client** — the checklist, the four switches, owner emails, domain
  status, recent leads, open estimates, and the draft review.
- **Draft review** — the profile form beside the pages it was read from,
  because the only useful question while reviewing one is "where did it get
  that".
- **Lead inspector** — the original message, the model's classification, the
  reply it wrote, whether the message was delivered, which guardrail tripped if
  one did, and the job's own error if it failed. Plus **regenerate** and
  **send again**.

The switches are `ai_replies_enabled`, `follow_ups_enabled`,
`after_hours_enabled`, and paused. `follow_ups_enabled` is checked at *send*
time, like every other stop condition — the sequence was scheduled a fortnight
ago — and skips only that step, so switching it back on resumes the chase
rather than needing the estimate re-ingested.

**Regenerate** exists because the two things that stop an accidental
double-email are `first_response_at` and the send's idempotency key. It clears
both and re-queues. That is a deliberate button behind a token, not a retry.

### Auth is a bearer token, not Supabase

The guide reaches for Supabase auth here. This dashboard reads across every
tenant as the owner role — a bounce-rate table with one row per client is
inherently cross-tenant, so RLS is not in play whatever the login looks like.
An identity provider would be a login screen in front of the same query, not a
security boundary. `ADMIN_TOKEN` is that same gate with fewer moving parts, and
the only person who needs it already has `.env` open.

Without `ADMIN_TOKEN` set, `/admin` is not registered at all.

## How the owner's dashboard works

Phase 09. A separate Vue app in `app/`, served at `app.frontedesk.com`, talking
to `/app` on the API. Mobile-first at 390px, because this gets opened one-handed
in a truck.

```bash
pnpm dev                    # http://localhost:5174, alongside everything else
```

### There is no password anywhere in the system

Magic link only. That is a product decision before it is a security one: an
owner-operator who meets a password field hits the reset flow once and never
comes back, and a dashboard nobody opens is a subscription cancelled in month
seven.

The link lands on the **API** at `/a/<token>`, not on the app — a cookie can
only be set by the origin it belongs to, and the app is static files. The API
verifies the token, sets an httpOnly session cookie and redirects.

| | |
| --- | --- |
| Magic link from the "email me a link" box | 1 day |
| Magic link in the Monday report | 30 days, same as the report's other links |
| Session cookie | 90 days, rolling — reissued once a day of use |

The threat model is honest about what this means: whoever holds the owner's
inbox can already read every lead, because the notification emails contain them
and the Monday report has thirty-day links that mark jobs won. A login link in
that same inbox is the same order of trust, not a new one.

What it buys in exchange: the token is signed, scoped to one tenant and one
person, and expires. **The role is read from the database on every request,
never from the token**, so disabling somebody's row takes effect on their next
tap rather than in ninety days. There is a test for exactly that.

`POST /app/request-link` always answers `{ ok: true }`, whether or not the
address has access. Telling a stranger "no account here" would turn the box into
a way to enumerate which local businesses are clients.

### Tenancy: our API, not the Supabase anon key

The guide asks for the anon key in the browser with RLS keyed on a JWT claim.
This codebase has no Supabase auth — tenancy is `SET LOCAL ROLE app_api` plus
`set_tenant_context()` — so that would mean a second policy on every table,
keyed differently, that has to agree with the first one forever.

Everything under `/app` runs inside `withTenant(session.tenantId)` instead. RLS
still enforces isolation at the database; a handler that forgot its `WHERE`
clause returns nothing rather than everything. And the browser holds no database
credential at all, not even the anon key, which is what that rule was protecting.

The guide's required test is in `api/test/owner-app.test.ts`: a correctly signed,
unexpired session for tenant A gets a 404 on tenant B's lead, and a write attempt
leaves B's row untouched.

### One screen

Top to bottom, no navigation:

1. **The action queue** — "3 leads need a callback, 2 estimates go cold this
   week." Every row is one tap from done: call (`tel:`), contacted, won, lost.
   Empty state says *You're all caught up* and shows nothing else.
2. **Leads** — filterable, newest first. Tapping opens a sheet with the original
   message, the reply we sent, the whole thread, and the intake answers and
   photographs if they completed the after-hours page.
3. **Estimates** — amount, days since sent, which nudge is next and when.
   "No reply yet" is the loudest thing in the row, because that column is the
   one that makes them money. Stop the chase, or bring the next nudge forward.
4. **The number** — attributed revenue since signup, gated on
   `outcome_marked_at`, with "only jobs you marked won are counted" printed
   under it. Conservative and boring on purpose: a figure that flatters gets
   checked once, found inflated, and then the product is the thing that
   exaggerates.
5. **Settings** — collapsed. Plain-English switches that say what turning them
   off actually means, plus the hours, services and towns the replies are
   written from.

Marking won asks for a job value as an optional *second* tap. The outcome is
already recorded whether or not they type a number — if marking a lead won took
a form, it would not get marked, and attributed revenue would quietly rot.

### Owner and staff

`owner_users` is the access list; `business_profiles.owner_emails` stays the
notification list. Who gets told about a lead is a different question from who
may log in and read every customer's phone number.

`staff` — the office manager — gets the same work queue and no revenue totals
anywhere: not in the number, not on a lead row, not in the detail sheet, and
settings are 403. What the business made is not something to leave on screen
when somebody borrows the tablet.

The phase 09 migration backfills `owner_users` from every existing
`owner_emails` entry as `owner`. They are already trusted with the contents of
every lead — that is what the notification email is — so a second manual grant
would be ceremony rather than security.

### Realtime is a 30-second poll

Supabase realtime needs the anon key in the browser and the JWT-claim RLS above.
A websocket kept alive for a screen opened once a week, to show a badge, is a
lot of machinery for the same badge. The app polls `/app/summary` every 30
seconds **while the tab is visible**, and shows a subtle "2 new leads — tap to
load" rather than moving anything under a thumb that is already going somewhere.

### The churn signal

`app.login` and `app.view` go into the existing `events` table — no second audit
table to look in when a client goes quiet. `owner_users.last_login_at` feeds the
internal digest, which now says:

```
Dormant:      1 not logged into the dashboard in 30 days

NOBODY HAS LOGGED IN FOR 30 DAYS:
  Volunteer Heating & Air (volunteer-heat-air) — last login never
  If this stays true, the Monday email is the product and the dashboard
  is a sales prop. That is a fine answer, but know which one it is.
```

## Phase status

| Phase | | |
| --- | --- | --- |
| 00 | Repo, database, tenancy | done |
| 01 | The spine and the worker | done |
| 02 | Mail that lands in the inbox | built, pending a real send |
| 03 | Capture: the form endpoint | done |
| 04 | The 60-second reply | done — 4.8s end to end |
| 05 | The Monday report | done |
| 06 | Quote follow-up by BCC | built; needs MX + a public URL to run live |
| 07 | After hours and the intake page | built; never seen a real 9pm lead |
| 08 | Ten-minute onboarding | done |
| 09 | The owner's dashboard | done |

Phases 0–5 are the sellable product. Ship through 5, then go sell.
