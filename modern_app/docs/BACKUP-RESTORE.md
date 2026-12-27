# Backup and restore runbook (modern_app)

Scope: the RR-8 store behind the Next preview — schema migrations, encrypted
backups, restore, and the deletion replay that keeps moderator removals and hard
deletes removed after a restore. Everything here was rehearsed end to end on a
disposable local PostgreSQL 17; the measured results are in the last section. The
production Rails database has its own backup stack (the Raspberry Pi container in root
`scripts/`, `docs/BACKUP.md`, `docs/RUNBOOK_RESTORE.md`, `docs/DATA_RETENTION.md`), kept
on `main` until the RR-35 cutover; this document is the modern app's replacement and
does not extend that stack.

All commands assume PostgreSQL and `gpg` locally, run from `modern_app/`, and use
`DATABASE_URL` explicitly. Nothing here touches a shared or production database.

## 1. Schema changes (migrations)

Numbered plain SQL files in `migrations/` (`0001-rr20-demo-profiles-fixture.sql`
is the first), applied by `scripts/migrate.mjs`. No framework: each migration runs
inside its own transaction, and a `rr_schema_migrations` ledger row is written only
when the transaction commits.

```bash
DATABASE_URL=<database> npm run migrate           # apply pending migrations
DATABASE_URL=<database> npm run migrate -- --dir <dir>  # migrations live elsewhere
```

- **Fresh installs**: after seeding the preview snapshot
  (`website/seed/preview-seed.mjs`), bring the ledger to head with
  `DATABASE_URL=<database> npm run migrate -- --baseline` followed by a plain
  `npm run migrate`. The two commands compose fail-closed on any snapshot state:
  the committed snapshot was last regenerated before migrations `0002`–`0007`
  landed, so it carries `0001`'s effect but not the later ones — its baseline
  records `0001` and refuses at `0002` (expected on a stale snapshot: baseline
  never executes and never records a migration whose effect is missing), and the
  plain migrate that follows applies the rest for real. On a snapshot regenerated
  at head the baseline alone verifies and records everything, and the plain
  migrate is a no-op. Baseline is fail-closed about what it records: every pending
  migration must carry a `-- verify:` line whose SQL returns `true` on that
  database (see `migrations/README.md`), and a migration whose check fails — or
  that has no check — refuses to be baselined, so an older database is migrated
  for real instead of silently marked up to date. Baseline is not one
  transaction: if a later migration's check fails, the earlier ones stay
  recorded. That is harmless — they verified — and a rerun resumes at the
  failure.
- **Fail-closed**: the runner refuses a directory with no migrations, a database
  without the RR-8 store tables, or a migration file that is not `.sql`. The run
  holds a session advisory lock, so two runners started together serialize
  instead of both applying the same migration.
- **Rollback**: a migration that fails leaves no changes — its transaction is
  rolled back and no ledger row is written. Fix the file and rerun; migrations
  already recorded stay applied, so rerunning always resumes where it stopped.
  `scripts/migrate.test.ts` proves both directions.
- **Forward recovery** after a failure is therefore always: inspect the error,
  correct or amend the migration, rerun. There is no down-migration; the recovery
  path for a bad applied migration is a backup restore plus the replay in §4.

## 2. Backup

`scripts/backup.sh` streams `pg_dump --format=custom` through `gpg --encrypt` to the
backup key's public recipient (asymmetric: the app host needs the public key only;
decryption needs the private key, whose custody is §7's owner decision), so the
plaintext dump never exists on disk. It writes the ciphertext (`<file>.gpg`) and a
`sha256` sidecar (`<file>.gpg.sha256`) that names the file by its basename, so
`restore.sh` can verify it from any working directory. It refuses to overwrite an
existing backup or sidecar, and the ciphertext is written to a temp file and moved
into place only after the dump, encryption and sidecar all succeeded — a failed
backup never leaves a partial or sidecar-less file behind. `DATABASE_URL` is never
echoed and never passed as a process argument (it can carry a password):
`scripts/pg-url-env.sh` decomposes it into the libpq environment variables psql and
pg_dump read, so no other local user can read the credentials in `ps`; the log names
the database only. Supported URL shape:
`postgres://[user[:password]@][host][:port]/database` — the host may be an IPv6
literal in brackets (unwrapped for `PGHOST`), and password characters are
percent-encoded — with only these optional query parameters: `sslmode`,
`sslcert`, `sslkey`, `sslrootcert`, `sslpassword`, `connect_timeout`,
`application_name`, `options`. Anything else is refused loudly rather than
connected with silently dropped settings; that includes identity as query
parameters (`?user=`, `?host=`, …) and Unix-socket directories
(`?host=/var/run/postgresql`), which have no supported spelling here — export
`PGHOST` yourself, since components the URL leaves out fall back to the ambient
environment, as libpq does. The dump
excludes `rr_restore_pending` — the marker is tooling state for the database
`restore.sh` is about to write, never store state, so it never travels in a backup
(and `restore.sh` pre-stamps the target, so a dump carrying the table would
collide with the stamp).

```bash
DATABASE_URL=<database> GPG_RECIPIENT=<fingerprint> [GNUPGHOME=<dir>] \
  scripts/backup.sh /path/to/backup.gpg
```

The script prints the UTC timestamp captured **before** the dump started. Record
it: it is the `--since` for the next step. A mutation that lands between that
timestamp and the dump's snapshot is both inside the backup and inside the
captured delta, and replaying it is idempotent, so earlier is safe.

## 3. Capture the moderation delta

The store logs every moderation mutation: per-review decisions
(`rr8_moderation_decisions`), per-response decisions on recruiter replies
(`rr8_reply_decisions`, since RR-15), quarantines and lifts (`rr8_quarantines`),
and audit events including the `permanent_delete` tombstones that hard deletes
write (`rr8_audit_actions`). Those tables live in the same database the backup
came from, so after a disaster they are gone too — unless the delta since the
backup was shipped off-box.

```bash
DATABASE_URL=<live database> npx tsx scripts/capture-moderation-log.ts \
  --since <timestamp printed by backup.sh> --out /off-box/delta.json
```

The file carries a sha256 of its rows; `replay` verifies it before applying, so
an edited or corrupted delta refuses rather than half-applies. Capture it right
after each backup (and, in production, continuously — see §7).

`permanentlyDelete` is a hard delete: the review row and its metrics go away and
only the `permanent_delete` audit tombstone remains, which keeps the review's
slot and contributor ids. That is enough to replay the deletion, but it is not
data erasure — if a review must vanish for a data-subject request, the store needs
an erasure path that scrubs the audit tombstone too (owner decision, §7).

## 4. Restore and replay

**A restored database must not take traffic until the replay has committed.**
Between the restore and the replay, every review removed or hard-deleted after
the backup is back and public. The scripts enforce the order mechanically:
`restore.sh` commits the `rr_restore_pending` marker **before** `pg_restore` runs
and aborts unless exactly one marker row is present, so every interruption point —
before the stamp, inside a failed `pg_restore`, between the two — leaves the
target either empty (nothing restored) or marked (the gate refuses it). There is
no window where a restored database carries no marker. `replay-moderation-log`
clears the marker in the same transaction as the replay, and
`verify-store --require-replay` exits non-zero while any row remains — run that
flag in any gate that decides whether a database serves traffic. When
`GPG_PASSPHRASE` is set, the restore host must run bash 5.1 or newer: the
passphrase reaches gpg through a here-string on file descriptor 3, which older
bash spills to a temp file in `$TMPDIR`.

Two operational consequences of the marker's fail-closed placement:

- A restore that fails or is interrupted leaves the marker table behind, so the
  target no longer passes the fresh-database check and rerunning `restore.sh`
  refuses it. That is deliberate — the marker is what keeps the gate shut on a
  half-restored database. Recover by dropping and recreating the target database,
  then restoring again.
- Backups taken before commit e53c4ac from a database that had been through a
  restore/replay cycle still contain `rr_restore_pending` (the exclusion is newer
  than they are) and collide with the pre-stamped target on restore. Only
  disposable rehearsal backups are affected; take a fresh backup rather than
  restore one of those.

```bash
# 1. Restore into a fresh, EMPTY database (restore.sh refuses a non-empty one,
#    refuses a backup without its sidecar, and checks the sidecar sha256 first;
#    pg_restore runs as one transaction, the passphrase reaches gpg through a
#    file descriptor, not the command line, and the connection URL's credentials
#    reach libpq through the environment, not the command line):
DATABASE_URL=<new empty database> [GNUPGHOME=<dir>] [GPG_PASSPHRASE=<secret>] \
  scripts/restore.sh /path/to/backup.gpg

# 2. Fingerprint the restored store and compare with the pre-backup fingerprint:
DATABASE_URL=<new empty database> npx tsx scripts/verify-store.ts --out restored.json

# 3. Replay the post-backup moderation delta:
DATABASE_URL=<new empty database> npx tsx scripts/replay-moderation-log.ts \
  --log /off-box/delta.json [--actor <moderator user id>]
```

`replay-moderation-log` applies in one transaction: the captured log rows are
inserted verbatim (original ids and timestamps, so the restored database ends
with the same moderation history as the live one, and id sequences are advanced
past them — including rr8_replies' sequence past the largest reply id the
captured decisions reference, so a response written after the restore can never
inherit the logged history of a post-backup reply the restore did not bring
back), then the logged effects are re-applied in the order they happened —
`permanent_delete` tombstones delete the review again, decisions set each review
to its decided status, and a quarantine that started **after** the capture's
`--since` demotes the user's approved reviews to pending. A quarantine captured
only because of its post-backup lift started before the backup, so its demotion
is already inside the restored copy; replaying it would also wipe out approvals
the moderator granted while the quarantine was still active (moderate() allows
re-approving a quarantined contributor's review), so such rows contribute only
their lift: the upsert refreshes `lifted_at`/`lifted_by` on the restored copy
instead of leaving the quarantine active forever. One `restore_replay` audit row
records the delta's sha256, so replaying the same file twice refuses. The same
transaction clears the `rr_restore_pending` marker.

**What a restore does not bring back (RPO):** everything committed after the
backup snapshot is reverted — new reviews, edits, bulk imports, new users, new
recruiter responses. Moderation is not lost: removals, approvals, quarantines,
lifts and hard deletes are replayed from the off-box delta. If the delta was
never shipped off-box, the backup point is the state, including any review
deleted after it.

## 5. Verify

`scripts/verify-store.ts` fingerprints the store: per-table row counts, every
constraint (name, type, validated), and the whole public surface (eligible
aggregates, anonymous listings per slug and firm, quarterly trend per target).
It exits non-zero on any problem, so it gates both directions:

- before a backup, to prove the source is healthy;
- after a restore, to prove the restored store is the backup-time store
  (compare with the pre-backup fingerprint — they must be identical);
- after the replay, to prove the restored store matches the live end state
  (compare `publicState` only: the restored store carries exactly one extra
  row, the `restore_replay` provenance audit row).

`--require-replay` adds the traffic gate: it exits non-zero while
`rr_restore_pending` rows remain, i.e. on any database restored but not yet
replayed. The marker table is rehearsal tooling state, so it stays out of the
canonical fingerprint (the byte-compare above keeps working); it surfaces only
in the summary line and through this flag. `DATABASE_URL` is never echoed.

`scripts/backup-restore.test.ts` runs the whole §2–§4 round trip in CI with a
throwaway key on every push, and `scripts/replay-moderation-log.test.ts` proves
the deletion replay, duplicate refusal and tamper refusal.

## 6. Rehearsal results (2026-12-18)

Rehearsed end to end on disposable local PostgreSQL 17 databases with a throwaway
gpg key and the synthetic seed only (never a real or shared database). Every step
below ran through the commands in §1–§4, plus a mutation driver that performs the
post-backup moderation through the store's public API (`reviews/reviews.ts`,
`reviews/quarantine.ts`).

| Step | Result |
|------|--------|
| Old preview snapshot → migrate → parity | 34 users / 160 reviews / 33 profiles, no `fixture` column. `0001` applied (rerun a no-op), all 33 personas flagged `fixture`; fingerprint delta exactly one new table (`rr_schema_migrations`) and one pkey; public state byte-identical |
| Migrated preview + head supplements == fresh head install | full fingerprint identical (sha256 `35babb82…`), including all 39 `rr20_demo_profiles` rows and their `fixture` flags — the deployed-preview schema is head-compatible |
| Backup | 0.19 s wall, 48,496-byte ciphertext (dump is ~43 KB compressed), plaintext never on disk, sha256 sidecar written |
| Restore (into empty DB) | 0.23 s wall for this data volume (both timings are local and tiny — the real measurement happens in the periodic drill, §7) |
| Plain restore fidelity | fingerprint identical to the backup-time fingerprint; **the review hard-deleted after the backup came back, approved** — the exact hazard this runbook exists to close |
| Moderation delta capture | 2 decisions + 1 quarantine + 3 audit actions (including the `permanent_delete` tombstone), integrity sha256 recorded |
| Deletion replay | delta applied in one transaction: review 2 removed, review 3 deleted again (gone), the quarantined contributor's 7 approved reviews demoted with one re-approved — public state after replay identical to the live end state; the only table-count difference is the one `restore_replay` provenance row |
| Duplicate replay refusal | re-running the same delta refuses (exit 1, recorded sha256) |
| Failed migration rollback | broken `0002` on a seeded store: "failed and rolled back; nothing from it was applied", ledger unchanged, no side effects; after fixing the file, rerun applied exactly `0002` (forward recovery) |


## 7. Proposals for real hosting — owner approval required

Nothing below is configured anywhere; these are the decisions the owner must
make before the preview or any production host uses this runbook.

1. **Schedule**: daily `backup.sh` at a low-traffic hour, plus a capture right
   after each backup. Suggested retention: 30 daily + 12 monthly backups.
2. **Off-box storage**: the `.gpg`, its sidecar and the delta capture must leave
   the host immediately (the rehearsal does this by hand; the legacy Rails stack
   uploads to object storage — see root `docs/BACKUP.md` for the pattern).
3. **Key custody**: the private key never lives on the app server. Custody of
   the key (and its passphrase, if any) belongs to the owner; a second key
   held by a different person is the cheap insurance against a lost key.
4. **Drills**: `scripts/backup-restore.test.ts` covers the mechanics on every
   push; a periodic full rehearsal of §2–§4 against real-size data is the part
   automation cannot prove (it measures actual restore time on real hardware).
5. **Monitoring**: a backup that does not run or does not produce a new file
   must page someone (dead-man's switch), because the failure mode of this
   design is silence: the last good backup slowly goes stale.
6. **Traffic gate**: whatever fronts the app (load balancer, deploy hook,
   health check) must run `verify-store --require-replay` before pointing
   traffic at a database, so a restored-but-not-replayed database can never
   publish resurrected reviews.
7. **Erasure**: if a data-subject request must remove a review completely, the
   store needs an erasure path beyond `permanentlyDelete` — one that also
   scrubs the audit tombstone's slot and contributor ids, and a documented
   reconciliation with the off-box moderation delta (§3).
