# modern_app (Next.js rewrite)

The Next.js rewrite of the Rails + Jekyll app in `web/` and `site/`. The
canonical application is the RR-20 demo (`rr20-demo/`): the whole synthetic
workflow on the RR-8 review store. The older Next foundation, the RR-10
previews and the RR-14 experiment were retired by the RR-33 consolidation —
`docs/CONSOLIDATION.md` records what went where and what a cutover needs.
See `openspec/project.md` → Application Boundaries for the full map.

## Layout

| Path | What it is |
|---|---|
| `rr20-demo/` | **Canonical app** — the RR-20 synthetic end-to-end demo (separate Next build; see `rr20-demo/README.md`) |
| `rr8/` | RR-8 review store: schema, store code and tests (the store `rr20-demo` runs on) |
| `rr12/` | Kept benchmark data |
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
is off because the files share one disposable database. The RR-20 app seeds its
own data: `rr20-demo/provision-demo.sh` provisions a fresh disposable store and
converts the approved synthetic dump (`rr20-demo/README.md`).

## Docs

- Consolidation record: `docs/CONSOLIDATION.md`
- Runbook (backups, restore, migrations): `docs/BACKUP-RESTORE.md`
- Canonical project definition: `openspec/project.md` (repo root)
- Rules for agents working here: `AGENTS.md`
