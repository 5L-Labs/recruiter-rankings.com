# Whole-site consolidation (RR-33)

The owner approved making the RR-20/RR-32 site the single active Next target and
retiring the older experiment, RR-10 previews and Next foundation (decision tracked on
Jira RR-33). This document records what was retired, what moved, the old URL mapping,
what has no replacement yet, and the hosting changes a production cutover needs.
Nothing here changes production by itself: the Render preview and the Rails/Jekyll
stack keep running untouched until a coordinated cutover.

**Pre-consolidation head:** `10836c866d90c3a70b8a9d2d8149d316b6616571` on branch
`rr33/whole-site`. Every consolidation commit descends from it, each retirement and
replant is its own reviewable commit on that branch, and `git log --follow` reaches
the full pre-consolidation history of every moved file. Retired code stays readable
in Git history at the commit that removed it.

## Directory moves

| Before | After | What it is |
| --- | --- | --- |
| `modern_app/rr20-demo/` | `modern_app/website/` | The sole active Next target (RR-20 → RR-32 site) |
| `modern_app/rr8/` | `modern_app/reviews/` | The review store: schema, reviews, bulk import, quarantine, replies, categories |
| `modern_app/rr12/` | `modern_app/benchmarks/` | The sampling benchmark (RR-12) |
| `modern_app/scripts/rr20-cleanup-retention.ts` | `modern_app/scripts/cleanup-retention.ts` | Retention cleanup command (`npm run cleanup`) |
| `modern_app/scripts/rr12-benchmark-sample.ts` | `modern_app/scripts/benchmark-sample.ts` | Benchmark sample generator (`npm run benchmark-sample`) |

Unchanged in place: `src/lib/db.ts` and `src/test/db.ts` (shared helpers), `db/`
(schema and seed), `migrations/` (files `0001`–`0007` and the `rr_schema_migrations`
ledger), `seed/` fixtures inside the website directory (snapshot, supplements,
generator), `scripts/` (backup, restore, migrate, db-setup, verify-store, moderation
replay/capture, cleanup), `docs/BACKUP-RESTORE.md`, and `.agents/setup`.

## What was retired

| Target | What it was | Tests removed |
| --- | --- | --- |
| `experiment/` | RR-14 reference slice, superseded by the RR-8 store (added in c82870c) | 1 file, 5 tests |
| `rr10-preview/` | RR-10 DB-backed preview app | — |
| `rr10-browser-preview/` | RR-10 browser-only simulation app | 1 file, 2 tests |
| `.github/workflows/rr10-browser-preview.yml` | CI for the browser preview (PRs to `preview/rr10-render-base` only) | — |
| `src/app/`, foundation-only `src/lib/{privacy,profiles,recruiters,takedowns}.ts` | The Next foundation (RR-3/RR-5 era): `/`, `/search`, `/person/[slug]`, `/reviews/new`, `/takedown`, `/claim-identity`, `/sitemap.xml` | 4 files, 23 tests |
| root `next.config.ts`, `postcss.config.mjs`, `public/`, `next-env.d.ts` | Root-app config, Tailwind pipeline (foundation-only) and default assets | — |

Test reconciliation: 36 files / 378 tests before, minus 6 files / 30 tests retired,
leaves 30 files / 348 tests at the replant commit (`91445d9`). The retained-site
fixes below add their own regression tests on top, so the suite at the branch head
is larger than that. The retained suite is unchanged behavior-wise; every retired
test belonged to retired code.

## Old URL mapping

The retired foundation had its own URL space. Where the same intent lives in the
retained site:

| Retired foundation URL | Retained-site URL |
| --- | --- |
| `/` | `/` (the directory is the home page) |
| `/search` | `/` (same filters: name, kind, region, company, size) |
| `/person/[slug]` | `/recruiter/[slug]` |
| `/reviews/new` | `/submit` (signed-in reviewers only, structured form) |
| `/takedown` (+ `/takedown/success`) | `/feedback` (anonymous private intake, `/feedback/thanks`) |
| `/claim-identity` | `/register/recruiter` + moderator decision in `/moderate` (the `profile_claims` flow; sign-in alone is never proof of ownership) |
| `/sitemap.xml` | `/sitemap.xml` |

The foundation's own legacy redirects (`/recruiters/:slug` → `/person/:slug`,
`/recruiters` → `/search`, `/person` → `/search`) retire with it. The retained site
serves `/recruiter/[slug]` natively. Production Rails today 301s `/recruiters/:slug`
to `/person/:slug`, so at cutover the legacy public URLs (`/person/:slug` and the
`/recruiters/:slug` that redirects there) need a redirect to the retained site's
`/recruiter/:slug` — that mapping is a cutover decision, applied with the Rails
retirement, not by this repository change.

## Legacy Rails routes with no retained equivalent

The production Rails database's backup stack (root `scripts/`, `docs/BACKUP.md`, `docs/RUNBOOK_RESTORE.md`, `docs/DATA_RETENTION.md`, `.github/workflows/backup.yml`) stays on `main` until the RR-35 cutover, then is deleted.

From the retired Rails routes (`web/config/routes.rb`, removed from `main` by RR-35 and kept in Git history), still served by production until cutover and **not**
present in the retained site: `/about`, `/policies`, `/settings`, `/subscription`
(new/create), the `/admin` namespace (the retained site has owner-only `/moderate`
instead), the `/claim_identity/verify` step (the retained site verifies ownership
through moderator claim decisions, not a self-service verify step), a per-account
global review create at `/reviews` (the retained site only accepts reviews through
`/submit`), the Rails health endpoint `/up`, locale/i18n handling, and Rails-level
per-request rate limiting. `/companies` (index/show) is covered by the directory's
firm entries plus `/firm/[id]` profiles rather than a dedicated index page. Any
cutover plan must decide each of these before the Rails app is switched off.

## Hosting cutover (documented, not applied)

The Render preview service `rr20-demo-preview`
(`srv-dcfoqio473hc73dbhut0`, branch `preview/rr23-demo-stack`, autoDeploy on commit)
runs, today:

- Build: `cd modern_app && npm ci --no-audit --no-fund && NEXT_TELEMETRY_DISABLED=1 ./node_modules/.bin/next build rr20-demo`
- Start: `cd modern_app && node rr20-demo/seed/preview-seed.mjs && NEXT_TELEMETRY_DISABLED=1 ./node_modules/.bin/next start rr20-demo --hostname 0.0.0.0 --port "$PORT"`

After this consolidation the directory is `website`, so the cutover must change both
service commands to:

- Build: `cd modern_app && npm ci --no-audit --no-fund && NEXT_TELEMETRY_DISABLED=1 ./node_modules/.bin/next build website`
- Start: `cd modern_app && node website/seed/preview-seed.mjs && NEXT_TELEMETRY_DISABLED=1 ./node_modules/.bin/next start website --hostname 0.0.0.0 --port "$PORT"`

in the same window the consolidated tree lands on the preview branch. Until then the
branch must not be fast-forwarded to the consolidated tree: with the old commands it
would fail to build (a failed build, not a broken deployment — the running service
keeps its last good build).

## Compatibility kept

- **Env keys unchanged:** `DATABASE_URL`, `TEST_DATABASE_URL`, `RR20_DEMO_AUTH`,
  `RR20_DEMO_AUTH_SECRET`, `RR20_DEMO_MODERATOR_TOKEN`, `RR20_PREVIEW_DEMO_AUTH`,
  `RR20_PREVIEW_ORIGIN`, `RR20_INTAKE_LIMIT_MODE`, `RR20_SENDER_KEY_SECRET`,
  `RR20_PEER_TRUST`, `CLERK_OWNER_USER_ID`, `CLERK_PUBLISHABLE_KEY`,
  `CLERK_SECRET_KEY`, `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `ALLOWED_DEV_ORIGINS`,
  and the backup-script keys (`GPG_RECIPIENT`, `GPG_PASSPHRASE`, `GNUPGHOME`).
- **Stored identifiers unchanged:** tables `rr8_reviews`, `rr8_submissions`,
  `rr8_slots`, `rr8_metrics`, `rr8_moderation_decisions`, `rr8_audit_actions`,
  `rr8_import_batches`, `rr8_replies`, `rr8_reply_tokens`, `rr8_reply_decisions`,
  `rr8_quarantines`, `rr8_conversion`, `rr20_demo_profiles`,
  `rr20_demo_owner_moderator`, `rr_restore_pending`, `rr_schema_migrations`;
  migration filenames `0001`–`0007`; the session cookie `rr20_demo_session`; the
  committed seed snapshot and supplements; the benchmark sample artifact filenames
  (`rr12-benchmark-sample.csv`, `rr12-benchmark-summary.md`).
- **Rails/Jekyll untouched:** the legacy app, its workflows and operational files are
  unchanged and keep serving production until the coordinated cutover.

## Retained-site fixes in this change

1. Public verification derives from active evidence: the `verified` flag now follows
   the same active-evidence basis as the badge label (an approved, non-revoked claim,
   or the legacy marker only where no claim row exists), instead of the possibly
   stale `recruiters.verified_at` column.
2. Unexpected errors are sanitized in redirect URLs: only user-validation errors
   (the store's and forms' rejection messages) reach the `?error=` banner; everything
   else fails to the generic per-action fallback and is logged server-side.
3. Backup, restore and db-setup no longer pass the database URL (which can carry a
   password) as a process argument: scripts/pg-url-env.sh decomposes it into the
   single-key libpq variables libpq reads from the environment (libpq does not
   expand a URI from PGDATABASE), and only the bare database name — which the
   scripts already log — reaches a command line.
4. CI permissions restricted: the modern-app workflow runs read-only on repository
   contents.
5. Dependency advisories checked with `npm audit` (registry advisories only; no
   private source or secrets leave the machine): 18 advisories were reported and
   15 fixed by the in-range lockfile refresh (zod and the dev-tooling
   transitives — the eslint stack, vite, browserslist, brace-expansion,
   minimatch, semver, cross-spawn, js-yaml; no package.json range changed).
   The remaining 3 are 1 critical and 2 high. The critical sits in the pinned
   `next` 16.2.9, in range of five critical advisories with unauthenticated
   RCE classes — including GHSA-2xp9-vwfh-vxw4 and GHSA-2464-fhr4-w9xw
   (image optimization AVIF/SVG), GHSA-vcvr-r3jv-pc5j (`next/og`) and
   GHSA-673q-mjm6-r5xr (`use cache`) — and of high Server Actions DoS and SSRF
   advisories (GHSA-m99w-x7hq-7vfj, GHSA-p3m5-59mp-jv5r, GHSA-89xv-2m56-2m9x);
   the app uses Server Actions. The 2 high sit in `next`'s `postcss` and
   `sharp`. The app does not import `next/image`, `next/og` or `use cache`,
   but `/_next/image` is on by default, and exposure was not verified in this
   change. `npm audit`'s fix is `next` 16.5.3 — not a semver-major, but past
   the repo's exact pin — so the upgrade stays an owner decision that
   deserves its own ticket: it predates this change and already applies to the
   deployed demo preview, the only instance running this code (no production
   hosting runs it before the coordinated cutover).
   Resolution (RR-34): the owner approved the upgrade; `next` and
   `eslint-config-next` moved to the 16.5.3 exact pin, and `npm audit` now
   reports 0 advisories, so the three leftovers above no longer apply.
