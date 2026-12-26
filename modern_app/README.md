# modern_app (Next.js rewrite)

The Next.js rewrite of the Rails + Jekyll app in `web/` and `site/`. The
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
npm run build                       # canonical RR-20 build; needs no database
npm run db:setup -- --seed          # load db/schema.sql + db/seed.sql into $DATABASE_URL if empty
```

One test suite covers everything (store, demo, tooling); `fileParallelism`
is off because the files share one disposable database. That database must be
provisioned as a test database first: `npm run db:setup` records a test marker
(`rr_test_marker`) on any `*_test` database, and every destructive test setup
refuses to run against a database that lacks it — a stray `DATABASE_URL` fails
closed with that message instead of dropping tables. The RR-20 app seeds its
own data: `website/provision-demo.sh` provisions a fresh disposable store and
converts the approved synthetic dump (`website/README.md`).

## Docs

- Consolidation record: `docs/CONSOLIDATION.md`
- Runbook (backups, restore, migrations): `docs/BACKUP-RESTORE.md`
- Canonical project definition: `openspec/project.md` (repo root)
- Rules for agents working here: `AGENTS.md`
