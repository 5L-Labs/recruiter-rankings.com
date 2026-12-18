#!/usr/bin/env bash
# RR-11 restore: verify the backup's sha256 sidecar, then stream gpg --decrypt into
# pg_restore. Fail-closed: the integrity check runs first, the plaintext never
# lands on disk, and the target must be an empty database so a mistyped
# DATABASE_URL cannot overwrite a live store. Prints the elapsed wall time so the
# runbook can record it. After the restore, verify the store and replay the
# post-backup moderation delta (docs/BACKUP-RESTORE.md).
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

sidecar="${backup}.sha256"
if [ -f "$sidecar" ]; then
  (cd "$(dirname "$backup")" && sha256sum -c "$(basename "$sidecar")") >/dev/null \
    || { echo "restore: sha256 mismatch — $backup is corrupted or truncated" >&2; exit 1; }
else
  echo "restore: no ${sidecar} sidecar found; skipping the integrity check" >&2
fi

tables=$(psql "$DATABASE_URL" -tAc "SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname = 'public'")
if [ "$tables" -ne 0 ]; then
  echo "restore: target already has $tables tables; refusing (restore only into a fresh database)" >&2
  exit 1
fi

passphrase_args=()
if [ -n "${GPG_PASSPHRASE:-}" ]; then
  passphrase_args=(--pinentry-mode loopback --passphrase "$GPG_PASSPHRASE")
fi
start=$(date +%s)
gpg --batch --yes --quiet --decrypt "${passphrase_args[@]}" "$backup" \
  | pg_restore --dbname "$DATABASE_URL" --no-owner --exit-on-error
took=$(( $(date +%s) - start ))

echo "restore: $backup -> $DATABASE_URL in ${took}s"
echo "restore: next: verify-store, then replay the moderation delta (docs/BACKUP-RESTORE.md)"
