# RR-20 synthetic end-to-end demo

This separate Next application is a demo, not a release. It walks the full
synthetic workflow on the RR-8 review store: recruiter registration with a
moderator-approved ownership claim, reviewer registration, structured review
submission, thresholded public reviews and aggregates, the RR-18 moderator CSV
bulk import, and RR-19 moderation with removals, quarantine and un-quarantine.
All data is fictional; the portal is network-accessible, so never connect real
data or credentials.

## Guardrails

- Sign-in has two modes and they coexist (RR-10), enforced at startup
  (`website/instrumentation.ts`): a deployment configures at least one,
  and both at once is a supported, tested configuration. **Demo mode** is the fake path for
  the walkthrough below: `RR20_DEMO_AUTH=enabled` plus
  `RR20_DEMO_AUTH_SECRET` and `RR20_DEMO_MODERATOR_TOKEN`. It is not real
  authentication. Demo-enabled startup also verifies that the connected store
  carries the approved synthetic conversion marker (`rr8_conversion`,
  RR-33) and refuses to start against any other database. Public sign-in offers reviewer and recruiter only.
  Moderation is owner-only: the server protects a single seeded moderator
  identity, and the owner reaches it with the token on `/signin`, resolved
  server-side — public sign-up, the account picker, or a submitted user id
  can never create, select or impersonate a moderator. **Clerk mode** (RR-7)
  is real sign-in: `CLERK_PUBLISHABLE_KEY` (or
  `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`) and `CLERK_SECRET_KEY` configure it,
  sessions are validated server-side by Clerk's `auth()` behind the
  `proxy.ts` middleware, each session maps to one stable `users` row keyed
  by the unique `clerk_user_id`, and registration additionally verifies a
  LinkedIn connection server-side against the Clerk Backend API for both
  reviewer and recruiter (`linkedin` / `linkedin_oidc` providers); a
  provider failure refuses registration. The fake sign-in form is inert in
  clerk mode. The owner is the single server-configured
  `CLERK_OWNER_USER_ID` — never role metadata, a client value or a demo
  token — mapped lazily to the protected moderator identity on first
  sign-in; the public registration path refuses that account outright, and
  the owner gate also requires the mapped row to hold the moderator role.
  If that account already has a users row under another role — say it
  registered as a reviewer before `CLERK_OWNER_USER_ID` named it — the lazy
  mapping refuses loudly (it never silently promotes a row, and never
  silently locks the owner out): correct that row's role to `moderator` by
  hand, or reconfigure `CLERK_OWNER_USER_ID`, to restore owner access.
  Any Clerk error — stale token, forged cookie, provider outage — resolves
  to signed-out, and a signed-in but unregistered Clerk session is
  signed-out as far as the app is concerned (fail closed). Production
  refuses the demo setting unless the hosted-preview switch opts in —
  `RR20_PREVIEW_DEMO_AUTH=enabled` **and** `RR20_PREVIEW_ORIGIN` together,
  the exact configuration a hosted synthetic preview (RR-23) runs with —
  and otherwise refuses to start without the Clerk keys, so a
  production-build preview is possible with real keys. Clerk and demo
  sign-in coexist: enabling both at once is a supported configuration
  (RR-10), not a startup error. Key configuration is runtime-only:
  `proxy.ts` passes the publishable key to `clerkMiddleware` explicitly,
  because Clerk's own middleware reads `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`,
  which Next.js inlines at build time — a build made without that env
  would otherwise bake in an empty key and 500 every request even with the
  key present at runtime (in dev, Clerk instead silently degrades to its
  keyless signed-out bootstrap, which hides the gap). The secret key stays
  with Clerk's own runtime env read: passing it as a middleware option
  would switch Clerk to its dynamic-keys path, which additionally requires
  `CLERK_ENCRYPTION_KEY`. `clerkConfigured()` and the middleware options in
  `proxy.ts` are evaluated once at module load, so changing or adding Clerk
  keys only takes effect after a process restart. Either way, the owner
  gate lives in
  the demo action and page layer; the rr8 store keeps only role-level
  checks as inner defense, so any future moderation surface must reuse the
  owner gate, never the store check alone.
- Sign-in alone is not ownership proof (RR-7): a recruiter-role account still
  needs a moderator to approve its profile claim before the listing is marked
  verified.
- Every public surface applies the five-distinct-approved-contributor
  threshold: directory, profile, firm page, per-dimension cells, JSON routes
  and the sitemap all read the same store aggregates; below the threshold no
  count or average is published anywhere. Submissions, moderation and
  aggregates use one store. There is no public free text.
- The bulk import is the RR-18 contract: moderator-only CSV upload, every row
  validated, accepted rows land pending through the same write path as live
  submissions, rejected rows are reported with file line numbers and reasons,
  and re-uploading the identical file is a no-op. Approving a batch goes
  through the same audited moderation path row by row; rows that cannot be
  approved (for example a slot superseded by a newer submission) are skipped
  with the store's reason, reported on the batch page, and audited — never
  silently dropped.
- Quarantine is the RR-19 contract: it blocks the contributor's new
  submissions and removes their reviews from every public aggregate until a
  moderator decides, is reversible, and every action is audit-logged.
- Use a disposable PostgreSQL database only. Never point `DATABASE_URL` at a
  shared, staging or production server; never inherit a production
  `DATABASE_URL`. The provisioner defaults to its own isolated cluster on
  port 5433, not 5432.

## Clean disposable setup

Start from `NickJLange/recruiter-rankings.com` branch
`preview/rr10-browser-candidate` (commit
`4d5dfd5b0f9d4e62fc36342d6e0760fd8d2fce3d`), apply this branch, and run
`npm ci` in `modern_app`. Provision a disposable PostgreSQL 17 and place the
approved dump at `.amp/in/orb-backup/rr-rich-synthetic-20261129.dump`.

From `modern_app/`, provision the demo database (recreates it from the dump
every run and records the conversion marker; see `CONVERSION-MANIFEST.md`):

```sh
website/provision-demo.sh
```

Build and check:

```sh
NEXT_TELEMETRY_DISABLED=1 ./node_modules/.bin/next build website
npx vitest run          # full modern_app suite, needs rr_test database
npm run lint
npm run typecheck
```

In an Amp orb, start a supervised demo from the repository root, using the
absolute checkout path for `--cwd`. Generate a random sign-in secret and a random owner moderation token, and reuse them
for restarts; set `RR20_PREVIEW_ORIGIN` to the exact portal origin, without a
trailing slash:

```sh
amp orb service start website --command 'DATABASE_URL=postgres://postgres:postgres@localhost:5433/rr20_demo RR20_DEMO_AUTH=enabled RR20_DEMO_AUTH_SECRET=CHANGE_ME RR20_DEMO_MODERATOR_TOKEN=CHANGE_ME_TOO RR20_PREVIEW_ORIGIN=https://YOUR-PORTAL-ORIGIN NEXT_TELEMETRY_DISABLED=1 ./node_modules/.bin/next dev website --hostname 0.0.0.0 --port "$PORT"' --cwd "$PWD/modern_app" --port 31582 --portal
```

The `DATABASE_URL` above uses the provisioner's isolated cluster on port 5433;
adjust it if you provisioned the demo database elsewhere.

For a real-sign-in preview instead, start the service in **clerk mode**: demo
setting absent, Clerk keys present (same disposable database rule). With
synthetic placeholder keys (clearly fake, not real credentials) the app boots
and mounts ClerkProvider, and `/signin` shows Clerk's own degraded
provider-failure state — a live proof of the fail-closed path. An actual
sign-in additionally needs real keys and `CLERK_OWNER_USER_ID`:

```sh
amp orb service start website-clerk --command 'DATABASE_URL=postgres://postgres:postgres@localhost:5434/rr7_demo CLERK_PUBLISHABLE_KEY=pk_live_PLACEHOLDER CLERK_SECRET_KEY=sk_live_CHANGE_ME CLERK_OWNER_USER_ID=user_placeholder RR20_PREVIEW_ORIGIN=https://YOUR-PORTAL-ORIGIN NEXT_TELEMETRY_DISABLED=1 ./node_modules/.bin/next dev website --hostname 0.0.0.0 --port "$PORT"' --cwd "$PWD/modern_app" --port 31584 --portal
```

Two placeholder rules matter. First, the keys must be **shape-valid** or
Clerk's middleware rejects every request: a publishable key is
`pk_test_` or `pk_live_` plus base64 of a frontend API domain ending in `$`
(`buildPublishableKey`/`isPublishableKey` from `@clerk/shared/keys` builds one
from any fake domain), and the secret key mode must match the publishable key
mode (`pk_live_` with `sk_live_`, `pk_test_` with `sk_test_`). Second, use a
**live-mode pair** (`pk_live_`/`sk_live_`) for placeholder demos: a test-mode
key makes Clerk treat the app as a development instance and serve a
dev-browser handshake redirect to every fresh browser, and with a placeholder
frontend API domain the browser strands on the failed handshake instead of
the page. A live-mode placeholder skips that handshake, so pages render and
the provider degrades on-page.

Never print or commit real key values; pass them through a secure channel
such as Amp secrets. The publishable key is not a secret (it ships to
browsers), but the secret key and owner id never appear in logs or output.

## Render hosted preview (RR-23)

A hosted preview runs the same production build in demo mode. The fake
sign-in is opt-in per deployment, never a default: production refuses to
start with `RR20_DEMO_AUTH=enabled` unless **both**
`RR20_PREVIEW_DEMO_AUTH=enabled` and `RR20_PREVIEW_ORIGIN` (the public
preview origin) are set — the switch defaults to absent, and any value other
than `enabled` is a startup error. Outside production the switch is inert;
the dev demo path needs only its own setting.

Environment for the hosted preview (names only; values live in Render env
vars, never in git):

- `DATABASE_URL` — a dedicated, seeded Postgres (e.g. a free Render Postgres
  for this preview). Never a shared or production database.
- `RR20_DEMO_AUTH=enabled`, `RR20_DEMO_AUTH_SECRET`, and
  `RR20_DEMO_MODERATOR_TOKEN` — the demo session secret and the owner
  moderation token, both random per deployment.
- `RR20_PREVIEW_DEMO_AUTH=enabled` and `RR20_PREVIEW_ORIGIN=https://<service>.onrender.com`
  — the hosted-preview switch and the declared origin (also used for
  canonical URLs and sitemap).
- `RR20_SENDER_KEY_SECRET` — required in production for stable anonymous
  rate buckets; a random value per deployment.
- `RR20_PEER_TRUST=proxy` — behind Render (and Cloudflare in front of it)
  client IPs arrive in `cf-connecting-ip`; this is the production-run-time
  peer-trust mode the rate limits read.
- `RR20_INTAKE_LIMIT_MODE` — optional; unset (the preview's state) keeps the
  pre-launch anonymous caps (per-sender 10/24h plus the global 200/24h
  ceiling), and the owner flips it to `launch` at go-live. Any other value
  refuses to start.

The preview database seeds itself at service start: the start command runs
`website/seed/preview-seed.mjs` before `next start`, which applies the
committed synthetic snapshot (`website/seed/preview-seed.sql.gz`, provenance
in `seed/README.md`) into an empty Postgres, idempotently — an already-seeded
database skips in one query, and a foreign schema fails the boot instead of
being touched. `DATABASE_URL` points the service at a dedicated free Render
Postgres (internal connection), so no external database access is needed.
Every page is `force-dynamic` and `next build` never touches the database, so
the same branch builds with or without a live database attached.

The start command deliberately runs no migrations: the service image carries
no `psql`, and the seed snapshot is committed, versioned state. Schema
extensions beyond the snapshot reach a preview database as operator steps
against the preview database, exactly like the seed supplements (which also
need `psql`): the committed snapshot predates migrations `0002`–`0007` (it
carries `0001`'s effect only), so a freshly seeded or reseeded preview needs the
runbook's baseline-then-plain-migrate (docs/BACKUP-RESTORE.md §1) before the
right-of-reply tables, `profile_claims.identity_provider` and
`rr9_cleanup_state` exist — until then the in-app cleanup logs each hourly
check as failed and the reply features are absent. The deployed preview's
ledger is already at head (`0007`), so the migration step is a no-op there.

## Demo walkthrough

1. **Recruiter registration** — sign in with the recruiter role, register a
   listing at `/register/recruiter` (name, firm, region, LinkedIn URL). The
   listing appears unverified; a pending claim waits in moderation.
2. **Reviewer registration** — sign out, create a reviewer account.
3. **Add a review** — from a profile page, submit the structured form: overall
   rating, at least one of the categories on the list (reviews/categories.json),
   interaction date, outcome, would-recommend. It lands pending; a moderator
   approves it, and once five distinct approved contributors are reached the
   aggregates publish.
4. **Reviews and aggregates** — the directory, profile and firm pages show the
   thresholded averages; below-threshold listings show no numbers anywhere.
5. **Bulk reviews** — the owner uploads `website/public/sample-bulk.csv`
   (also linked from `/moderate/bulk`) at `/moderate/bulk`: three rows are
   accepted pending, two rows are rejected with line numbers and reasons, and
   the report survives the redirect. Approving the batch publishes the target;
   a row that can no longer be approved is skipped with the store's reason and
   listed on the batch page.
6. **Moderation and quarantine** — sign in with the owner moderation token,
   then at `/moderate`: approve or remove pending reviews, decide claims,
   quarantine a contributor (blocks their new submissions and drops their
   reviews from public aggregates), and lift the quarantine to restore them.
   Every action lands in the audit feed.

## RR-9 private intake and owner queue

`/feedback` accepts private site feedback, listing corrections and takedown
requests from anyone — no account needed, anonymous by default, signed-in
attribution when a session exists. The form collects only the kind, an
optional listing reference, a message (2000 characters at most) and an
optional contact (254 characters at most); nothing else is collected, and
`/feedback/thanks` shows the same generic acknowledgement to everyone — no
receipt number, no reference, no echo.

The exact private text is readable only by the owner at
`/moderate/feedback`, gated exactly like every other moderation surface.
Resolve and Reject record the decision; Delete removes the private text for
good while keeping the non-content facts (kind, target, who submitted, when)
as a tombstone — the database CHECK refuses a purge that would leave text
behind. Deciding on a takedown does not by itself remove a listing; the owner
still uses the review moderation tools for that. Every request and decision
lands in an event trail of actions and actors only; no table or log line in
this flow ever holds private text except the request row itself.

Abuse controls: a rolling 10-per-24h limit per signed-in user and, for anonymous
senders, per-sender buckets keyed by a hash of the peer address (never the
address itself), together with a service-wide 200-per-24h anonymous ceiling so
a rotating or distributed attacker still cannot make intake unbounded
(RR-23, `website/peer.ts`). Which caps apply is the owner's setting, not a
code change: `RR20_INTAKE_LIMIT_MODE=pre-launch` (the default) keeps the
ceiling, and the owner flips it to `launch` at go-live to leave per-sender
buckets as the only anonymous cap (`website/intake.ts`; an unknown value
refuses to start). Submitted values are never identity, server-side
size and shape validation refuses rather than truncates, files in text fields
are refused outright, and stored content is rendered inert. The 30-day
retention cutoff (`RETENTION_DAYS` in `website/intake.ts`) is a provisional
synthetic-demo policy, not an approved production or legal policy; it runs on
every submission and whenever the owner opens the queue, and — since RR-23 —
also on a throttled in-app schedule and as a standalone command
(`npm run cleanup`, below), deleting stale
private text and recording the purge as a system action. No public page, API
route, sitemap or aggregate reads the intake tables —
`website/intake.test.ts`
probes every public surface with unique sentinels and asserts their absence.

## RR-23 anonymous abuse control and no-traffic cleanup

Two RR-9 gaps this closes:

1. **One abusive anonymous sender no longer blocks everyone.** RR-9 kept one
   shared anonymous bucket, so ten requests from anyone exhausted anonymous
   intake for every visitor. Anonymous buckets are now per sender, keyed by
   HMAC-SHA256 of the peer address truncated to 128 bits with a server secret
   (`RR20_SENDER_KEY_SECRET`; a random per-process value when unset, so hashes
   from different processes cannot be linked). Raw addresses are never stored,
   logged or compared anywhere; the hash lives only in the limiter table and is
   deleted with its 24-hour window, and rotating the secret invalidates every
   stored hash. A global anonymous ceiling (200 per 24h, `INTAKE_GLOBAL_LIMIT`)
   keeps total anonymous intake bounded — but stated plainly, the ceiling is
   itself a shared resource: in direct mode the peer comes from
   `x-forwarded-for`, a client that supplies that header controls its own
   entry, so a sender forging a fresh address per request gets a fresh bucket
   each time and can fill the ceiling (200 requests), after which **every
   anonymous sender is refused for the window**. That direct-mode limit is
   pinned by a test that replays the rotation through the action layer
   (`actions.test.ts`), is accepted as demo-only by the owner decision in the
   PR description, and does not exist in production, which runs proxy mode
   behind Render's edge (`cf-connecting-ip`). Clerk-verified
   users keep their own personal buckets and are not counted against it. A
   demo-session account (no Clerk identity) costs nothing to mint, so since
   RR-33 it gets a per-account `demo:` bucket that the global ceiling counts
   together with anonymous senders, and demo sign-up itself is limited to 5
   accounts per sender per 24h (`SIGNUP_LIMIT` in `website/session.ts`,
   `signup:` buckets in the same limiter table and window).
   The ceiling itself is the owner's explicit setting, not a hard-coded fact:
   `RR20_INTAKE_LIMIT_MODE` (`website/intake.ts`) selects `pre-launch` —
   the default, also when the variable is unset or empty: the 200/24h
   anonymous ceiling plus the per-sender 10/24h cap — or `launch`: the
   go-live setting that drops only the global ceiling, leaving per-sender
   buckets as the sole anonymous cap. An unknown value refuses to start
   (`instrumentation.ts`), and the store refuses again as inner defense,
   mapped to the same generic visitor banner as every other deployment
   misconfiguration. `intake.test.ts` pins all four behaviors: launch keeps
   the per-sender cap while a fresh sender is served over a full ceiling,
   the unset and empty defaults keep the ceiling, and an unknown value
   refuses without storing anything.
   Anonymous submissions take the global limiter lock before their sender lock
   in one fixed order, so concurrency cannot deadlock or double-spend a cap
   (in launch mode the global lock is simply not taken, which cannot
   deadlock: a transaction that never waits on it cannot join a wait cycle).
   Tests: an independent sender is never blocked while an attacker races 30
   concurrent submissions at their own cap (`intake.test.ts`), a negative
   control pins that this exact volume exhausts one shared bucket (the
   pre-RR-23 behavior, replayed live against the old revision in the PR
   description), and the global bound is proven by filling it with many
   senders and refusing a fresh one.

2. **Retention cleanup runs with no traffic.** The cutoff used to run only on
   a submission or an owner queue read, so a quiet site kept stale private
   text past the promised window. Two paths now close that gap, both applying
   the same store function — the single purge implementation — and both
   recording the run in `rr9_cleanup_state` (timestamps and counts only):

   - `npm run cleanup`
     (`modern_app/scripts/cleanup-retention.ts`) applies the cutoff with
     zero HTTP traffic, prints counts and booleans only (never private text),
     refuses to run without `DATABASE_URL`, and is idempotent, so it can run
     on any schedule. A manual run counts as the latest cleanup: the in-app
     scheduler sees it and does not double-run within its window.
     `website/cleanup.test.ts` executes the real command against the
     disposable test database with the app serving no requests.
   - The web service itself runs the cleanup on a throttle
     (`website/cleanup-scheduler.ts`, started by `instrumentation.ts` once
     every configuration check has passed), because external schedulers are
     out of scope and Render cron jobs are a paid service type the owner
     ruled out. One attempt at boot, then hourly checks that run the cutoff
     at most once per 6-hour window: the window is stored and compared in
     database time, so app-server clock skew cannot widen or narrow it, and
     a completely quiet site purges a request at most
     `RETENTION_DAYS + 6h + one check` after submission — while any real
     traffic still purges immediately through the lazy paths. A non-blocking
     advisory try-lock makes it concurrency-safe across instances: a second
     caller that arrives while one is running skips, and a failed attempt is
     logged (SQL and constraint names, never row values) and retried on the
     next check, never taking the server down.
     `website/cleanup-scheduler.test.ts` covers the permitted path (a due
     run purges and records), the denied paths (a recent run throttles with
     the text surviving, a concurrent runner is skipped, the CLI's manual
     run throttles the scheduler), the one-second window boundary, and that
     no path ever logs private text. The state table arrives on older
     databases through migration `0006-rr23-cleanup-state.sql`.

**Peer trust modes** (`RR20_PEER_TRUST`, default `direct`): which forwarded
header names a sender is a property of the runtime. In `direct` mode the app
serves direct connections; Next.js fills `x-forwarded-for` from the socket
address itself when the client sends none, and the first entry is used. The
limit is stated plainly: a client that sends its own header controls its own
bucket, so one sender forging a fresh address per request can fill the global
anonymous ceiling (200 per 24h) and thereby refuse **every** anonymous sender
for the window — direct mode is for the disposable demo only, and
`actions.test.ts` pins exactly that behavior. In `proxy` mode the app sits
behind an edge the client cannot bypass; on Render that edge is Cloudflare
plus Render's load balancer, which APPENDS to client-supplied
`x-forwarded-for` instead of replacing it — so the leftmost entry is
client-controlled and even the rightmost is a proxy hop. The unforgeable
value there is `cf-connecting-ip`, which Cloudflare sets on every origin
request (Render forwards it), so `proxy` mode prefers it and falls back to
the rightmost `x-forwarded-for` entry only for other single-trusted-proxy
runtimes — proxy mode is exactly as trustworthy as that edge, and must not
be enabled on an edge that forwards client-supplied `cf-connecting-ip`
(verified live: the demo portal's edge does exactly that). `true-client-ip`
is never trusted: Cloudflare sets it only on Enterprise plans and otherwise
passes a client-supplied value through to the origin, so reading it would
hand the client a bucket knob. **The demo portal has no per-visitor peer at
all**, verified live against its real edge: it strips client-supplied
`x-forwarded-for` and sets no address header of its own, so every anonymous
portal visitor resolves to the same socket hop and shares one bucket —
rotation is impossible there, and anonymous portal visitors collectively get
10 submissions per 24h, which matches what the demo needs. Production
deployment on Render must set `RR20_PEER_TRUST=proxy` together with a stable
`RR20_SENDER_KEY_SECRET`, which production now requires: without it the
per-process HMAC key would differ per instance and silently multiply every
per-sender limit by the instance count, so `serverSenderSecret()` refuses
anonymous intake in production instead of weakening the limit — the visitor
sees only the same generic banner as any other failed submission, while
the specific cause goes to the server log; signed-in intake is unaffected.

**Production scheduling is deliberately not wired**: no cron, external
scheduler or Render job is configured anywhere in this repo — the in-app
cleanup throttle above is the only wiring, and any *external* scheduling
(the demo policy numbers: per-sender 10 per 24h, global anonymous 200 per
24h, hash retention of one day, private-text retention of 30 days, the
direct-mode ceiling-exhaustion limit accepted as demo-only) remains an owner
decision. On Render the cleanup CLI would run as a cron job
service executing `npm run cleanup` with only `DATABASE_URL` (and the same
disposable-DB discipline as everything else in this repo) — pending that
approval.

## Boundaries

The demo walkthrough above runs in demo mode; under real sign-in the same
flows start from Clerk's sign-in page and the role registration on `/signin`
instead of the fake form, and every store path is unchanged.

Live Clerk verification is **blocked** in this environment: no real Clerk keys
exist here (configuration is checked by env name and presence only; values are
never logged). To verify a real sign-in end to end, deliver real
`CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` and `CLERK_OWNER_USER_ID` — a
Clerk application with LinkedIn enabled and the owner account in it — through a
secure channel such as Amp secrets, then run a production-build preview. The
mocked-SDK test suite proves the fail-closed contracts (mode selection,
session mapping, owner gate, LinkedIn enforcement); it does not prove a real
sign-in and must not be reported as one.

The Clerk integration reuses the retired Rails app's policy shape —
server-side session validation and a LinkedIn requirement for contributor
roles — but none of its code: the Ruby SDK and Rack middleware are replaced
by `@clerk/nextjs` v7 (`auth()` and `clerkClient()` behind `proxy.ts`), and
identity mapping is this app's own `users.clerk_user_id` column. The Rails
development sign-in bypass is not imported.

The fake sign-in provides no real identity, CSRF, rate limiting beyond the
store's rolling 10-per-24h submission limit, or production readiness. The
claim LinkedIn URL is validated for shape only and never contacted. Legacy
free text and job roles are not converted (see `CONVERSION-MANIFEST.md`).
The old Rails app is retired, removed from `main` by RR-35, and not used by this demo.
