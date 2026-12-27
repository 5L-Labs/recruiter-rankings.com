# Testing Standards

Tests cover the Next.js app in `modern_app/`. Commands and environment are in
`modern_app/AGENTS.md`; the test database rules are in `modern_app/README.md`.

## Suites

- **Vitest** (`npm test`): store, site and tooling tests against a real disposable
  PostgreSQL (`TEST_DATABASE_URL`, a `*_test` database carrying the test marker; the
  guard in `src/test/db-guard.ts` refuses destructive setup anywhere else).
- **Playwright journey** (`npm run test:journey`): one Chromium journey through the real
  UI on its own provisioned database (`website/e2e/journey.spec.ts`).
- **CI**: `.github/workflows/modern-app.yml` runs lint, typecheck, Vitest, the build and
  the journey; `.github/workflows/secrets-audit.yml` runs TruffleHog and Gitleaks.

## Standards

- Test behavior through public interfaces, not private helpers or call order.
- Every permitted path gets a test, and so does every denied path: wrong role, missing
  session, forged form fields, over-limit and malformed input.
- Data quality: assert database constraints, relational integrity and aggregate
  accuracy, including the five-distinct-approved-contributor threshold on every public
  surface (profile, firm, directory, per-dimension cells, sitemap, JSON).
- Concurrency: limits and duplicate checks get race tests that run competing
  transactions for real.
- A bug fix ships with a regression test that fails without the fix.
- Synthetic data only; never point a suite at a shared or production database.
