import pg from 'pg';

// The destructive-setup gate every test file passes through (RR-33 Tests 3A).
// The suite drops and truncates tables against whatever DATABASE_URL points at,
// so a stray URL is the one mistake that could destroy real data. The URL
// assertion (import time, in db.ts) is the first line of defense; this module
// adds the server-side second and third:
//   1. the database the server is actually connected to ends in "_test" —
//      not just the URL string, so a proxy or a misparsed URL cannot fool it;
//   2. the database carries a test marker (rr_test_marker), a table only
//      scripts/db-setup.sh writes — and only ever to a database whose name
//      ends in "_test". A database nobody provisioned as a test database
//      refuses every destructive setup even if it happens to be named *_test.
// Two helpers: guardDestructiveSetup is what resetDb and dropTestTables call,
// and those two are what every beforeAll/beforeEach uses, so no test can drop
// or truncate anything without passing the gate first. guardAdminDdl is the
// same gate for the scripts tests, whose setups create and drop whole
// databases: it authorizes the cluster through its test database before the
// caller's first admin statement runs.

// The database name suffix a test target must carry.
export const TEST_NAME_SUFFIX = '_test';
// The marker table and row scripts/db-setup.sh provisions on test databases.
export const TEST_MARKER_TABLE = 'rr_test_marker';
export const TEST_MARKER_VALUE = 'rr-test-database';
// One SQL statement (no trailing semicolon) that provisions the marker on a
// database already known to end in "_test". Kept next to the check so the two
// cannot drift apart; db-setup.sh runs it, and the marker tests prove it.
export const TEST_MARKER_SQL = `CREATE TABLE IF NOT EXISTS public.${TEST_MARKER_TABLE} (marker text PRIMARY KEY);
INSERT INTO public.${TEST_MARKER_TABLE} (marker) VALUES ('${TEST_MARKER_VALUE}') ON CONFLICT (marker) DO NOTHING`;

// Anything that can run queries: the shared pool, a dedicated pg.Client or a
// transaction client all fit. Method syntax keeps pg's overloaded `query`
// assignable under strict function types.
export interface TestExecutor {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

export function assertTestDatabaseUrl(url: string | undefined): string {
  if (!url || !new RegExp(`${TEST_NAME_SUFFIX}(\\?|$)`).test(url))
    throw new Error(`Tests drop and truncate tables; DATABASE_URL must point at a *${TEST_NAME_SUFFIX} database (got ${url ? `"${url}"` : 'nothing'}).`);
  return url;
}

export function isTestDatabaseName(name: string): boolean {
  return name.endsWith(TEST_NAME_SUFFIX);
}

// Refuse, with nothing executed first: the gate must throw before a single
// DROP or TRUNCATE runs, so the caller's data and schema stay untouched.
export async function guardDestructiveSetup(executor: TestExecutor): Promise<void> {
  const { rows } = await executor.query('SELECT current_database() AS name');
  const name = String(rows[0]?.name ?? '');
  if (!isTestDatabaseName(name))
    throw new Error(`Refusing destructive test setup: the connected database "${name}" does not end in "${TEST_NAME_SUFFIX}". Tests drop and truncate tables; point DATABASE_URL at a disposable *${TEST_NAME_SUFFIX} database.`);
  const marker = await executor.query('SELECT to_regclass($1) AS marker', [`public.${TEST_MARKER_TABLE}`]);
  if (!marker.rows[0]?.marker)
    throw new Error(`Refusing destructive test setup: the database "${name}" carries no test marker (no ${TEST_MARKER_TABLE} table). Record one by provisioning it as a test database: DATABASE_URL=<this database> bash scripts/db-setup.sh`);
  const row = await executor.query(`SELECT count(*)::int AS n FROM public.${TEST_MARKER_TABLE} WHERE marker = $1`, [TEST_MARKER_VALUE]);
  if (Number(row.rows[0]?.n ?? 0) < 1)
    throw new Error(`Refusing destructive test setup: the database "${name}" carries a ${TEST_MARKER_TABLE} table without the expected "${TEST_MARKER_VALUE}" row. Reprovision it: DATABASE_URL=<this database> bash scripts/db-setup.sh`);
}

// The gate for files that manage whole databases (the scripts tests). Admin
// DDL like CREATE/DROP DATABASE reaches everything on the cluster, not just
// the test database, so those files authorize the cluster through its test
// database before any of it runs: URL assert first, then the server-side name
// and marker checks on a dedicated connection. A stray DATABASE_URL refuses
// before the caller's first admin statement executes, so even a database the
// file would have dropped survives untouched. Callers that already hold the
// shared pool (replay-moderation-log.test.ts) gate it directly instead.
export async function guardAdminDdl(url: string): Promise<void> {
  assertTestDatabaseUrl(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await guardDestructiveSetup(client);
  } finally {
    await client.end();
  }
}

// The rr8 store tables every store test drops; the demo and rr9 tables are
// opt-in groups so each file keeps exactly the scope it had before the helper.
const RR8_STORE_TABLES = 'rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches, rr8_replies, rr8_reply_decisions, rr8_reply_tokens';
const DEMO_TABLES = 'rr20_demo_owner_moderator, rr20_demo_profiles';
const RR9_TABLES = 'rr9_intake_events, rr9_request_events, rr9_private_requests, rr9_cleanup_state';

export type DropGroups = {
  // The rr8 store tables; on by default. Pass false to drop only the named
  // extras (the marker-table tests manage rr8_conversion alone).
  base?: boolean;
  // The demo sign-in tables (website and seed tests).
  demo?: boolean;
  // The RR-9 intake tables (intake and cleanup tests).
  rr9?: boolean;
  // Anything else this file owns and recreates (rr8_conversion, scratch probes).
  extra?: readonly string[];
};

// The one destructive setup helper: gate first, then drop. Guarded drops are
// the point — an unauthorized database refuses before the DROP statement runs.
export async function dropTestTables(executor: TestExecutor, groups: DropGroups = {}): Promise<void> {
  await guardDestructiveSetup(executor);
  const groupsSql = [
    groups.base === false ? null : RR8_STORE_TABLES,
    groups.demo ? DEMO_TABLES : null,
    groups.rr9 ? RR9_TABLES : null,
    groups.extra?.length ? groups.extra.join(', ') : null,
  ].filter(Boolean).join(', ');
  if (groupsSql) await executor.query(`DROP TABLE IF EXISTS ${groupsSql} CASCADE`);
}
