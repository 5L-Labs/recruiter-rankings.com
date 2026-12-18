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
changes nothing. The full procedure — verify, backup, restore, deletion replay,
rollback and forward recovery — is in `docs/BACKUP-RESTORE.md`.
