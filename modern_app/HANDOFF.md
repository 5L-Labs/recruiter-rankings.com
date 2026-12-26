# Next.js rewrite: status

Status of the **legacy foundation** (`src/`): public surfaces on the Rails schema,
Clerk-only sign-in. The canonical RR-20 app (`rr20-demo/`) is a separate build with
its own README; moderation, backups and deployment live there, not here. See
`openspec/project.md` → Application Boundaries for the full map.

Stack: Next.js 16 (App Router), React 19, Tailwind 4, `pg`, Vitest. Schema baseline in
`db/schema.sql`, generated from the Rails schema.

## Working

| Route | Notes |
|---|---|
| `/search` | Name or company search, masked names, LIKE wildcards escaped |
| `/person/[slug]` | Overall and per-dimension averages of approved experiences, hidden below `PUBLIC_MIN_REVIEWS` |
| `/takedown` | Recruiter-profile takedowns into `takedown_requests` with a 7-day SLA |
| `/sitemap.xml` | Uses `CANONICAL_URL` and `/person/:slug` |
| `/recruiters/:slug`, `/recruiters`, `/person` | Permanent redirects matching the Rails URLs |

## Disabled until Clerk sign-in is wired

- `/reviews/new`: must write `interactions` + `experiences` + `review_metrics` for the signed-in user.
- `/claim-identity`: must use `identity_challenges` (hashed token) and envelope-encrypted email.

## Not in the foundation

Moderation, backups and deployment are not part of the foundation: they are built in the
canonical RR-20 app (`rr20-demo/` — moderation, quarantine, bulk import, retention
cleanup; runbook in `docs/BACKUP-RESTORE.md`). Companies pages, LinkedIn verification,
subscriptions/Paddle, rate limiting, CSP headers, i18n and about/policies pages are
still unported anywhere.
