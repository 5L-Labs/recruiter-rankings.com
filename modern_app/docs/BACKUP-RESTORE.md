# Backup and restore runbook (modern_app)

Scope: the RR-8 store behind the Next preview — schema migrations, encrypted
backups, restore, and the deletion replay that keeps moderator removals and hard
deletes removed after a restore. Everything here was rehearsed end to end on a
disposable local PostgreSQL 17; the measured results are in the last section. The
old Rails app in `web/` has its own retired backup stack (`docs/BACKUP.md`,
`docs/RUNBOOK_RESTORE.md`, `docs/DATA_RETENTION.md` at the repository root); this
document is the modern app's replacement and does not extend those.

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

- **Fresh installs**: the preview snapshot (`rr20-demo/seed/preview-seed.mjs`)
  already carries the current schema, so after seeding record the baseline without
  executing anything: `DATABASE_URL=<database> npm run migrate -- --baseline`.
- **Fail-closed**: the runner refuses a directory with no migrations, a database
  without the RR-8 store tables, or a migration file that is not `.sql`.
- **Rollback**: a migration that fails leaves no changes — its transaction is
  rolled back and no ledger row is written. Fix the file and rerun; migrations
  already recorded stay applied, so rerunning always resumes where it stopped.
  `scripts/migrate.test.ts` proves both directions.
- **Forward recovery** after a failure is therefore always: inspect the error,
  correct or amend the migration, rerun. There is no down-migration; the recovery
  path for a bad applied migration is a backup restore plus the replay in §4.

## 2. Backup

`scripts/backup.sh` streams `pg_dump --format=custom` through `gpg --encrypt`,
so the plaintext dump never exists on disk. It writes the ciphertext
(`<file>.gpg`) and a `sha256` sidecar (`<file>.gpg.sha256`), and it refuses to
overwrite an existing backup.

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
(`rr8_moderation_decisions`), quarantines and lifts (`rr8_quarantines`), and
audit events including the `permanent_delete` tombstones that hard deletes write
(`rr8_audit_actions`). Those tables live in the same database the backup came
from, so after a disaster they are gone too — unless the delta since the backup
was shipped off-box.

```bash
DATABASE_URL=<live database> npx tsx scripts/capture-moderation-log.ts \
  --since <timestamp printed by backup.sh> --out /off-box/delta.json
```

The file carries a sha256 of its rows; `replay` verifies it before applying, so
an edited or corrupted delta refuses rather than half-applies. Capture it right
after each backup (and, in production, continuously — see §7).

## 4. Restore and replay

```bash
# 1. Restore into a fresh, EMPTY database (restore.sh refuses a non-empty one
#    and checks the sidecar sha256 first):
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
past them), then the logged effects are re-applied in the order they happened —
`permanent_delete` tombstones delete the review again, quarantine rows demote
the user's approved reviews to pending, decisions set each review to its decided
status. One `restore_replay` audit row records the delta's sha256, so replaying
the same file twice refuses.

**What a restore does not bring back (RPO):** everything committed after the
backup snapshot is reverted — new reviews, edits, bulk imports, new users.
Moderation is not lost: removals, approvals, quarantines, lifts and hard deletes
are replayed from the off-box delta. If the delta was never shipped off-box, the
backup point is the state, including any review deleted after it.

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

`scripts/backup-restore.test.ts` runs the whole §2–§4 round trip in CI with a
throwaway key on every push, and `scripts/replay-moderation-log.test.ts` proves
the deletion replay, duplicate refusal and tamper refusal.

## 6. Rehearsal results (2026-12-18)

Rehearsed end to end on disposable local PostgreSQL 17 databases with a throwaway
gpg key and the synthetic seed only (never a real or shared database). Every step
below ran through the commands in §1–§4, plus a mutation driver that performs the
post-backup moderation through the store's public API (`rr8/reviews.ts`,
`rr8/quarantine.ts`).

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
   uploaded to object storage — see root `docs/BACKUP.md` for the pattern).
3. **Key custody**: the private key never lives on the app server. Custody of
   the key (and its passphrase, if any) belongs to the owner; a second key
   held by a different person is the cheap insurance against a lost key.
4. **Drills**: `scripts/backup-restore.test.ts` covers the mechanics on every
   push; a periodic full rehearsal of §2–§4 against real-size data is the part
   automation cannot prove (it measures actual restore time on real hardware).
5. **Monitoring**: a backup that does not run or does not produce a new file
   must page someone (dead-man's switch), because the failure mode of this
   design is silence: the last good backup slowly goes stale.
