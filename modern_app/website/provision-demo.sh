#!/usr/bin/env bash
# Provision the disposable RR-20 demo database from the legacy synthetic snapshot.
#
# Recreates the demo database from scratch every run: restore the approved dump,
# apply the RR-8 store schema and the demo tables, convert the legacy rows into
# RR-8 storage (latest review per duplicated contributor/recruiter pair), seed
# demo display names, and protect the single owner-moderator identity.
#
# RR-22 runs its own isolated PostgreSQL cluster on port 5433 so it never touches
# a shared server or another workspace's 5432. Only for the disposable in-orb
# demo database; never point RR20_DEMO_ADMIN_URL at a shared or production server.
#
# Usage (from modern_app/):
#   website/provision-demo.sh
# Environment:
#   RR20_DUMP             path to the approved dump (default .amp/in/orb-backup/rr-rich-synthetic-20261129.dump)
#   RR20_DEMO_DB          database name (default rr20_demo)
#   RR20_DEMO_PORT        PostgreSQL port of the demo cluster (default 5433)
#   RR20_DEMO_ADMIN_URL   admin connection URL for drop/create (default local postgres on RR20_DEMO_PORT)
set -euo pipefail
cd "$(dirname "$0")/.."

expected_sha=9d0a4efc315ef867f17d66197d9e6579afc85f2c443e0c587f055f7afd09231f
dump=${RR20_DUMP:-../.amp/in/orb-backup/rr-rich-synthetic-20261129.dump}
db=${RR20_DEMO_DB:-rr20_demo}
port=${RR20_DEMO_PORT:-5433}
admin=${RR20_DEMO_ADMIN_URL:-postgres://postgres:postgres@localhost:$port/postgres}
target="${admin%/*}/$db"

# RR-36: this drops $db, so check the target before anything else. The name must be
# an rr20_ demo database (also keeps it a plain identifier in the DROP below), and an
# existing database is dropped only when it carries this snapshot's conversion
# marker, i.e. a previous run of this script made it. Anything else is refused.
if [[ ! "$db" =~ ^rr20_[a-z0-9_]+$ ]]; then
  echo "provision-demo: refusing database name '$db'; it must match rr20_[a-z0-9_]+" >&2; exit 1
fi
exists=$(psql "$admin" -X -tAc "SELECT 1 FROM pg_database WHERE datname = '$db'")
if [ "$exists" = "1" ]; then
  marker=""
  if [ -n "$(psql "$target" -X -tAc "SELECT to_regclass('public.rr8_conversion')")" ]; then
    marker=$(psql "$target" -X -tAc "SELECT source_sha256 FROM public.rr8_conversion LIMIT 1")
  fi
  if [ "$marker" != "$expected_sha" ]; then
    echo "provision-demo: $db exists without this snapshot's conversion marker; refusing to drop it" >&2; exit 1
  fi
fi

if [ ! -f "$dump" ]; then echo "dump not found: $dump" >&2; exit 1; fi
actual_sha=$(sha256sum "$dump" | cut -d' ' -f1)
if [ "$actual_sha" != "$expected_sha" ]; then
  echo "dump SHA-256 $actual_sha does not match the approved snapshot $expected_sha" >&2
  exit 1
fi
echo "== restoring $dump into $db on port $port =="
psql "$admin" -X -v ON_ERROR_STOP=1 -qc "DROP DATABASE IF EXISTS $db"
psql "$admin" -X -v ON_ERROR_STOP=1 -qc "CREATE DATABASE $db"
pg_restore --no-owner --no-privileges -d "$target" "$dump"

echo "== applying RR-8 store schema and demo tables =="
psql "$target" -X -v ON_ERROR_STOP=1 -q -f reviews/schema.sql
psql "$target" -X -v ON_ERROR_STOP=1 -q -f website/demo-schema.sql
# RR-9: private feedback, correction and takedown intake tables (demo-only, never public).
psql "$target" -X -v ON_ERROR_STOP=1 -q -f website/rr9-schema.sql

echo "== converting legacy rows into RR-8 storage (source $actual_sha) =="
sed "s/__SOURCE_SHA256__/$actual_sha/" reviews/convert.sql | \
  psql "$target" -X -1 -v ON_ERROR_STOP=1 -q -f -

echo "== seeding demo display names and protecting the owner moderator =="
# RR-22: exactly one moderator exists — the configured owner identity. Any stray
# moderator role from the legacy data is demoted before the marker is written,
# and the account picker can never offer it. The owner signs in with the token
# from RR20_DEMO_MODERATOR_TOKEN, never through public sign-up or the picker.
# RR-10 item 1: every seeded persona is marked fixture, so the account picker lists
# only the fixture — accounts created through the sign-up UI are never offered.
psql "$target" -X -v ON_ERROR_STOP=1 -q <<'SQL'
UPDATE users SET role = 'candidate'
WHERE role = 'moderator' AND id <> (SELECT min(id) FROM users WHERE role = 'moderator');
INSERT INTO rr20_demo_owner_moderator (user_id)
SELECT min(id) FROM users WHERE role = 'moderator'
HAVING min(id) IS NOT NULL
ON CONFLICT (user_id) DO NOTHING;
INSERT INTO rr20_demo_profiles (user_id, display_name, fixture)
SELECT id, 'Demo Moderator', true FROM users WHERE role = 'moderator';
INSERT INTO rr20_demo_profiles (user_id, display_name, fixture)
SELECT id, 'Seed Reviewer ' || lpad(row_number() OVER (ORDER BY id)::text, 2, '0'), true
FROM users WHERE role = 'candidate'
ON CONFLICT (user_id) DO NOTHING;
SQL

echo "== RR-10 item 3: dimension-coverage supplement for F7BCFF75 (Cornelius Welch) =="
# Six fixture personas with one approved review each, all five categories, varied
# dates/ratings/outcomes — brings the demo profile's every dimension over the
# five-distinct-contributor threshold without touching converted legacy rows.
psql "$target" -X -1 -v ON_ERROR_STOP=1 -q -f website/seed-supplement.sql

echo "== conversion marker =="
psql "$target" -X -c "SELECT * FROM rr8_conversion"
echo "== owner moderator (marker + role) =="
psql "$target" -X -c "SELECT m.user_id, u.role FROM rr20_demo_owner_moderator m JOIN users u ON u.id = m.user_id"
echo "== fixture personas =="
psql "$target" -X -c "SELECT count(*) AS fixture_personas FROM rr20_demo_profiles WHERE fixture"
echo "== F7BCFF75 dimensions over the threshold =="
psql "$target" -X -c "SELECT m.dimension, count(DISTINCT s.contributor_id) AS contributors FROM rr8_metrics m JOIN rr8_reviews r ON r.id = m.review_id JOIN rr8_slots s ON s.id = r.slot_id WHERE s.recruiter_id = (SELECT id FROM recruiters WHERE public_slug = 'F7BCFF75') AND r.status = 'approved' GROUP BY m.dimension ORDER BY m.dimension"
echo "== store counts =="
psql "$target" -X -c \
  "SELECT (SELECT count(*) FROM rr8_slots) AS slots, (SELECT count(*) FROM rr8_reviews) AS reviews, (SELECT count(*) FROM rr8_metrics) AS metrics"
echo "== recruiters by distinct approved contributors (threshold 5) =="
psql "$target" -X -c \
  "SELECT count(*) FILTER (WHERE n >= 5) AS at_or_above, count(*) FILTER (WHERE n = 4) AS at_four, count(*) AS total FROM (SELECT s.recruiter_id, count(*) AS n FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id WHERE r.status = 'approved' AND s.recruiter_id IS NOT NULL GROUP BY s.recruiter_id) t"
echo "== provisioned $db =="
