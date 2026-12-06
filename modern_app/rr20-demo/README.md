# RR-20 synthetic end-to-end demo

This separate Next application is a demo, not a release. It walks the full
synthetic workflow on the RR-8 review store: recruiter registration with a
moderator-approved ownership claim, reviewer registration, structured review
submission, thresholded public reviews and aggregates, the RR-18 moderator CSV
bulk import, and RR-19 moderation with removals, quarantine and un-quarantine.
All data is fictional; the portal is network-accessible, so never connect real
data or credentials.

## Guardrails

- Fake sign-in is the only auth, and it is not real authentication. Public
  sign-in offers reviewer and recruiter only. Moderation is owner-only: the
  server protects a single seeded moderator identity, and the owner reaches it
  with a separate token (`RR20_DEMO_MODERATOR_TOKEN`) on `/signin`, resolved
  server-side — public sign-up, the account picker, or a submitted user id can
  never create, select or impersonate a moderator. The app refuses to start
  unless `RR20_DEMO_AUTH=enabled`, `RR20_DEMO_AUTH_SECRET` and
  `RR20_DEMO_MODERATOR_TOKEN` are all set, and the instrumentation hook throws
  if `NODE_ENV=production`. Because `next start` forces `NODE_ENV=production`,
  a production-build preview of this app cannot pass the guard; that criterion
  is blocked on real authentication (Clerk). Until then the demo is served
  with `next dev` on purpose. The owner gate lives in the demo action and page
  layer; the rr8 store keeps only role-level checks as inner defense, so any
  future moderation surface must reuse the owner gate, never the store check
  alone.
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
rr20-demo/provision-demo.sh
```

Build and check:

```sh
NEXT_TELEMETRY_DISABLED=1 ./node_modules/.bin/next build rr20-demo
npx vitest run          # full modern_app suite, needs rr_test database
npm run lint
npm run typecheck
```

In an Amp orb, start a supervised demo from the repository root, using the
absolute checkout path for `--cwd`. Generate a random sign-in secret and a random owner moderation token, and reuse them
for restarts; set `RR20_PREVIEW_ORIGIN` to the exact portal origin, without a
trailing slash:

```sh
amp orb service start rr20-demo --command 'DATABASE_URL=postgres://postgres:postgres@localhost:5433/rr20_demo RR20_DEMO_AUTH=enabled RR20_DEMO_AUTH_SECRET=CHANGE_ME RR20_DEMO_MODERATOR_TOKEN=CHANGE_ME_TOO RR20_PREVIEW_ORIGIN=https://YOUR-PORTAL-ORIGIN NEXT_TELEMETRY_DISABLED=1 ./node_modules/.bin/next dev rr20-demo --hostname 0.0.0.0 --port "$PORT"' --cwd "$PWD/modern_app" --port 31582 --portal
```

The `DATABASE_URL` above uses the provisioner's isolated cluster on port 5433;
adjust it if you provisioned the demo database elsewhere.

## Demo walkthrough

1. **Recruiter registration** — sign in with the recruiter role, register a
   listing at `/register/recruiter` (name, firm, region, LinkedIn URL). The
   listing appears unverified; a pending claim waits in moderation.
2. **Reviewer registration** — sign out, create a reviewer account.
3. **Add a review** — from a profile page, submit the structured form: overall
   rating, at least one of the eight dimensions, interaction date, outcome,
   would-recommend. It lands pending; a moderator approves it, and once five
   distinct approved contributors are reached the aggregates publish.
4. **Reviews and aggregates** — the directory, profile and firm pages show the
   thresholded averages; below-threshold listings show no numbers anywhere.
5. **Bulk reviews** — the owner uploads `rr20-demo/public/sample-bulk.csv`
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

## Boundaries

The fake sign-in provides no real identity, CSRF, rate limiting beyond the
store's rolling 10-per-24h submission limit, or production readiness. The
claim LinkedIn URL is validated for shape only and never contacted. Legacy
free text and job roles are not converted (see `CONVERSION-MANIFEST.md`).
The old Rails app in `web/` is retired and not used by this demo.
