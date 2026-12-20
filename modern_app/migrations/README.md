# Migrations

Numbered forward-only SQL migrations for databases the synthetic preview already
runs on. Fresh installs never use this directory: `rr20-demo/seed/preview-seed.mjs`
applies the current snapshot, whose schema already includes every migration — run
`node scripts/migrate.mjs --baseline` once after seeding to record that.

A database deployed on an older snapshot moves forward with:

```sh
DATABASE_URL=<disposable database> node scripts/migrate.mjs
```

Each `NNNN-<slug>.sql` runs in its own transaction and is recorded in the target
database's `rr_schema_migrations` table; a failing file rolls back completely and
changes nothing. The run holds a session advisory lock, so two runners started
together serialize instead of both applying the same migration.

## The `-- verify:` line

Every migration carries a `-- verify: <sql>` comment whose SQL returns a single
`true` when the migration's effect is present. `--baseline` runs it before
recording a migration as already applied, so it can never silently skip a database
that still needs the real migration — a migration without a verify line, or one
whose check is false, refuses to be baselined. Plain `migrate` never runs it.
Baseline is not one transaction: if a later migration's check fails, the earlier
ones stay recorded. That is harmless — their effects were verified present — and
a rerun resumes at the failure.

The full procedure — verify, backup, restore, deletion replay, rollback and
forward recovery — is in `docs/BACKUP-RESTORE.md`.
