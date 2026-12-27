#!/usr/bin/env bash
# Provision the disposable database for the Playwright browser journey (RR-33
# Tests 3A item 5). The journey drives the real UI against real data: the
# committed preview snapshot (the same one preview-seed.mjs applies on every
# hosted preview boot), taken to the migration head, plus the deterministic
# RR-31 fixture that carries the "Seed Reviewer 02" persona the journey signs
# in as. Verified against the snapshot once (see docs/BACKUP-RESTORE.md for the
# operator sequence this mirrors):
#
#   1. drop and recreate rr20_journey_test (always disposable, by name)
#   2. preview-seed.mjs            — applies the snapshot; the fixture step
#                                    skips, the snapshot predates 0002-0008
#   3. migrate.mjs --baseline     — records 0001, refuses at 0002 (expected;
#                                    the only accepted failure)
#   4. migrate.mjs                — applies 0002-0008 for real
#   5. preview-seed.mjs again     — fixture applies now that the store is at head
#
# The journey database is its own fixed name: this script never reads
# DATABASE_URL, so no environment variable can select a different database.
# Only the cluster can move, and only through the standard libpq variables
# (PGHOST, PGPORT, PGUSER, PGPASSWORD), never the command line — the same rule
# the other database scripts follow (pg-url-env.sh), so the password stays out
# of argv. The playwright webServer builds its DATABASE_URL from the same
# variables (playwright.config.ts), so the server and this script always land
# on the same cluster.
#
# Local run (from modern_app/):  npm run journey:db
# CI (modern-app.yml journey job) runs it against the postgres service.
set -euo pipefail

cd "$(dirname "$0")/.."
command -v psql >/dev/null || { echo "journey-db: psql not found (install postgresql-client)" >&2; exit 1; }
command -v createdb >/dev/null || { echo "journey-db: createdb not found (install postgresql-client)" >&2; exit 1; }
command -v node >/dev/null || { echo "journey-db: node not found" >&2; exit 1; }

JOURNEY_DB=rr20_journey_test
: "${PGHOST:=localhost}" "${PGPORT:=5432}" "${PGUSER:=postgres}" "${PGPASSWORD:=postgres}"
export PGHOST PGPORT PGUSER PGPASSWORD
# psql talks to the maintenance database for the drop/create; everything else
# targets $JOURNEY_DB by name only.
PSQL="psql -d postgres -v ON_ERROR_STOP=1 -qAt"

echo "journey-db: recreating $JOURNEY_DB on ${PGHOST}:${PGPORT}"
$PSQL -c "DROP DATABASE IF EXISTS $JOURNEY_DB"
createdb "$JOURNEY_DB"

# Everything below runs against the journey database only, through the driver
# that the seed and migration scripts already own (no URL on any command line:
# the connection is a process environment variable).
export DATABASE_URL="postgres://${PGUSER}:${PGPASSWORD}@${PGHOST}:${PGPORT}/${JOURNEY_DB}"

echo "journey-db: applying the preview snapshot"
node website/seed/preview-seed.mjs

echo "journey-db: baselining the migration ledger"
# The committed snapshot predates migrations 0002-0008, so --baseline records
# 0001 and then refuses at 0002 — the documented, expected refusal (the plain
# migrate below applies the rest). Any other failure is a real one.
baseline_status=0
baseline_out=$(node scripts/migrate.mjs --baseline 2>&1) || baseline_status=$?
echo "$baseline_out"
if [[ $baseline_status -ne 0 && "$baseline_out" != *"baseline refuses to record 0002-"* ]]; then
  echo "journey-db: unexpected migrate --baseline failure" >&2
  exit 1
fi

echo "journey-db: applying migrations to head"
node scripts/migrate.mjs

echo "journey-db: applying the deterministic fixture"
node website/seed/preview-seed.mjs

# The journey's premises, checked up front so a provisioning drift fails here
# with a clear message instead of inside the browser as a confusing UI
# mismatch: the fixture personas exist, and the journey's recruiter starts
# below the five-distinct-approved threshold (four approved contributors —
# the journey's submission becomes the fifth).
personas=$($PSQL -d "$JOURNEY_DB" -c "SELECT count(*)::int FROM rr20_demo_profiles WHERE fixture")
approved=$($PSQL -d "$JOURNEY_DB" -c "SELECT count(DISTINCT s.contributor_id)::int
  FROM rr8_slots s JOIN rr8_reviews r ON r.id = s.current_review_id
  WHERE s.recruiter_id = (SELECT id FROM recruiters WHERE public_slug = '2F684B7B')
    AND r.status = 'approved' AND s.contributor_id NOT IN
      (SELECT user_id FROM rr8_quarantines WHERE lifted_at IS NULL)")
if [[ "$personas" -lt 1 || "$approved" -ne 4 ]]; then
  echo "journey-db: unexpected seed state ($personas fixture personas, $approved approved contributors on 2F684B7B)" >&2
  exit 1
fi
echo "journey-db: ready ($personas fixture personas, 4 approved contributors on the journey's recruiter)"
