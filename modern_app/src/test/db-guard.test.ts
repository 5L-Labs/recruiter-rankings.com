// The gate's own contract (RR-33 Tests 3A), proven on disposable probe
// databases — never rr_test itself, which the suite shares. Every refusal must
// throw before a single DROP or TRUNCATE executes, so the probe's sentinel rows
// and schema survive untouched; the suite's own marked rr_test passes.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { pool, resetDb } from './db';
import {
  TEST_MARKER_SQL, TEST_MARKER_TABLE, TEST_MARKER_VALUE,
  assertTestDatabaseUrl, dropTestTables, guardAdminDdl, guardDestructiveSetup, isTestDatabaseName,
} from './db-guard';
import { endPoolFully } from './pool-drain';

const run = promisify(execFile);
const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const vitest = join(appRoot, 'node_modules', 'vitest', 'vitest.mjs');
const testUrl = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rr_test');
const admin = new URL(testUrl);
admin.pathname = '/postgres';
const probeUrl = (name: string) => {
  const url = new URL(testUrl);
  url.pathname = `/${name}`;
  return url.toString();
};

// The rows and tables a destructive setup would destroy: users for resetDb's
// TRUNCATE, rr8_slots for dropTestTables' DROP. A refusal that executed even
// one statement first would lose them.
const SENTINEL = `
CREATE TABLE users (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email_hmac text NOT NULL);
INSERT INTO users (email_hmac) VALUES ('sentinel-keep-me');
CREATE TABLE rr8_slots (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
INSERT INTO rr8_slots VALUES (DEFAULT);`;

let adminClient: pg.Client;
const probes: { name: string; pool: pg.Pool }[] = [];

async function createdb(name: string) {
  await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await adminClient.query(`CREATE DATABASE ${name}`);
  // idleTimeoutMillis: 0 keeps every client countable for endPoolFully (pool-drain.ts).
  const probe = new pg.Pool({ connectionString: probeUrl(name), idleTimeoutMillis: 0 });
  probes.push({ name, pool: probe });
  return probe;
}

async function expectRefusal(probe: pg.Pool, message: RegExp) {
  await expect(resetDb(probe)).rejects.toThrow(message);
  await expect(dropTestTables(probe)).rejects.toThrow(message);
  // Nothing ran: both sentinel rows survive and both tables still exist.
  expect((await probe.query('SELECT count(*)::int AS n FROM users')).rows[0].n).toBe(1);
  expect((await probe.query('SELECT count(*)::int AS n FROM rr8_slots')).rows[0].n).toBe(1);
  expect((await probe.query('SELECT to_regclass($1) AS t', ['public.rr8_slots'])).rows[0].t).toBeTruthy();
  expect((await probe.query('SELECT to_regclass($1) AS t', ['public.users'])).rows[0].t).toBeTruthy();
}

beforeAll(async () => {
  // This file administers whole databases too (the probes below), so its own
  // admin DDL passes the same gate it tests: the cluster is authorized through
  // the suite's marked test database before the first probe is created.
  await guardAdminDdl(testUrl.toString());
  adminClient = new pg.Client({ connectionString: admin.toString() });
  await adminClient.connect();
});

afterAll(async () => {
  // Drain before the FORCE drops below: a bare pool.end() resolves before the
  // probe sockets have closed, and a drop would kill a still-live backend
  // whose FATAL 57P01 comes back as an uncaught pool error (PR #91 CI run
  // 51944042200: every test passed, the runner still exited 1).
  for (const { pool: probe } of probes) await endPoolFully(probe);
  // adminClient exists only if beforeAll passed the gate, so a refusal leaves
  // the cluster untouched instead of throwing on the way out.
  if (adminClient) {
    for (const { name } of probes) await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await adminClient.end();
  }
});

describe('the test-database URL assertion', () => {
  it('accepts a *_test URL with and without query params, refuses everything else', () => {
    expect(assertTestDatabaseUrl('postgres://u:p@h:5432/rr_test')).toBe('postgres://u:p@h:5432/rr_test');
    expect(assertTestDatabaseUrl('postgres://u:p@h:5432/rr_test?sslmode=require')).toBeTruthy();
    expect(() => assertTestDatabaseUrl('postgres://u:p@h:5432/rr_dev')).toThrow(/must point at a \*_test database/);
    expect(() => assertTestDatabaseUrl('postgres://u:p@h:5432/rr_testing')).toThrow(/must point at/);
    expect(() => assertTestDatabaseUrl(undefined)).toThrow(/must point at/);
  });

  it('recognizes names by suffix only', () => {
    expect(isTestDatabaseName('rr_test')).toBe(true);
    expect(isTestDatabaseName('db_test')).toBe(true);
    expect(isTestDatabaseName('rr_test_v2_test')).toBe(true);
    expect(isTestDatabaseName('test')).toBe(false);
    expect(isTestDatabaseName('rr_test_v2')).toBe(false);
    expect(isTestDatabaseName('production')).toBe(false);
  });
});

describe('the destructive-setup gate', () => {
  it('refuses a database whose name does not end in _test, marker or not', async () => {
    const probe = await createdb(`rr_gate_wrong_name_${process.pid}`);
    await probe.query(SENTINEL);
    // Even the real marker must not open a database nobody provisioned as a test
    // database — db-setup.sh itself refuses to write one here.
    await probe.query(TEST_MARKER_SQL);
    await expectRefusal(probe, /does not end in "_test"/);
  });

  it('refuses a *_test database without the marker, leaving rows and schema untouched', async () => {
    const probe = await createdb(`rr_gate_no_marker_${process.pid}_test`);
    await probe.query(SENTINEL);
    await expectRefusal(probe, new RegExp(`no ${TEST_MARKER_TABLE} table`));
  });

  it('refuses a *_test database whose marker holds a foreign row', async () => {
    const probe = await createdb(`rr_gate_bad_marker_${process.pid}_test`);
    await probe.query(SENTINEL);
    await probe.query(`CREATE TABLE ${TEST_MARKER_TABLE} (marker text PRIMARY KEY)`);
    await probe.query(`INSERT INTO ${TEST_MARKER_TABLE} (marker) VALUES ('not-the-test-marker')`);
    await expectRefusal(probe, /without the expected "rr-test-database" row/);
  });

  it('opens for the suite database: right name, right marker', async () => {
    await expect(guardDestructiveSetup(pool)).resolves.toBeUndefined();
  });

  it('keeps db-setup.sh, the only marker writer, aligned with this gate', async () => {
    const script = await readFile(new URL('../../scripts/db-setup.sh', import.meta.url), 'utf8');
    expect(script).toContain(`CREATE TABLE IF NOT EXISTS ${TEST_MARKER_TABLE} (marker text PRIMARY KEY)`);
    expect(script).toContain(`'${TEST_MARKER_VALUE}'`);
    expect(script).toContain("right(current_database(), 5) = '_test'");
  });
});

describe('admin-DDL gating (the scripts tests)', () => {
  it('guardAdminDdl passes the suite database and refuses an unmarked *_test URL', async () => {
    await expect(guardAdminDdl(testUrl.toString())).resolves.toBeUndefined();
    const name = `rr_gate_admin_${process.pid}_test`;
    await createdb(name); // created without the marker: not a provisioned test database
    await expect(guardAdminDdl(probeUrl(name))).rejects.toThrow(new RegExp(`no ${TEST_MARKER_TABLE} table`));
  });

  it('makes replay-moderation-log.test.ts refuse before it drops any database', async () => {
    // The audited blocker, end to end. That file's beforeAll used to run
    // DROP DATABASE rr_restore_test before its first gate check, so a stray
    // DATABASE_URL destroyed a pre-existing rr_restore_test and only then
    // refused. Run the real file as a child process against an unmarked probe
    // database with a sentinel rr_restore_test already on the cluster: the
    // gate must refuse in beforeAll, and the sentinel must survive with its
    // rows intact — not a fresh, empty recreate.
    const name = `rr_gate_replay_${process.pid}_test`;
    await createdb(name);
    await adminClient.query('CREATE DATABASE rr_restore_test');
    const sentinel = new pg.Client({ connectionString: probeUrl('rr_restore_test') });
    await sentinel.connect();
    try {
      await sentinel.query(`CREATE TABLE keep (value text PRIMARY KEY);
        INSERT INTO keep VALUES ('pre-existing restore target')`);
      const cluster = () => adminClient
        .query(`SELECT datname FROM pg_database WHERE datname LIKE 'rr%' ORDER BY 1`)
        .then(result => result.rows.map(row => String(row.datname)));
      const before = await cluster();
      const failure = await run(process.execPath, [vitest, 'run', 'scripts/replay-moderation-log.test.ts'], {
        cwd: appRoot,
        timeout: 120_000,
        env: { ...process.env, TEST_DATABASE_URL: probeUrl(name), DATABASE_URL: probeUrl(name) },
      }).catch(error => error);
      const output = `${failure.stderr}${failure.stdout}`.replace(/\s+/g, ' ');
      expect(failure.code, output).toBe(1);
      // The refusal names the probe database, proving the child gated the URL
      // it was given and not the suite's own rr_test.
      expect(output).toContain(`the database "${name}" carries no test marker`);
      // Nothing ran: the sentinel keeps its rows and the cluster neither lost
      // nor gained a database.
      expect((await sentinel.query('SELECT count(*)::int AS n FROM keep')).rows[0].n).toBe(1);
      expect(await cluster()).toEqual(before);
    } finally {
      await sentinel.end();
      await adminClient.query('DROP DATABASE IF EXISTS rr_restore_test WITH (FORCE)');
    }
  }, 240_000);
});
