#!/usr/bin/env bash
# Provision the disposable RR-20 demo database from the legacy synthetic snapshot.
#
# Recreates the demo database from scratch every run: restore the approved dump,
# apply the RR-8 store schema and the demo tables, convert the legacy rows into
# RR-8 storage (latest review per duplicated contributor/recruiter pair), and
# seed demo display names. Only for the disposable in-orb demo database; never
# point RR20_DEMO_ADMIN_URL at a shared or production server.
#
# Usage (from modern_app/):
#   rr20-demo/provision-demo.sh
# Environment:
#   RR20_DUMP             path to the approved dump (default .amp/in/orb-backup/rr-rich-synthetic-20261129.dump)
#   RR20_DEMO_DB          database name (default rr20_demo)
#   RR20_DEMO_ADMIN_URL   admin connection URL for drop/create (default local postgres)
set -euo pipefail
cd "$(dirname "$0")/.."

expected_sha=9d0a4efc315ef867f17d66197d9e6579afc85f2c443e0c587f055f7afd09231f
dump=${RR20_DUMP:-../.amp/in/orb-backup/rr-rich-synthetic-20261129.dump}
db=${RR20_DEMO_DB:-rr20_demo}
admin=${RR20_DEMO_ADMIN_URL:-postgres://postgres:postgres@localhost:5432/postgres}

if [ ! -f "$dump" ]; then echo "dump not found: $dump" >&2; exit 1; fi
actual_sha=$(sha256sum "$dump" | cut -d' ' -f1)
if [ "$actual_sha" != "$expected_sha" ]; then
  echo "dump SHA-256 $actual_sha does not match the approved snapshot $expected_sha" >&2
  exit 1
fi
echo "== restoring $dump into $db =="
psql "$admin" -X -v ON_ERROR_STOP=1 -qc "DROP DATABASE IF EXISTS $db"
psql "$admin" -X -v ON_ERROR_STOP=1 -qc "CREATE DATABASE $db"
pg_restore --no-owner --no-privileges -d "postgres://postgres:postgres@localhost:5432/$db" "$dump"

echo "== applying RR-8 store schema and demo tables =="
psql "postgres://postgres:postgres@localhost:5432/$db" -X -v ON_ERROR_STOP=1 -q -f rr8/schema.sql
psql "postgres://postgres:postgres@localhost:5432/$db" -X -v ON_ERROR_STOP=1 -q -f rr20-demo/demo-schema.sql

echo "== converting legacy rows into RR-8 storage (source $actual_sha) =="
sed "s/__SOURCE_SHA256__/$actual_sha/" rr8/convert.sql | \
  psql "postgres://postgres:postgres@localhost:5432/$db" -X -1 -v ON_ERROR_STOP=1 -q -f -

echo "== seeding demo display names =="
psql "postgres://postgres:postgres@localhost:5432/$db" -X -v ON_ERROR_STOP=1 -q <<'SQL'
INSERT INTO rr20_demo_profiles (user_id, display_name)
SELECT id, 'Demo Moderator' FROM users WHERE role = 'moderator';
INSERT INTO rr20_demo_profiles (user_id, display_name)
SELECT id, 'Seed Reviewer ' || lpad(row_number() OVER (ORDER BY id)::text, 2, '0')
FROM users WHERE role = 'candidate';
SQL

echo "== conversion marker =="
psql "postgres://postgres:postgres@localhost:5432/$db" -X -c "SELECT * FROM rr8_conversion"
echo "== store counts =="
psql "postgres://postgres:postgres@localhost:5432/$db" -X -c \
  "SELECT (SELECT count(*) FROM rr8_slots) AS slots, (SELECT count(*) FROM rr8_reviews) AS reviews, (SELECT count(*) FROM rr8_metrics) AS metrics"
echo "== recruiters by distinct approved contributors (threshold 5) =="
psql "postgres://postgres:postgres@localhost:5432/$db" -X -c \
  "SELECT count(*) FILTER (WHERE n >= 5) AS at_or_above, count(*) FILTER (WHERE n = 4) AS at_four, count(*) AS total FROM (SELECT s.recruiter_id, count(*) AS n FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id WHERE r.status = 'approved' AND s.recruiter_id IS NOT NULL GROUP BY s.recruiter_id) t"
echo "== provisioned $db =="
