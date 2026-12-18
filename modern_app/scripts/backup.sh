#!/usr/bin/env bash
# RR-11 encrypted backup: pg_dump streamed through gpg so the plaintext dump never
# touches disk, plus a sha256 sidecar for integrity. Fail-closed: refuses to
# overwrite an existing backup, verifies pg_dump, gpg and the recipient key before
# starting, and (pipefail) treats a failure on either side of the pipe as a failed
# backup. Schedule, retention and key custody for real hosting are proposals in
# docs/BACKUP-RESTORE.md (owner approval required).
#
# Usage:
#   DATABASE_URL=<database> GPG_RECIPIENT=<fingerprint or uid> [GNUPGHOME=<dir>] \
#     scripts/backup.sh /path/to/backup.gpg
#
# The script prints the UTC timestamp captured before the dump started; pass it as
# --since to scripts/capture-moderation-log.ts for the post-backup delta. A
# mutation that lands between that timestamp and the dump's snapshot is captured
# AND already inside the backup, and replaying it is idempotent, so earlier is safe.
set -euo pipefail

output=${1:?usage: backup.sh <output.gpg> (requires DATABASE_URL and GPG_RECIPIENT; optional GNUPGHOME)}
: "${DATABASE_URL:?DATABASE_URL must point at the database to back up}"
: "${GPG_RECIPIENT:?GPG_RECIPIENT must name the backup key (fingerprint or uid)}"

command -v pg_dump >/dev/null || { echo "backup: pg_dump not found" >&2; exit 1; }
command -v gpg >/dev/null || { echo "backup: gpg not found" >&2; exit 1; }
if [ -e "$output" ]; then
  echo "backup: refusing to overwrite existing file $output" >&2
  exit 1
fi
gpg --batch --list-keys "$GPG_RECIPIENT" >/dev/null 2>&1 \
  || { echo "backup: recipient key $GPG_RECIPIENT not found in the keyring" >&2; exit 1; }

started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
database=$(psql "$DATABASE_URL" -tAc 'SELECT current_database()')
pg_dump --format=custom --no-owner "$DATABASE_URL" \
  | gpg --batch --yes --trust-model always --encrypt --recipient "$GPG_RECIPIENT" > "$output"
if [ ! -s "$output" ]; then
  echo "backup: the encrypted file is empty; the dump failed" >&2
  rm -f "$output"
  exit 1
fi
sha256sum "$output" > "${output}.sha256"
finished_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)

echo "backup: $database -> $output (started $started_at, finished $finished_at)"
echo "backup: sha256 sidecar ${output}.sha256"
echo "backup: next, capture the post-backup moderation delta with:"
echo "  DATABASE_URL=$DATABASE_URL npx tsx scripts/capture-moderation-log.ts --since $started_at --out delta.json"
