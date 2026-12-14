# Preview seed snapshot

`preview-seed.sql.gz` is the synthetic data the hosted preview (RR-23) boots from:
a pg_dump plain-SQL snapshot of the disposable seed database the provisioner
(`../provision-demo.sh`) builds from the approved synthetic dump — 20 companies,
50 recruiters, 34 users, 166 legacy interactions converted into RR-8 storage
(160 kept, 6 duplicate pairs deduplicated, 370 metrics), the demo display-name
profiles, and the single seeded owner moderator. All content is fictional; the
source dump's SHA-256 is `9d0a4efc315ef867f17d66197d9e6579afc85f2c443e0c587f055f7afd09231f`
and the conversion record is `../CONVERSION-MANIFEST.md`.

`preview-seed.mjs` loads it at service start, idempotently: it applies the
snapshot only into an empty database, verifies the gz file by SHA-256 first, runs
every statement in one transaction, and refuses to touch a database that holds
any other schema or conversion marker. It needs only `DATABASE_URL` and the `pg`
driver from `node_modules` — no psql in the image.

Regenerate the snapshot after a provisioner run (from `modern_app`):

```sh
RR20_DUMP=<approved-dump path> RR20_DEMO_DB=rr20_seed RR20_DEMO_PORT=5433 rr20-demo/provision-demo.sh
pg_dump --no-owner --no-privileges --format=plain --inserts \
  --dbname=postgres://postgres:postgres@localhost:5433/rr20_seed \
  | gzip -n -9 > rr20-demo/seed/preview-seed.sql.gz
sha256sum rr20-demo/seed/preview-seed.sql.gz   # paste into SNAPSHOT_SHA256
```

Test it locally against a throwaway database before committing:

```sh
createdb -p 5433 rr20_seed_check
DATABASE_URL=postgres://postgres:postgres@localhost:5433/rr20_seed_check node rr20-demo/seed/preview-seed.mjs
DATABASE_URL=postgres://postgres:postgres@localhost:5433/rr20_seed_check node rr20-demo/seed/preview-seed.mjs   # second run: skips
```
