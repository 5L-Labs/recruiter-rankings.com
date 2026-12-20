# Preview seed snapshot

`preview-seed.sql.gz` is the synthetic data the hosted preview (RR-23) boots from:
a pg_dump plain-SQL snapshot of the disposable seed database the provisioner
(`../provision-demo.sh`) builds from the approved synthetic dump — 20 companies,
50 recruiters, 40 users. The conversion turns 166 legacy interactions into
RR-8 storage (160 kept, 6 duplicate pairs deduplicated, 370 metrics), and the
provisioner then adds six fixture personas with one approved review each (48
more metrics), for 166 reviews total (159 approved, 7 pending) and 418
metrics. The 39 sign-in personas in `rr20_demo_profiles` are all flagged
`fixture` (RR-10 item 1: the account picker lists only fixture accounts —
accounts created through the sign-up form are never offered), plus the single
seeded owner moderator. All content is fictional; the source dump's SHA-256 is
`9d0a4efc315ef867f17d66197d9e6579afc85f2c443e0c587f055f7afd09231f`
and the conversion record is `../CONVERSION-MANIFEST.md`.

`preview-seed.mjs` loads it at service start, idempotently: it applies the
snapshot only into an empty database, verifies the gz file by SHA-256 first
(committed value in `SNAPSHOT_SHA256`, shared with `preview-reseed.mjs`), runs
every statement in one transaction, and refuses to touch a database that holds
any other schema or conversion marker. It needs only `DATABASE_URL` and the `pg`
driver from `node_modules` — no psql in the image.

`quarterly-trend-supplement.sql` adds the RR-10 quarterly-trend demo data on top
of the snapshot (never inside it): fifteen pre-approved synthetic reviews that
give 654C7B3D and its firm two publishing quarters, and 0D990498 one hidden
quarter so the subtraction rule withholds its series. It is applied with
`psql -1` after `preview-seed.mjs` (skip when its `rr10-trend-%` users already
exist), refuses a second run and any pre-conversion database, and re-applies
after a `preview-reseed.mjs` reset.

`right-of-reply-supplement.sql` adds the RR-15 recruiter-response demo data the
same way: a fixture owner persona (Cornelius Welch) with a verified ownership
claim on F7BCFF75, and six responses by that owner on six approved reviews —
three public, one pending in the moderation queue, one hidden, one removed —
with the decision and audit history exactly as moderateReply writes it. It is
applied with `psql -1` after the trend supplement (skip when its
`rr15-replies-%` users already exist), refuses a second run, and re-applies
after a `preview-reseed.mjs` reset.

`preview-reseed.mjs` resets a dirtied preview database back to this exact
snapshot — the sign-up form accumulates non-fixture accounts during a
walkthrough, and this is the only supported way back to the committed fixture.
It refuses to run unless `RR20_PREVIEW_RESEED_CONFIRM` equals `SNAPSHOT_SHA256`
(the committed hash, so the wipe is never a typo), and the wipe plus reload
run in one transaction:

```sh
DATABASE_URL=... RR20_PREVIEW_RESEED_CONFIRM=<SNAPSHOT_SHA256> node seed/preview-reseed.mjs
```

The reset also wipes the schema-migrations ledger (the snapshot predates
migrations `0002`–`0006`), so after a reseed the runbook's migration steps
(docs/BACKUP-RESTORE.md §1: baseline, then plain migrate) must run against the
reset database before the reply tables and the RR-23 cleanup state exist
again — the same operator step the seed supplements below need, and the
supplements' own "re-applies after a preview-reseed.mjs reset" rule.

Regenerate the snapshot after a provisioner run (from `modern_app`):

```sh
RR20_DUMP=<approved-dump path> RR20_DEMO_DB=rr20_seed RR20_DEMO_PORT=5433 rr20-demo/provision-demo.sh
pg_dump --no-owner --no-privileges --format=plain --inserts \
  --dbname=postgres://postgres:postgres@localhost:5433/rr20_seed \
  | gzip -n -9 > rr20-demo/seed/preview-seed.sql.gz
sha256sum rr20-demo/seed/preview-seed.sql.gz   # paste into SNAPSHOT_SHA256 in BOTH .mjs files
```

Test it locally against a throwaway database before committing:

```sh
createdb -p 5433 rr20_seed_check
DATABASE_URL=postgres://postgres:postgres@localhost:5433/rr20_seed_check node rr20-demo/seed/preview-seed.mjs
DATABASE_URL=postgres://postgres:postgres@localhost:5433/rr20_seed_check node rr20-demo/seed/preview-seed.mjs   # second run: skips
RR20_PREVIEW_RESEED_CONFIRM=wrong node rr20-demo/seed/preview-reseed.mjs   # refuses, exit 1
RR20_PREVIEW_RESEED_CONFIRM=<SNAPSHOT_SHA256> DATABASE_URL=postgres://postgres:postgres@localhost:5433/rr20_seed_check node rr20-demo/seed/preview-reseed.mjs
```
