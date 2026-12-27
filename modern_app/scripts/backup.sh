#!/usr/bin/env bash
# RR-11 encrypted backup: pg_dump streamed through gpg so the plaintext dump never
# touches disk, plus a sha256 sidecar for integrity. Fail-closed: refuses to
# overwrite an existing backup, verifies pg_dump, gpg and the recipient key before
# starting, and (pipefail) treats a failure on either side of the pipe as a failed
# backup. The ciphertext is written to a temp file and only moved into place after
# the dump, the encryption and the sidecar all succeeded, so a failed backup never
# leaves a partial or sidecar-less file behind (restore.sh refuses a missing
# sidecar). Schedule, retention and key custody for real hosting are proposals in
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
# The sidecar records the backup's basename, so restore.sh can verify it from any
# working directory. DATABASE_URL is never echoed and never passed as a process
# argument (it can carry a password): pg-url-env.sh decomposes it into the libpq
# environment variables psql and pg_dump read, so the credentials are not
# visible to other local users in ps.
# rr_restore_pending is rehearsal tooling state for the database restore.sh is
# about to write, never store state, so backups do not carry it (or the fingerprint
# would too, and restore.sh stamps the fresh copy before pg_restore runs).
set -euo pipefail

output=${1:?usage: backup.sh <output.gpg> (requires DATABASE_URL and GPG_RECIPIENT; optional GNUPGHOME)}
: "${DATABASE_URL:?DATABASE_URL must point at the database to back up}"
: "${GPG_RECIPIENT:?GPG_RECIPIENT must name the backup key (fingerprint or uid)}"

command -v pg_dump >/dev/null || { echo "backup: pg_dump not found" >&2; exit 1; }
command -v gpg >/dev/null || { echo "backup: gpg not found" >&2; exit 1; }
command -v node >/dev/null || { echo "backup: node not found (pg-url-env.sh needs it to parse DATABASE_URL)" >&2; exit 1; }
if [ -e "$output" ] || [ -e "${output}.sha256" ]; then
  echo "backup: refusing to overwrite existing file $output (or its sidecar)" >&2
  exit 1
fi
gpg --batch --list-keys "$GPG_RECIPIENT" >/dev/null 2>&1 \
  || { echo "backup: recipient key $GPG_RECIPIENT not found in the keyring" >&2; exit 1; }

# The connection URL can carry a password, and any local user can read every
# process's arguments: the URL is never echoed, and never passed as a process
# argument either. pg-url-env.sh decomposes it into the libpq environment
# variables psql/pg_dump read (libpq does not expand a URI from PGDATABASE),
# and $database keeps the bare database name — not a secret, and already
# printed in the log lines below — as the only connection hint on any command
# line.
pg_env=$("$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/pg-url-env.sh" backup)
eval "$pg_env"

started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
database=$(psql -d "$database" -tAc 'SELECT current_database()')

# Dump into a temp file next to the destination; the EXIT trap removes it on any
# failure path (failed dump, failed encryption, failed sidecar write).
tmp=$(mktemp "${output}.tmp.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
pg_dump --format=custom --no-owner --exclude-table=rr_restore_pending "$database" \
  | gpg --batch --yes --trust-model always --encrypt --recipient "$GPG_RECIPIENT" > "$tmp"
if [ ! -s "$tmp" ]; then
  echo "backup: the encrypted file is empty; the dump failed" >&2
  exit 1
fi
# Sidecar names the basename so sha256sum -c works after cd-ing into the backup's
# directory, whatever path backup.sh was invoked with.
sha=$(sha256sum -- "$tmp" | awk '{print $1}')
printf '%s  %s\n' "$sha" "$(basename -- "$output")" > "${output}.sha256"
mv -- "$tmp" "$output"
finished_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)

echo "backup: $database -> $output (started $started_at, finished $finished_at)"
echo "backup: sha256 sidecar ${output}.sha256"
echo "backup: next, capture the post-backup moderation delta with:"
echo "  DATABASE_URL=<same database> npx tsx scripts/capture-moderation-log.ts --since $started_at --out delta.json"
