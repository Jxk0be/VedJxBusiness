# LeadLine — working notes

Multi-tenant lead layer for local service businesses, built from a ten-phase
guide (`~/Downloads/leadline-build-guide_2.html`). All ten phases are built.
Phases 0–5 are the sellable product; 6–9 were built ahead of anyone asking.

Full architecture and commands are in [README.md](README.md). This file is the
things that are easy to get wrong.

**How Jake works:** one phase at a time, each verified against real
infrastructure before moving on. He runs `pnpm dev` himself and will say when
it is up. Real sends go to his own inbox via `DEV_TEST_EMAIL`
plus-addressing — tell him before triggering one, it has surprised him once.

**Running it is two commands.** `pnpm bootstrap` once (install, `.env`, secrets,
migrations, seed), then `pnpm dev` — which brings up the ngrok tunnel, API,
worker, owner app, ops dash and demo site in one terminal, and stops them all
on Ctrl-C. `pnpm dev --local` skips the tunnel; `pnpm dev --only api,worker`
narrows it. Do not tell him to run `dev:api` and `dev:worker` separately.

**Useful local tools** (all send nothing):

```
pnpm report:preview volunteer-heat-air --seed-data   # builds a real Monday report into .preview/
pnpm quote:simulate volunteer-heat-air               # runs a BCC'd estimate through the real path
pnpm onboard <domain> --dry-run                      # crawls + drafts a profile, writes nothing
```

`--dry-run` is the one to reach for on a prospect: it costs one Haiku call and
tells you whether their site is readable at all before you decide to take them
on.

## Environment

- **This repo runs from WSL now.** `node_modules` holds linux binaries and the
  working copy lives at `/mnt/c/Users/Jeiku/Desktop/VedJxBusiness` under
  **WSL 1**. Jake runs `pnpm dev` there — one command for everything.
  Nothing in the repo runs from Windows any more: `pnpm`, `tsx` and `vitest`
  all fail on the esbuild binary. `scripts/preflight.cjs` catches it and says
  so. Pick one side and stay on it; switching means
  `rm -rf node_modules */node_modules && pnpm install`.
- **Driving it from a Windows-side agent shell**, every command has to be
  wrapped — a login-interactive shell, because node comes from nvm:
  ```
  wsl.exe -e bash -lic "cd /mnt/c/Users/Jeiku/Desktop/VedJxBusiness && pnpm test"
  ```
  `wsl.exe -e bash -c` (no `-li`) cannot find node. Long-running processes
  started this way do not reliably survive, and `pkill` through `wsl.exe` often
  does not stick — ask Jake to restart `pnpm dev` rather than fighting it. If
  you must start it yourself to test, background it with an explicit
  `sleep N; kill -INT $PID` so nothing is orphaned holding port 3000.
- **WSL 1 shares the Windows network stack**, so `localhost:3000` is the same
  port on both sides, and WSL processes show up in Windows `netstat` with PIDs
  Windows cannot kill. That is expected, not a conflict.
- **No Docker**, so no local Supabase. Migrations run via `pnpm db:push`
  (`scripts/db-push.ts`) against `DATABASE_URL`, tracked in `app_migrations`.
- `DATABASE_URL` must be Supabase's **session pooler (port 5432)**. The
  transaction pooler on 6543 does not support `SET LOCAL ROLE`, which the whole
  tenancy model depends on.
- `pnpm install` does not run automatically before scripts (`verifyDepsBeforeRun`
  is off in `pnpm-workspace.yaml`) — run it yourself after changing deps.

## Non-obvious decisions

| Decision | Why |
| --- | --- |
| `withTenant()` does `SET LOCAL ROLE app_api` *and* `set_tenant_context()` together | The role switch is what makes RLS apply at all; the API connects as an owner-level role. Splitting them silently disables isolation. |
| Guardrails run in code after the model returns | The prompt is guidance; `checkReply()` is the rule. One hallucinated price on a $12k install ends the client relationship. |
| Any clock time fails the guardrail, including true opening hours | "we open at 7:30" is one comma from "we'll be there at 7:30". The reply has no reason to contain a time. |
| Turnstile fails **open** (unconfigured or Cloudflare down) | A dropped lead costs the client a job and costs you the client. Spam costs a fraction of a cent. |
| Honeypot returns 200 and writes nothing | A bot told "rejected" returns with a new shape; a bot told "thanks" moves on. |
| Every non-reply path still emails the owner | Kill switch, model failure, guardrail trip, no email address — the owner always hears about the lead. Only spam is silent. |
| Reply-To is gated on `INBOUND_REPLIES_ENABLED`, not on a webhook secret | A secret proves a webhook exists, not that a mailbox does. Gating on the secret meant configuring the *delivery* webhook silently pointed replies at a domain with no MX. |
| Reply-To falls back to the owner's inbox | The tracked `reply+<token>@inbound.frontedesk.com` address only activates once inbound MX exists. Pointing replies at a domain with no MX bounces a real customer's message. |
| `est_value_band` (model guess) is separate from `est_value_cents` (owner-entered) | Attributed revenue is the renewal argument; it must never contain a model's estimate. |
| Sends claim their `messages` row *before* calling Resend | A crash between claim and send is recoverable; a crash after sending would double-email a customer on replay. |
| Rate limits are in-memory | Exact at one API instance. The failure mode at two is a doubled allowance, not a lost lead. Move to Postgres when a second instance exists, not before. |
| Reports are scheduled by a query, not a crontab | Tenants have different Mondays. A UTC cron mails a Phoenix client at 4am. It also means a worker down all Monday morning still sends when it comes back. |
| Week boundaries in SQL (`at time zone`), after-hours in JS (`Intl`) | The local-wall-clock-to-instant direction is the hard one; Postgres owns the tz database. The instant-to-local direction is what `Intl` does exactly. |
| Attributed revenue requires `outcome_marked_at`, not just `status='won'` | The number is the renewal argument. Gating on a person having marked it means no model guess and no bad import can inflate it, whatever else changes later. |
| The lead page `GET` never mutates | Mail gateways prefetch every URL in a message. A "mark won" GET would have every lead won by Monday lunchtime. |
| `LEAD_LINK_SECRET` has no default | A shared default would let anyone who read the source mark another business's leads won and read their customers' phone numbers. |
| A zero-lead week still sends | It is information the client pays for. Your internal digest flags them separately so you hear about it before they do. |
| The inbound webhook only checks, resolves and enqueues | `email.received` carries no body, so reading the estimate means fetching it, parsing a PDF and calling a model. Inline, that times out and Resend retries — which chases one customer twice. |
| The BCC address is public; the `owner_emails` allowlist is the security boundary | Anyone who sees a BCC header learns the address. Only the sender check stops a stranger putting a fake estimate into a real customer's pipeline under the owner's name. |
| Follow-ups reuse `checkReply()` | A nudge has even less business naming a number than a first reply does. A model that re-types $8,450 as $8,540 has altered a contract. |
| Weekend follow-ups move to Tuesday, not Monday | Monday is the fullest inbox of the week and the worst moment to ask for a decision on a big number. |
| `leads.after_hours` is stored, not recomputed | An owner editing their hours in November would otherwise silently rewrite what September's report said. |
| The `[URGENT]` alert fires before the guardrail check | A withheld customer reply must not also swallow the alert. Somebody with no heat tonight is the one thing that cannot wait for a better sentence. |
| Intake tokens live 14 days, report links 30 | The intake link goes to a *customer* and points at their home address. The TTL is keyed to the token purpose so a caller cannot mint a long one by accident. |
| Intake answers save per question, not on submit | Someone who abandons after two questions has still told us two useful things. |
| The photo bucket is private, read via signed URLs | These are photographs of the inside of someone's house. A permanent public link is one that gets forwarded in two years. |
| `quotes.stopped_at` is separate from `quotes.status` | A customer replying ends the chase without the job being won or lost. Collapsing them would force a false outcome. |
| A crawled profile lands in `profile_drafts`, never in `business_profiles` | The model is most confident exactly where it is guessing — opening hours inferred from a "24/7 emergency" banner. Hours decide whether a 5pm lead gets the daytime or after-hours reply. |
| Approving a draft does not touch `owner_emails` or any enable flag | Those are configuration a person set. A re-crawl approved six months later must not switch the AI back on for a client you turned it off for. |
| The onboarding checklist is derived on every read, not stored | Four of its five items are already facts in `domains`, `business_profiles` and `leads`. A checklist that can disagree with them tells you a client is configured while their mail bounces. |
| `tenants.snippet_seen_at` is the one checklist item that *is* stored | Nothing else records "we fetched their homepage and saw the tag". It is what catches a site redesigned by the owner's nephew, which passes every other check and stopped sending leads three weeks ago. |
| Crawl boilerplate is removed statistically, not by stripping `<nav>` | Tag-based stripping works on sites built this decade. The ones worth pitching to are a table layout from 2011 with the phone number in a `<div>`. A line on 60% of pages is navigation whatever tag it is in. |
| `follow_ups_enabled` is checked at send time and skips only that step | The sequence was scheduled a fortnight ago, so trusting the schedule is the phase 06 mistake again. Skipping rather than cancelling means switching it back on resumes the chase. |
| The owner app talks to our API under `withTenant()`, not to Supabase with the anon key (the guide's suggestion) | The repo's tenancy is `SET LOCAL ROLE` + `set_tenant_context()`. A JWT-claim policy on every table would be a second mechanism that has to agree with the first forever. This way the browser holds no database credential at all — which is what that rule was protecting. |
| The session is a signed cookie, not a `sessions` row | Same mechanism as the report links, expiry inside the signature. A row would mean a write on every request to a page opened on bad signal, plus a cleanup job forever. |
| The **role** is read from `owner_users` on every request, never from the token | The token lives 90 days. Access has to be revocable inside that, and it is: disabling the row locks them out on the next tap. |
| `owner_users` is the access list; `owner_emails` stays the notification list | Who gets *told* about a lead is a different question from who may log in and read every customer's phone number. The migration backfills the first from the second because those people already receive full lead contents by email. |
| Login links from the Monday report live 30 days; on-demand ones live 1 day | A link that dies before the email it sits in is a support call. That email already carries thirty-day links that mark jobs won, so the login link is the same order of trust, not a new one. |
| `app.login` / `app.view` go in `events`, not a new table | The churn signal has to be somewhere I actually look. A second audit table is a second place to forget. |
| "Realtime" is a 30-second poll while the tab is visible | Supabase realtime needs the anon key in the browser and the JWT policy above. A websocket kept alive for a screen opened once a week, to render a badge, is a lot of machinery for the same badge. |
| Marking a lead won records the outcome *before* asking what it was worth | If marking won takes a form it does not get marked, and attributed revenue — the renewal argument — quietly rots. The value is an optional second tap. |
| `quotes.stop_reason = 'owner_stopped'` is distinct from `marked_lost` | Plenty of estimates are still live for a customer the owner would simply rather ring themselves. Collapsing them would force a false outcome onto a job that is not lost. |
| `/admin` is gated on a bearer token, not Supabase auth (the guide's suggestion) | The ops dashboard reads across every tenant as the owner role — a bounce-rate table is inherently cross-tenant — so RLS is not in play whatever the login looks like. An IdP would be a login screen in front of the same query. |
| The dashboard's regenerate button clears `first_response_at` *and* nulls the message idempotency key | Those two are exactly what stop an accidental double-email. Releasing them is the whole point of the button, which is why it sits behind a token and a confirm rather than being a retry. |

## Traps already hit (do not re-introduce)

- **Helmet sets `Cross-Origin-Resource-Policy: same-origin`**, which blocks
  `/f.js` on every client domain. The snippet route overrides it to
  `cross-origin`. There is a regression test; it fails only in a browser, never
  on localhost.
- **Resend's `domains.verify` resets status to `pending`** while it re-checks.
  Read first, trigger only if not verified, then wait before reading again.
- **`tick()` claims any pending job**, across tenants. Tests must pass
  `types: [...]` or they will claim and fail real work.
- **Seed data must not use `.example` addresses** for live sends — they
  hard-bounce and count toward the auto-pause threshold. Use `DEV_TEST_EMAIL`.
- **Fastify caps path params at 100 characters** and answers 414 above it. The
  report token lives in the path; `routerOptions.maxParamLength` is raised for
  it. (Plain `maxParamLength` at the top level works but is deprecated in v5.)
- **Report tokens are packed binary, not JSON.** A JSON payload made the URL
  ~230 characters, and mail clients line-wrap long URLs in the plain-text half
  of a message — a wrapped URL is a dead link on the feature the report is for.
- `db:reset` drops a hardcoded table list; **add new tables to it** or the next
  reset half-drops the schema and re-applying fails. `domains` was already
  missing before phase 05.
- **`received_for`, not `to`, identifies us on inbound mail.** On a BCC our
  address never appears in `to` — that is the customer. Matching `to` ingests
  nothing and looks like the webhook is broken.
- **Resend's inbound webhook has no body.** Fetch it with
  `GET /emails/receiving/{id}`; attachments need a second call and their
  `download_url` expires after an hour.
- Stop conditions are rechecked **at send time**. The sequence is scheduled a
  fortnight ahead; trusting the schedule means nudging someone who already
  replied.
- **The agent shell collapses doubled backslashes in heredocs.** A Python patch
  script written to match a TS string containing a newline escape will have that
  escape turned into a real newline before Python sees it, so the match silently
  fails — or worse, the *replacement* is written with a literal line break in
  the middle of a string and the file stops compiling. Hit twice. Use the Edit
  tool for anything containing a backslash, anchor on a line index, or build the
  character with `chr(92)`.
- **`pnpm test` sends a real email.** The bounce-threshold test drives
  `enforceBounceThreshold` -> `sendInternalAlert`, which is a live Resend call
  to `INTERNAL_ALERT_EMAIL`. Not harmful, but the suite has a real side effect
  and burns sends. Worth injecting the alert sender if it becomes annoying.
- **A key present but blank in `.env` (`FOO=`) is an empty string, not absent.**
  `??=` will not replace it, while `blankAsUndefined` reads it as unset — so a
  test fallback written with `??=` silently stops working the moment someone
  adds the empty key. Use a falsy check.
- **`to_jsonb(l.*)` returns timestamps as ISO strings, not Dates.** Anything
  doing date arithmetic on the result — `isAfterHours`, `Intl` — throws
  `RangeError: Invalid time value`. Normalise at the load boundary; both
  `answer_lead` and the lead-link route do.
- **A polled parent resets any child that watches a prop object.** Adding a
  60s poll to the ops dashboard would have wiped a half-reviewed profile draft
  every minute, because the fresh fetch hands `DraftEditor` a new object with
  identical contents and its `watch(() => props.draft, reset)` fired on
  identity. Watch the id. Same class of bug for any textarea bound to fetched
  data — the owner-emails box needed a dirty flag.
- **A Vue child that gets `:key`-bumped to force a reload loses its own state.**
  The owner app remounted the leads list after every tap, which reset the
  filter the owner had chosen and logged a duplicate `app.view` each time —
  inflating the exact churn metric it feeds. Use `defineExpose({ reload })` and
  call it from the parent.
- **Two adjacent `.tag` spans render with no gap**: Vue strips the whitespace
  between elements, so "emergency" and "won" came out as `emergencywon` on real
  data. Margin on the badge, not `&nbsp;` in every template.
- **`PUBLIC_API_URL` defaults to `http://localhost:3000`, and that default
  reaches real customers.** An after-hours reply went to a real Gmail address
  with `http://localhost:3000/i/<token>` as the intake link — a dead link on
  the one thing that reply exists to offer. The default is right for booting a
  clone; it is wrong the moment mail leaves the machine. Both entrypoints now
  warn at boot (`warnIfLinksAreLocal`). **`pnpm dev` now removes the footgun**:
  it starts the tunnel first and injects the URL before the API and worker
  boot, and writes it to `.env.local` (loaded over `.env`) so a script in
  another terminal agrees. The trap is only live if you start things by hand or
  pass `--local`.
- **`tsx watch` runs without typechecking, so a half-finished edit reaches the
  running worker as a `ReferenceError`.** Adding a call in one edit and its
  import in the next is fine for `tsc`, which only ever sees the finished file
  — but the watcher reloads on the first save and throws
  `X is not defined`, burning a real job attempt against real data. Put the
  import and its first use in the same write, or stop the worker before
  editing a handler. The error outlives the cause: the job keeps the stale
  `last_error` long after the file is correct, which reads like a live bug.
- **A send failure is not one thing, and treating it as one loses the lead.**
  Resend answers `validation_error: Invalid to field` for an address it
  will never accept — reserved domains chiefly, which is what gets typed into
  a form somebody is testing. That used to throw out of `answer_lead`, so the
  job retried five times, burned a Haiku call each time, and **the owner was
  never told about the lead** — breaking the one promise every non-reply path
  exists to keep. `sendEmail()` now throws `UnsendableRecipientError` for a
  provider rejection that names a recipient field, and both `answer_lead` and
  `send_follow_up` catch it and fall through to their existing
  notify-owner / skip-this-step paths. Everything else — an outage, a rate
  limit, a bad `from` — still throws and still retries, which is the case that
  actually matters.
- **Do not pre-filter addresses with a regex.** The first version of the above
  checked RFC 2606 reserved domains before calling the model, to save the
  call. It broke half the test suite, whose fixtures are `marcus@example.com`
  and `owner@example.com` precisely because that domain is reserved — and it
  put a copy of Resend's policy in our code, to be kept in agreement forever.
  The provider is the authority on what it will accept. One mechanism.
- **The dashboard login link must be same-site with `APP_URL`, or login loops
  forever.** `/a/<token>` sets the session cookie, the cookie is `SameSite=Lax`,
  and the browser silently drops it on the redirect if the two hosts are on
  different registrable domains. The app then opens to the sign-in box, sends
  another link, and does it again — it reads as a bad token and is really a
  cookie that was never sent. Hit the moment `pnpm dev` pointed
  `PUBLIC_API_URL` at the ngrok tunnel while `APP_URL` stayed on localhost.
  `appLoginOrigin()` now mints that one link on a host same-site with
  `APP_URL` — every *other* link still uses `PUBLIC_API_URL`, because customers
  have to be able to reach those. In production, keep the API and the app on
  one registrable domain and none of this fires.
- **dotenv's `override: true` overrides `process.env`, not just the earlier
  file.** `.env.local` loads over `.env` on purpose, but with plain `override`
  it also beat variables the caller had actually exported — so
  `PUBLIC_API_URL=x pnpm something` was silently ignored, tests included.
  `shared/src/env.ts` snapshots the real environment first and puts it back on
  top. Precedence is: real env > `.env.local` > `.env`.
- **`env` is read once, at boot.** Adding `ADMIN_TOKEN` to `.env` while the API
  is running does nothing until it restarts, and the symptom is
  `Route GET:/admin/tenants not found` — a 404 that reads like a missing
  feature rather than a stale process. `/admin/*` now answers 503 with the
  reason instead of not existing, but the same trap applies to every other key.
- **SEO doorway pages will eat the entire crawl budget.** Chancey & Reynolds
  has ~20 machine-written `/service-area/<slug>-in-<town>-tn` pages. The first
  real run spent 20 of 30 slots on them and never read `/hvac-services` or
  `/plumbing-services` at all. The crawler now applies a soft per-section quota
  (`maxPages / 4`) as an ordering penalty, plus a depth penalty, so a section
  can still fill slots nothing else wants. Check the `sections` field on the
  `crawl complete` log line — a crawl concentrated in one section is the tell.
- **A length cap in the draft schema is a way to throw away a paid crawl.** The
  first real run died on `unknown_fields[1]` being 61 characters against a
  60-character limit, after 30 fetches and a model call. Free text and list
  lengths now truncate rather than reject; only wrong *types* and malformed
  clock times still fail. Anything clipped is appended to `unknown_fields` so
  the reviewer sees it — `truncatedLists()` and `unreadableDays()`.
- **A malformed day in `business_hours` must not just vanish.** `null` already
  means "closed", so a dropped Tuesday silently shuts the office and sends
  every Tuesday afternoon lead down the after-hours path.
- **`robots.txt` is `text/plain`.** A shared fetch helper that keeps the body
  only when the content type is HTML returns an empty string for it, so
  `parseRobots` sees no rules and the crawler politely ignores every
  `Disallow`. It looks like it works; it just does nothing.
- **A `left join lateral` alias used in the select list but never joined** is a
  runtime 500, not a typecheck error. The tenant-list query lost its `d`
  (verified domain) join in an edit and three routes broke at once.
- Long heredocs get truncated by the shell; write big files in chunks.

## Model

- `claude-haiku-4-5` (exact string, no date suffix). Chosen by the guide: cents
  per lead against $250/mo.
- One call per lead returns classification *and* draft together.
- `shared/src/ai.ts` builds the prompt from `business_profiles` — services,
  area, hours, tone notes, FAQ, pricing language, **and emergency criteria**
  (that last one was missed once and mis-classified a real emergency).
- The model and the email sender are both injectable (`createAnswerLead(deps)`)
  so tests never touch the network.

## Live infrastructure (all real, all configured)

| | |
| --- | --- |
| Supabase project | `dtlxxqoszuogiavvrozr` ("leadline", us-east-1) |
| Platform domain | `frontedesk.com`, via Namecheap |
| Resend sending | verified — DKIM + SPF on `send.frontedesk.com` |
| Resend receiving | verified — **MX on the root `@`**, so `anything@frontedesk.com` reaches the inbound webhook |
| Public URL for webhooks | ngrok **static** domain `unmoved-thinner-daintily.ngrok-free.dev`; run `ngrok http 3000 --url https://...` (not port 80) |
| Resend webhooks | two: `/webhooks/resend` (delivery) and `/webhooks/resend/inbound` (`email.received`). Separate signing secrets, both in `.env` |
| Storage | private bucket `intake-photos`, 10MB cap, images only |
| Seed tenant | slug `volunteer-heat-air`, BCC address `volunteer-heat-air@frontedesk.com` |

Because receiving is on the **root** domain, `QUOTES_DOMAIN=frontedesk.com` and
per-client BCC addresses are `<slug>@frontedesk.com`. A real client should
eventually get `<slug>@quotes.theirdomain.com`; that is one env var and a
re-seed, nothing structural. It also means no human mailbox can live at
`@frontedesk.com` while this MX is in place.

`INBOUND_REPLIES_ENABLED` is still **false**, so customer replies go to the
owner's inbox rather than the tracked `reply+<token>@` address. Turn it on only
after a reply has actually round-tripped — the failure mode is a customer's
message bouncing.

## State

**All ten phases done**; 239 tests, typecheck clean. 00–05 is the sellable
product; 06–09 were built ahead of a paying customer asking, which was Jake's
call, made explicitly.

**Proven against real infrastructure**

- Capture, the 60-second reply, mail from a verified domain.
- The Monday report — a real one went through the live scheduler and worker to
  `DEV_TEST_EMAIL+owner@`; a second run correctly refused to resend.
- The passwordless lead page — a lead was marked won live and the attributed
  total grew by the amount entered.
- Phase 06 end to end: a real Gmail BCC arrived through Resend inbound, Haiku
  read **$8,450** (the total, not a line item) at 0.65 confidence, and three
  weekday follow-ups were scheduled. Marking the quote won cancelled all three.
- Photo upload: a real PNG stored and read back through a signed URL, with an
  unsigned fetch correctly refused (400).

**Built and tested, but never run for real**

- The crawler and the draft have now been run for real, twice, against
  **chanceyreynolds.com** (`--dry-run`, nothing written): 30 pages, ~18.7k
  tokens in, a profile with 30+ services, 38 towns, 11 real FAQ entries and 8
  emergency criteria. No draft has been *stored or approved* against a real
  site yet, and no reply has ever been generated from a crawled profile.
- **The ops dashboard has only been driven by its tests.** The API is covered
  end to end; `pnpm dev:dash` has never been opened in a browser against live
  data, so the review screen's layout is untried on a real 30-page crawl.
- **The owner dashboard has been driven in a browser at 375px against the seed
  tenant** — magic link, session, one-tap contacted, the lead sheet with the
  real AI reply in it, the number reading $13,836 across 5 jobs. What has *not*
  happened: no real owner has used it, and it has never run over HTTPS on
  `app.frontedesk.com`, which is the configuration `APP_COOKIE_SECURE` and the
  SameSite=Lax note are about. The "email me a link" path *has* now delivered
  for real — a `Your ... dashboard link` message reached a live inbox on
  2026-08-23.
- **Phase 07 has never seen a genuine out-of-hours lead.** Everything is
  covered by tests and the intake page works live, but no actual 9pm submission
  has been through it. Quickest real test: submit the demo form, backdate that
  lead's `received_at` to a Saturday evening, requeue its `answer_lead` job.
- The internal digest has never delivered. `INTERNAL_ALERT_EMAIL` is now set
  (`vedjx865@gmail.com`), so the first one should arrive on a Monday.
- The bounce webhook has only ever seen synthetic payloads.
- Phase 02's done-when asks to read SPF/DKIM/DMARC in a *received* message's
  headers. Mail sends and records fine; that header check was never eyeballed.

**Known rough edges**

- Extraction confidence drops to ~0.65 when an estimate has no greeting, because
  `customer_name` comes back null. The customer's display name is sitting right
  there in the `To:` header — reading it would lift this.
- `pnpm onboard` creates the tenant, but `owner_emails` is still a hand-written
  SQL update or a dashboard PATCH — the site never states which inbox the owner
  wants leads in, and guessing at `info@` would send a client's leads to a
  mailbox nobody reads.
- The crawler cannot read a JavaScript-rendered site. It fails honestly
  ("Nothing readable at ..."), but a Wix or Squarespace target needs the
  profile written by hand.
- Jake's `pnpm dev:worker` polls the same database the test suite uses and will
  claim its jobs. `worker.test.ts` was rewritten to assert the property rather
  than a job count, but anything new must not assume it owns the queue.

## The advice the guide gives, which has not been taken

Phases 0–5 are a complete product and the guide says to **stop there and go
sell**: build five spec sites for local HVAC and plumbing companies with bad
websites and good reviews, wire this in, send the links. 06 and 07 were built
before a paying customer asked for either. That was Jake's call, made
explicitly — but the selling still has not happened, and it is the thing
standing between this and revenue.

Phase 08 was built for the same reason and has the same caveat, with one
difference worth noticing: it is the phase that makes the selling cheaper.
`pnpm onboard <domain> --dry-run` against a target's site is now a two-minute
question rather than an afternoon, which is the closest this repo gets to
helping with step one of the plan it keeps not doing.

With phase 09 done there is no next phase. Everything the guide describes
exists, and the only thing between this and revenue is five spec sites and five
emails. The build is no longer the bottleneck and has not been for a while —
the honest read is that phases 06 through 09 were the more comfortable of the
two jobs on the list.
