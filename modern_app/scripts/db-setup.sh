#!/usr/bin/env bash
# Load db/schema.sql into $DATABASE_URL if it has no tables yet; with --seed, also load
# db/seed.sql (which skips itself when data exists). Safe to run repeatedly. The
# connection URL is never passed as a process argument (it can carry a password):
# pg-url-env.sh decomposes it into the libpq environment variables psql reads.
set -euo pipefail

cd "$(dirname "$0")/.."
: "${DATABASE_URL:?DATABASE_URL must be set}"
command -v node >/dev/null || { echo "db-setup: node not found (pg-url-env.sh needs it to parse DATABASE_URL)" >&2; exit 1; }

pg_env=$(scripts/pg-url-env.sh db-setup)
eval "$pg_env"

psql_q() { psql -d "$database" -v ON_ERROR_STOP=1 -qAt "$@"; }

if [[ "$(psql_q -c "SELECT to_regclass('public.recruiters') IS NOT NULL")" == "t" ]]; then
  echo "schema already present"
else
  psql_q -f db/schema.sql
  echo "schema loaded"
fi

if [[ "${1:-}" == "--seed" ]]; then
  psql_q -f db/seed.sql
  echo "seed applied"
fi

# The test marker (RR-33 Tests 3A): the test suite refuses to drop or truncate
# anything in a database that does not carry it, and this is the only writer —
# guarded on the connected database's own name, so a URL typo or a proxy can
# never put a test marker on a database nobody provisioned as a test database.
if [[ "$(psql_q -c "SELECT right(current_database(), 5) = '_test'")" == "t" ]]; then
  psql_q -c "CREATE TABLE IF NOT EXISTS rr_test_marker (marker text PRIMARY KEY)"
  psql_q -c "INSERT INTO rr_test_marker (marker) VALUES ('rr-test-database') ON CONFLICT (marker) DO NOTHING"
  echo "test marker recorded on $(psql_q -c 'SELECT current_database()')"
fi
