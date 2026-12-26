# modern_app (Next.js rewrite)

The Next.js rewrite of the Rails + Jekyll app in `web/` and `site/`. The
canonical application is the RR-20 demo (`rr20-demo/`): the whole synthetic
workflow on the RR-8 review store. The older surfaces in `src/` (public pages
on the Rails schema) are retained legacy, not a second primary target; see
`openspec/project.md` → Application Boundaries for the full map.

## Layout

| Path | What it is |
|---|---|
| `src/` | Legacy foundation: public surfaces on the Rails schema, Clerk-only sign-in |
| `rr8/` | RR-8 review store: schema, store code and tests (the store `rr20-demo` runs on) |
| `rr20-demo/` | **Canonical app** — the RR-20 synthetic end-to-end demo (separate Next build; see `rr20-demo/README.md`) |
| `rr10-preview/`, `rr10-browser-preview/`, `rr12/` | Kept previews and benchmark data |
| `experiment/` | RR-14 isolated experiment, kept in the tree as a reference |
| `db/`, `migrations/`, `scripts/`, `docs/` | Schema baseline, store migrations, tooling, runbooks |

## Commands (run from `modern_app/`)

```bash
npm run lint && npm run typecheck   # static checks
npm test                            # Vitest against Postgres (TEST_DATABASE_URL, default rr_test)
npm run build                       # legacy foundation build; needs no database
npm run build:rr20                  # canonical RR-20 build; needs no database
npm run db:setup -- --seed          # load db/schema.sql + db/seed.sql into $DATABASE_URL if empty
```

One test suite covers everything (foundation, store, demo); `fileParallelism`
is off because the files share one disposable database. The RR-20 app seeds its
own data: `rr20-demo/provision-demo.sh` provisions a fresh disposable store and
converts the approved synthetic dump (`rr20-demo/README.md`).

## Docs

- Status of the legacy foundation: `HANDOFF.md`
- Runbook (backups, restore, migrations): `docs/BACKUP-RESTORE.md`
- Canonical project definition: `openspec/project.md` (repo root)
- Rules for agents working here: `AGENTS.md`
