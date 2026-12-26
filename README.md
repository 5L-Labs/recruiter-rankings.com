# recruiter-rankings.com
Private Website for Recruiter Rankings.com



Open Question - Let Recruiters Rank you (Why not?)

## Developer Guidelines
For detailed architecture, setup, and contribution guidelines, please refer to [AGENTS.md](AGENTS.md).

**Where the code lives**: active development is the Next.js app in `modern_app/`
(canonical app: `modern_app/rr20-demo/`). The Rails app (`web/`) and Jekyll site
(`site/`) are legacy and retiring; see `openspec/project.md` → Application Boundaries.


#Recruiter Rankings Workflows
Data Objects

Company (URL, Sector, Industry, Name)
Person -> (Linked In, Email, Name)
Role -> (URL, Title, Description, Recruiting Company(Company), Target Company(Company), Date, Comp, RecruiterTake)
Security (Person, AccessToken (email, twillio, github etc))


Events 
Interaction -> (Recruiter (Person), Target(Person), Role, Experience)
Experience -> (Interaction, Rating, Experience, WouldRecommend)


Reports
Need Rate Limiting for Authenticated Humans / Bots

No-Auth - SourcingCompany, Roles, ExperienceReviewAggregate
AuthenticatedHuman - Two per month, Aggregate score for recruiterCompany 
AuthenticatedHuman - Search on email - five per day - Score for person across companies
AuthenticatedHuman - Search on LinkedIn - five per day
Score for person across companies

AuthenticatedBot - One per six months, Aggregate score for recruiterCompany 

PaidAuthenticatedHuman - 

OpenEmbeddings 


Recruiting Company
Time Recruiting (if we know)
Person -> (Linked In, Email, Name)
Recruiting For Company
Recruiting For Role
Aggregate Score

## Database Backups

Backups run on a Raspberry Pi 4 container (`scripts/`), not on Render and not in the app.

- **What it does**: every day at 2 AM UTC it streams `pg_dump` (plain format) through
  `gzip` straight into Cloudflare R2 — no temp file, no encryption layer. Files are named
  `backup-YYYYMMDD-HHMMSS.sql.gz` and are pruned after `RETENTION_DAYS` days (default 30).
  A healthchecks.io ping reports success and failure.
- **Env vars** (`scripts/.env.local`): `DATABASE_URL`, `R2_BUCKET`, `R2_ENDPOINT_URL`,
  `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, optional `RETENTION_DAYS`, `HEALTHCHECK_URL`.
- **Manual run / restore** (container entrypoint modes are `daemon`, `backup`,
  `restore [filename|latest]`, `render-restore`; restore needs `TARGET_DB_URL`):

```bash
docker compose run --rm backup backup
docker compose run --rm -e TARGET_DB_URL="postgres://user:pass@host/db" backup restore latest
```

- **Local restore without Docker** (from `web/`, uses `R2_*` env vars from `web/.env`):

```bash
rake 'db:backup:restore[backup-20260301-020012.sql.gz,postgres://localhost/rr_restore_test]'
```

- **Independent monthly test**: `.github/workflows/backup.yml` ("Monthly Restore Test")
  restores the newest backup into an ephemeral CI postgres and asserts row counts.

Full documentation: `docs/BACKUP.md`, `docs/RUNBOOK_RESTORE.md`, `docs/DATA_RETENTION.md`.




I show up with a Name, email, or company

Linked in URL -> Exact Match
Name -> Exact Match
Company Name -> Rolled-Up Match
