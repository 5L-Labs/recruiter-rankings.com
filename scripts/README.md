# Production backup container

> **Production only, until cutover.** This covers the production Rails database (`recruiter_rankings_production`), which still serves production. It stays on `main` until the RR-35 cutover retires that database, and is then deleted. The Rails app it mentions was removed from `main` by RR-35 and is in Git history; the modern app's backups are in `modern_app/docs/BACKUP-RESTORE.md`.

The Raspberry Pi container here runs the daily `pg_dump` to R2 described in `docs/BACKUP.md`; `.github/workflows/backup.yml` verifies it monthly.
