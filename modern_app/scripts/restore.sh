#!/usr/bin/env bash
# RR-11 restore: verify the backup's sha256 sidecar, then stream gpg --decrypt into
# pg_restore. Fail-closed: the integrity check runs first and a missing sidecar is
# refused (a backup without its sidecar cannot be proven intact), the plaintext
# never lands on disk, pg_restore runs as one transaction (--single-transaction),
# and the target must be an empty database so a mistyped DATABASE_URL cannot
# overwrite a live store. DATABASE_URL is never echoed and never passed as a
# process argument (it can carry a password): pg-url-env.sh decomposes it into
# the libpq environment variables, and the database name alone — which the log
# below prints — reaches psql/pg_restore on the command line. The passphrase
# reaches gpg through a file descriptor, not the command line, so
# it is not visible in ps or /proc (bash >= 5.1 required when a passphrase is set,
# because older bash spills here-strings to a $TMPDIR file).
#
# The restore stamps an rr_restore_pending row BEFORE pg_restore runs and refuses
# to continue until the marker is in place: a database restored but killed before
# its stamp would sail past verify-store --require-replay, so every interruption
# point now leaves the target either empty (nothing restored) or marked (the gate
# refuses it) — the marker, not the restore, is what the gate reads. replay-
# moderation-log clears it inside the replay transaction. The restored
# database must not serve traffic until the replay has committed
# (docs/BACKUP-RESTORE.md §4). backup.sh excludes rr_restore_pending from dumps,
# so pre-creating the table cannot collide with the restore.
#
# Usage:
#   DATABASE_URL=<empty target database> [GNUPGHOME=<dir>] [GPG_PASSPHRASE=<secret>] \
#     scripts/restore.sh /path/to/backup.gpg
set -euo pipefail

backup=${1:?usage: restore.sh <backup.gpg> (requires DATABASE_URL; optional GPG_PASSPHRASE, GNUPGHOME)}
: "${DATABASE_URL:?DATABASE_URL must point at the EMPTY database to restore into}"
command -v gpg >/dev/null || { echo "restore: gpg not found" >&2; exit 1; }
command -v pg_restore >/dev/null || { echo "restore: pg_restore not found" >&2; exit 1; }
command -v node >/dev/null || { echo "restore: node not found (pg-url-env.sh needs it to parse DATABASE_URL)" >&2; exit 1; }
[ -f "$backup" ] || { echo "restore: backup file $backup not found" >&2; exit 1; }

# The connection URL can carry a password, and any local user can read every
# process's arguments: the URL is never echoed, and never passed as a process
# argument either. pg-url-env.sh decomposes it into the libpq environment
# variables psql/pg_restore read (libpq does not expand a URI from PGDATABASE),
# and $database keeps the bare database name — not a secret, and already
# printed in the log lines below — as the only connection hint on any command
# line.
pg_env=$("$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/pg-url-env.sh" restore)
eval "$pg_env"

database=$(psql -d "$database" -tAc 'SELECT current_database()')

sidecar="${backup}.sha256"
if [ ! -f "$sidecar" ]; then
  echo "restore: no ${sidecar} sidecar found; refusing to restore an unintegrity-checked backup" >&2
  exit 1
fi
(cd "$(dirname -- "$backup")" && sha256sum -c "$(basename -- "$sidecar")") >/dev/null \
  || { echo "restore: sha256 mismatch — $backup is corrupted or truncated" >&2; exit 1; }
backup_sha=$(awk '{print $1}' "$sidecar")

tables=$(psql -d "$database" -tAc "SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname = 'public'")
if [ "$tables" -ne 0 ]; then
  echo "restore: target already has $tables tables; refusing (restore only into a fresh database)" >&2
  exit 1
fi

# Stamp the restore marker BEFORE pg_restore runs (audited finding: stamped
# afterwards, a kill between the two produced a restored database with no marker,
# and verify-store --require-replay passed it for traffic). The stamp commits on
# its own; the count check right after makes sure it is really there before the
# dump is touched, so every interruption point leaves the target either empty
# (restore never happened) or marked (the traffic gate refuses it).
psql -d "$database" -v ON_ERROR_STOP=1 -q --single-transaction \
  -v backup_name="$(basename -- "$backup")" -v backup_sha="$backup_sha" <<'SQL'
CREATE TABLE IF NOT EXISTS rr_restore_pending (
  backup text NOT NULL,
  backup_sha256 text NOT NULL,
  restored_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
DELETE FROM rr_restore_pending;
INSERT INTO rr_restore_pending (backup, backup_sha256) VALUES (:'backup_name', :'backup_sha');
SQL
pending=$(psql -d "$database" -tAc 'SELECT count(*) FROM rr_restore_pending')
if [ "$pending" -ne 1 ]; then
  echo "restore: rr_restore_pending was not stamped; aborting before pg_restore" >&2
  exit 1
fi

passphrase_args=()
if [ -n "${GPG_PASSPHRASE:-}" ]; then
  # fd 3, not --passphrase: the secret must not appear in the process list.
  # bash >= 5.1 keeps here-strings in memory; older bash spills them to a temp
  # file in $TMPDIR, so refuse rather than put the passphrase on disk (audited
  # note b).
  if ((BASH_VERSINFO[0] < 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] < 1))); then
    echo "restore: bash ${BASH_VERSION} predates 5.1, whose here-strings can spill to a temp file; refusing to pass the passphrase" >&2
    exit 1
  fi
  passphrase_args=(--pinentry-mode loopback --passphrase-fd 3)
fi
start=$(date +%s)
gpg --batch --yes --quiet --decrypt "${passphrase_args[@]}" "$backup" 3<<<"${GPG_PASSPHRASE:-}" \
  | pg_restore --dbname "$database" --no-owner --exit-on-error --single-transaction

took=$(( $(date +%s) - start ))
echo "restore: $backup -> $database in ${took}s"
echo "restore: rr_restore_pending stamped; next: verify-store, replay the moderation delta,"
echo "restore: and only then point traffic here (see docs/BACKUP-RESTORE.md §4)"
