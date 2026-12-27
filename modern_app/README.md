# modern_app (Next.js rewrite)

The Next.js rewrite of the retired Rails + Jekyll app (removed from `main` by RR-35). The
canonical application is the RR-20 demo (`website/`): the whole synthetic
workflow on the RR-8 review store. The older Next foundation, the RR-10
previews and the RR-14 experiment were retired by the RR-33 consolidation —
`docs/CONSOLIDATION.md` records what went where and what a cutover needs.
See `openspec/project.md` → Application Boundaries for the full map.

## Layout

| Path | What it is |
|---|---|
| `website/` | **Canonical app** — the RR-20 synthetic end-to-end demo (separate Next build; see `website/README.md`) |
| `reviews/` | RR-8 review store: schema, store code and tests (the store `website` runs on) |
| `benchmarks/` | RR-12 benchmark: disclosure-safe sample data, methodology and renderer |
| `src/` | Shared helpers: the `pg` pool (`src/lib/db.ts`) and test helpers (`src/test/db.ts`) |
| `db/`, `migrations/`, `scripts/`, `docs/` | Schema baseline, store migrations, tooling, runbooks |

## Commands (run from `modern_app/`)

```bash
npm run lint && npm run typecheck   # static checks
npm test                            # Vitest against Postgres (TEST_DATABASE_URL, default rr_test)
npm run test:journey                # Playwright browser journey (provisions its own database, builds, runs)
npm run build                       # canonical RR-20 build; needs no database
npm run db:setup -- --seed          # load db/schema.sql + db/seed.sql into $DATABASE_URL if empty
```

One test suite covers everything (store, demo, tooling); `fileParallelism`
is off because the files share one disposable database. That database must be
provisioned as a test database first: `npm run db:setup` records a test marker
(`rr_test_marker`) on any `*_test` database, and every destructive test setup
refuses to run against a database that lacks it — a stray `DATABASE_URL` fails
closed with that message instead of dropping tables. The scripts tests manage
whole databases, so they gate the same way up front (`guardAdminDdl` in
`src/test/db-guard.ts`): their setups authorize the cluster through its test
database before any admin DDL runs, and every scratch database they create
ends in `_test`. The RR-20 app seeds its
own data: `website/provision-demo.sh` provisions a fresh disposable store and
converts the approved synthetic dump (`website/README.md`).

The browser journey is a separate runner: `npm run test:journey` provisions
`rr20_journey_test` (the committed preview snapshot, taken to the migration
head, plus the deterministic fixture — `scripts/journey-db.sh`), builds, and
drives one real Chromium through the whole workflow against `next start`
(`playwright.config.ts`, `website/e2e/journey.spec.ts`): the signed-out submit
gate, the fixture-persona sign-in, the one-tap review form, moderation by
owner token, and the five-distinct-approved threshold publishing and hiding
the aggregate. It needs the Playwright Chromium build once: `npx playwright
install chromium`. The journey mutates its database, so the script always
recreates it; the vitest `include` pin keeps `npm test` from ever sweeping
the `.spec.ts` journey into the unit run.

## Docs

- Consolidation record: `docs/CONSOLIDATION.md`
- Runbook (backups, restore, migrations): `docs/BACKUP-RESTORE.md`
- Canonical project definition: `openspec/project.md` (repo root)
- Rules for agents working here: `AGENTS.md`
