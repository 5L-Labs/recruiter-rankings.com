#!/usr/bin/env bash
# RR-11 restore: verify the backup's sha256 sidecar, then stream gpg --decrypt into
# pg_restore. Fail-closed: the integrity check runs first and a missing sidecar is
# refused (a backup without its sidecar cannot be proven intact), the plaintext
# never lands on disk, pg_restore runs as one transaction (--single-transaction),
# and the target must be an empty database so a mistyped DATABASE_URL cannot
# overwrite a live store. DATABASE_URL is never echoed (it can carry a password);
# the passphrase reaches gpg through a file descriptor, not the command line, so
# it is not visible in ps or /proc.
#
# The restore stamps an rr_restore_pending row: until replay-moderation-log clears
# it, the database still contains every review removed or hard-deleted after the
# backup, so verify-store --require-replay refuses to bless it for traffic. The
# restored database must not serve traffic until the replay has committed
# (docs/BACKUP-RESTORE.md §4).
#
# Usage:
#   DATABASE_URL=<empty target database> [GNUPGHOME=<dir>] [GPG_PASSPHRASE=<secret>] \
#     scripts/restore.sh /path/to/backup.gpg
set -euo pipefail

backup=${1:?usage: restore.sh <backup.gpg> (requires DATABASE_URL; optional GPG_PASSPHRASE, GNUPGHOME)}
: "${DATABASE_URL:?DATABASE_URL must point at the EMPTY database to restore into}"
command -v gpg >/dev/null || { echo "restore: gpg not found" >&2; exit 1; }
command -v pg_restore >/dev/null || { echo "restore: pg_restore not found" >&2; exit 1; }
[ -f "$backup" ] || { echo "restore: backup file $backup not found" >&2; exit 1; }
database=$(psql "$DATABASE_URL" -tAc 'SELECT current_database()')

sidecar="${backup}.sha256"
if [ ! -f "$sidecar" ]; then
  echo "restore: no ${sidecar} sidecar found; refusing to restore an unintegrity-checked backup" >&2
  exit 1
fi
(cd "$(dirname -- "$backup")" && sha256sum -c "$(basename -- "$sidecar")") >/dev/null \
  || { echo "restore: sha256 mismatch — $backup is corrupted or truncated" >&2; exit 1; }
backup_sha=$(awk '{print $1}' "$sidecar")

tables=$(psql "$DATABASE_URL" -tAc "SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname = 'public'")
if [ "$tables" -ne 0 ]; then
  echo "restore: target already has $tables tables; refusing (restore only into a fresh database)" >&2
  exit 1
fi

passphrase_args=()
if [ -n "${GPG_PASSPHRASE:-}" ]; then
  # fd 3, not --passphrase: the secret must not appear in the process list.
  passphrase_args=(--pinentry-mode loopback --passphrase-fd 3)
fi
start=$(date +%s)
gpg --batch --yes --quiet --decrypt "${passphrase_args[@]}" "$backup" 3<<<"${GPG_PASSPHRASE:-}" \
  | pg_restore --dbname "$DATABASE_URL" --no-owner --exit-on-error --single-transaction

# Mark the restored database as not yet replayed. replay-moderation-log clears the
# table in the same transaction as the replay, and verify-store --require-replay
# exits non-zero while any row remains.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qAt \
  -v backup_name="$(basename -- "$backup")" -v backup_sha="$backup_sha" <<'SQL'
CREATE TABLE IF NOT EXISTS rr_restore_pending (
  backup text NOT NULL,
  backup_sha256 text NOT NULL,
  restored_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
DELETE FROM rr_restore_pending;
INSERT INTO rr_restore_pending (backup, backup_sha256) VALUES (:'backup_name', :'backup_sha');
SQL

took=$(( $(date +%s) - start ))
echo "restore: $backup -> $database in ${took}s"
echo "restore: rr_restore_pending stamped; next: verify-store, replay the moderation delta,"
echo "restore: and only then point traffic here (see docs/BACKUP-RESTORE.md §4)"
