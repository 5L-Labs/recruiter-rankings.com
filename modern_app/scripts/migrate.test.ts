// The migrate CLI is the committed artifact RR-11 delivers, so these tests drive it
// exactly as an operator does: a child process per command, asserting on the database
// state and the exit code. Each case gets its own disposable database (never rr_test,
// which the suite truncates; each name ends in _test, like everything else the suite
// provisions) and the same minimal "old snapshot" shape the deployed preview had
// before migrations existed. The cluster is authorized up front: beforeAll gates
// the test database (guardAdminDdl) before any database is dropped or created.
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import pg from 'pg';
import { assertTestDatabaseUrl, guardAdminDdl } from '../src/test/db-guard';

const run = promisify(execFile);
const script = join(dirname(fileURLToPath(import.meta.url)), 'migrate.mjs');
const testUrl = new URL(assertTestDatabaseUrl(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rr_test'));
const admin = new URL(testUrl);
admin.pathname = '/postgres';
const scratchUrl = (name: string) => {
  const url = new URL(testUrl);
  url.pathname = `/${name}`;
  return url.toString();
};

// The pre-migration shape: rr20_demo_profiles without the fixture column, seeded
// personas with a NULL clerk_user_id, one runtime sign-up with a clerk id. Migration
// 0002 creates rr8_replies against rr8_reviews(id); a database old enough to need
// migrations has the full review table, so the stub here is only the minimal shape
// the runner itself needs. The minimal profile_claims stands in for the legacy
// dump's table: migration 0005 only adds its identity_provider column. The minimal
// rr8_metrics carries one timeline_management row, the pre-RR-26 name that
// migration 0007 renames to expectation_management. The slot and review stubs carry
// the columns migration 0008 indexes, because the real old snapshot has the full
// store shape.
const OLD_SCHEMA = `
CREATE TABLE rr8_slots (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  current_review_id bigint);
CREATE TABLE rr8_reviews (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status text);
CREATE TABLE rr8_metrics (review_id bigint NOT NULL REFERENCES rr8_reviews(id),
  dimension text NOT NULL CHECK (dimension ~ '^[a-z_]+$'),
  score int NOT NULL CHECK (score BETWEEN 1 AND 5),
  PRIMARY KEY (review_id, dimension));
CREATE TABLE users (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clerk_user_id text UNIQUE, email_hmac text NOT NULL);
CREATE TABLE rr20_demo_profiles (user_id bigint PRIMARY KEY REFERENCES users(id),
  display_name text NOT NULL);
CREATE TABLE profile_claims (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
INSERT INTO rr8_reviews VALUES (DEFAULT);
INSERT INTO rr8_metrics (review_id, dimension, score) VALUES (1, 'timeline_management', 4);
INSERT INTO users (email_hmac) VALUES ('persona-1'), ('persona-2');
INSERT INTO rr20_demo_profiles (user_id, display_name) VALUES (1, 'Seed Reviewer 01'), (2, 'Seed Reviewer 02');
INSERT INTO users (clerk_user_id, email_hmac) VALUES ('demo-user_abc', 'runtime-2');
INSERT INTO rr20_demo_profiles (user_id, display_name) VALUES (3, 'Walkthrough Account');`;

let adminClient: pg.Client;
let tempDir: string;
const dbs: { name: string; url: string }[] = [];

async function createdb(name: string) {
  const url = scratchUrl(name);
  dbs.push({ name, url });
  await adminClient.query(`DROP DATABASE IF EXISTS ${name}`);
  await adminClient.query(`CREATE DATABASE ${name}`);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return { client, url };
}

async function migrate(url: string, ...args: string[]) {
  const { stdout } = await run(process.execPath, [script, ...args], {
    env: { ...process.env, DATABASE_URL: url },
  });
  return stdout.trim();
}

beforeAll(async () => {
  // The gate goes first (RR-33 Tests 3A): every case below drops and creates
  // whole databases on this cluster, so an unauthorized DATABASE_URL refuses
  // here, before any admin DDL runs, with the cluster untouched.
  await guardAdminDdl(testUrl.toString());
  adminClient = new pg.Client({ connectionString: admin.toString() });
  await adminClient.connect();
  tempDir = await mkdtemp(join(tmpdir(), 'rr11-migrations-'));
});

afterAll(async () => {
  // adminClient and tempDir exist only if beforeAll got past the gate, so a
  // refusal leaves the cluster and the filesystem untouched instead of throwing
  // on the way out.
  if (adminClient) {
    for (const { name } of dbs) await adminClient.query(`DROP DATABASE IF EXISTS ${name}`);
    await adminClient.end();
  }
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

it('refuses a database the RR stack does not own and leaves nothing behind', async () => {
  const { client, url } = await createdb(`rr_migrate_guard_${process.pid}_test`);
  try {
    const failure = await run(process.execPath, [script], { env: { ...process.env, DATABASE_URL: url } })
      .catch(error => error);
    expect(failure.code).toBe(1);
    expect(failure.stderr).toContain('refusing to migrate');
    const leftovers = await client.query(`SELECT to_regclass('public.rr_schema_migrations') AS ledger`);
    expect(leftovers.rows[0].ledger).toBeNull();
  } finally {
    await client.end();
  }
});

it('migrates the deployed preview shape forward: fixture column, flag, ledger, idempotence', async () => {
  const { client, url } = await createdb(`rr_migrate_apply_${process.pid}_test`);
  try {
    await client.query(OLD_SCHEMA);
    expect(await migrate(url)).toBe('migrate: applied 8, already applied 0');
    const column = await client.query(`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'rr20_demo_profiles' AND column_name = 'fixture'`);
    expect(column.rowCount).toBe(1);
    const flags = await client.query('SELECT user_id::int, fixture FROM rr20_demo_profiles ORDER BY user_id');
    expect(flags.rows).toEqual([
      { user_id: 1, fixture: true }, { user_id: 2, fixture: true }, { user_id: 3, fixture: false },
    ]);
    const replies = await client.query(`SELECT to_regclass('public.rr8_replies') IS NOT NULL AS replies,
      to_regclass('public.rr8_reply_decisions') IS NOT NULL AS decisions`);
    expect(replies.rows[0]).toEqual({ replies: true, decisions: true });
    // 0003 swapped free-text bodies for the fixed kind, 0004 added the reply tokens,
    // and 0005 added the claim identity provider.
    const kind = await client.query(`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'rr8_replies' AND column_name IN ('kind', 'body')`);
    expect(kind.rows).toEqual([{ column_name: 'kind' }]);
    expect((await client.query(`SELECT to_regclass('public.rr8_reply_tokens') IS NOT NULL AS tokens`)).rows[0].tokens).toBe(true);
    expect((await client.query(`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'profile_claims' AND column_name = 'identity_provider'`)).rowCount).toBe(1);
    // 0006 added the in-app cleanup throttle's state table (RR-23).
    expect((await client.query(`SELECT to_regclass('public.rr9_cleanup_state') IS NOT NULL AS cleanup_state`)).rows[0].cleanup_state).toBe(true);
    // 0007 renamed timeline_management to expectation_management in place.
    expect((await client.query('SELECT dimension, score FROM rr8_metrics')).rows)
      .toEqual([{ dimension: 'expectation_management', score: 4 }]);
    const ledger = await client.query('SELECT name FROM rr_schema_migrations');
    expect(ledger.rows).toEqual([
      { name: '0001-rr20-demo-profiles-fixture.sql' },
      { name: '0002-rr15-recruiter-replies.sql' },
      { name: '0003-rr15-reply-kind.sql' },
      { name: '0004-rr8-reply-tokens.sql' },
      { name: '0005-profile-claims-identity-provider.sql' },
      { name: '0006-rr23-cleanup-state.sql' },
      { name: '0007-rr26-expectation-management.sql' },
      { name: '0008-rr33-aggregate-indexes.sql' },
    ]);
    expect(await migrate(url)).toBe('migrate: applied 0, already applied 8');
    expect((await client.query('SELECT name FROM rr_schema_migrations')).rowCount).toBe(8);
  } finally {
    await client.end();
  }
});

it('refuses 0007 on a pre-RR-26 collision with a clear message, then recovers once resolved', async () => {
  // Before RR-26 the form accepted any dimension_* field and the store any
  // snake_case key, so a crafted post could already store expectation_management
  // beside timeline_management on one review. 0007 must refuse that with a clear
  // pre-check instead of dying on rr8_metrics_pkey, keep the ledger at 0006, and
  // let the operator resolve the collision (keeping the pre-existing old-key
  // score) before a plain re-run applies it.
  const { client, url } = await createdb(`rr_migrate_collision_${process.pid}_test`);
  try {
    await client.query(OLD_SCHEMA);
    // The crafted post: the new key beside the old one on review 1.
    await client.query(`INSERT INTO rr8_metrics (review_id, dimension, score) VALUES (1, 'expectation_management', 5)`);
    const failure = await run(process.execPath, [script], { env: { ...process.env, DATABASE_URL: url } }).catch(error => error);
    expect(failure.code).toBe(1);
    expect(String(failure.stderr)).toContain('0007-rr26-expectation-management.sql failed and rolled back');
    expect(String(failure.stderr)).toContain("already holds 1 row(s) with dimension = 'expectation_management'");
    // Fail-closed: 0007 applied nothing, the ledger stops at 0006, and both
    // rows are still there, untouched.
    expect((await client.query('SELECT name FROM rr_schema_migrations')).rows).toEqual([
      { name: '0001-rr20-demo-profiles-fixture.sql' },
      { name: '0002-rr15-recruiter-replies.sql' },
      { name: '0003-rr15-reply-kind.sql' },
      { name: '0004-rr8-reply-tokens.sql' },
      { name: '0005-profile-claims-identity-provider.sql' },
      { name: '0006-rr23-cleanup-state.sql' },
    ]);
    expect((await client.query('SELECT dimension, score FROM rr8_metrics WHERE review_id = 1 ORDER BY dimension')).rows)
      .toEqual([{ dimension: 'expectation_management', score: 5 }, { dimension: 'timeline_management', score: 4 }]);
    // The operator resolves the collision — the old-key score is the one to
    // keep — and re-runs: 0007 then applies and renames it in place.
    await client.query(`DELETE FROM rr8_metrics WHERE dimension = 'expectation_management'`);
    expect(await migrate(url)).toBe('migrate: applied 2, already applied 6');
    expect((await client.query('SELECT dimension, score FROM rr8_metrics')).rows)
      .toEqual([{ dimension: 'expectation_management', score: 4 }]);
  } finally {
    await client.end();
  }
});

it('records a current-shape database as baseline without executing anything', async () => {
  const { client, url } = await createdb(`rr_migrate_baseline_${process.pid}_test`);
  try {
    await client.query(OLD_SCHEMA);
    await client.query('ALTER TABLE rr20_demo_profiles ADD COLUMN fixture boolean NOT NULL DEFAULT false');
    // The current snapshot also carries the reply tables migrations 0002-0004 add and
    // the claim provider column 0005 adds; minimal stubs stand in for them because
    // the verify lines check exactly that they exist (0003's checks the kind column
    // replaced body).
    await client.query('CREATE TABLE rr8_replies (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, kind text NOT NULL)');
    await client.query('CREATE TABLE rr8_reply_decisions (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY)');
    await client.query('CREATE TABLE rr8_reply_tokens (review_id bigint PRIMARY KEY, token text NOT NULL UNIQUE)');
    await client.query('ALTER TABLE profile_claims ADD COLUMN identity_provider text');
    // 0006 adds the cleanup throttle's single-row state table.
    await client.query(`CREATE TABLE rr9_cleanup_state (
      id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      last_completed_at timestamptz,
      last_purged int NOT NULL DEFAULT 0)`);
    // 0007 renamed timeline_management to expectation_management; the current
    // shape carries the new key, so the seeded old-name row must be renamed for
    // the verify line to confirm the database is current.
    await client.query(`UPDATE rr8_metrics SET dimension = 'expectation_management'
      WHERE dimension = 'timeline_management'`);
    // 0008 indexes the aggregate surfaces; the current shape carries its two
    // indexes, so the baseline verify line can confirm them.
    await client.query('CREATE INDEX rr8_slots_current_review_id_idx ON rr8_slots (current_review_id)');
    await client.query(`CREATE INDEX rr8_reviews_approved_idx ON rr8_reviews (id) WHERE status = 'approved'`);
    expect(await migrate(url, '--baseline')).toBe('migrate: recorded as applied (baseline) 8, already applied 0');
    expect((await client.query('SELECT name FROM rr_schema_migrations')).rows)
      .toEqual([
        { name: '0001-rr20-demo-profiles-fixture.sql' },
        { name: '0002-rr15-recruiter-replies.sql' },
        { name: '0003-rr15-reply-kind.sql' },
        { name: '0004-rr8-reply-tokens.sql' },
        { name: '0005-profile-claims-identity-provider.sql' },
        { name: '0006-rr23-cleanup-state.sql' },
        { name: '0007-rr26-expectation-management.sql' },
        { name: '0008-rr33-aggregate-indexes.sql' },
      ]);
    // Nothing executed: the un-flagged runtime account is still the only un-flagged row.
    expect((await client.query('SELECT user_id::int FROM rr20_demo_profiles WHERE NOT fixture')).rows)
      .toEqual([{ user_id: 1 }, { user_id: 2 }, { user_id: 3 }]);
    expect(await migrate(url)).toBe('migrate: applied 0, already applied 8');
  } finally {
    await client.end();
  }
});

it('refuses to baseline a database that still needs the migration, and records nothing', async () => {
  // The audited gap: --baseline used to record pending migrations without checking
  // their effects, so an old database could be silently marked up to date while the
  // fixture column was missing. The verify line must fail-closed here.
  const { client, url } = await createdb(`rr_migrate_baseline_refuse_${process.pid}_test`);
  try {
    await client.query(OLD_SCHEMA); // no fixture column
    const failure = await run(process.execPath, [script, '--baseline'],
      { env: { ...process.env, DATABASE_URL: url } }).catch(error => error);
    expect(failure.code).toBe(1);
    expect(String(failure.stderr)).toContain('baseline refuses to record 0001-rr20-demo-profiles-fixture.sql');
    expect(String(failure.stderr)).toContain('did not confirm');
    expect((await client.query('SELECT name FROM rr_schema_migrations')).rows).toEqual([]);
    expect((await client.query(`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'rr20_demo_profiles' AND column_name = 'fixture'`)).rowCount).toBe(0);
    // The operator path after the refusal is a plain migrate, which applies for real.
    expect(await migrate(url)).toBe('migrate: applied 8, already applied 0');
  } finally {
    await client.end();
  }
});

it('refuses to baseline the reply migration on a database that lacks the reply tables', async () => {
  // The RR-15 half-current shape: the deployed preview after a plain migrate on an
  // older snapshot (migration 0001's fixture column present, reply tables absent).
  // Baselining that database must refuse 0002 fail-closed, and the operator path is
  // a plain migrate that then applies only 0002.
  const { client, url } = await createdb(`rr_migrate_baseline_replies_${process.pid}_test`);
  try {
    await client.query(OLD_SCHEMA);
    await client.query('ALTER TABLE rr20_demo_profiles ADD COLUMN fixture boolean NOT NULL DEFAULT false');
    const failure = await run(process.execPath, [script, '--baseline'],
      { env: { ...process.env, DATABASE_URL: url } }).catch(error => error);
    expect(failure.code).toBe(1);
    expect(String(failure.stderr)).toContain('baseline refuses to record 0002-rr15-recruiter-replies.sql');
    expect(String(failure.stderr)).toContain('did not confirm');
    // 0001 verified and was recorded before the refusal; 0002 was not.
    expect((await client.query('SELECT name FROM rr_schema_migrations')).rows)
      .toEqual([{ name: '0001-rr20-demo-profiles-fixture.sql' }]);
    expect((await client.query(`SELECT to_regclass('public.rr8_replies') AS replies`)).rows[0].replies).toBeNull();
    expect(await migrate(url)).toBe('migrate: applied 7, already applied 1');
    expect((await client.query(`SELECT to_regclass('public.rr8_replies') IS NOT NULL AS replies,
      to_regclass('public.rr8_reply_decisions') IS NOT NULL AS decisions`)).rows[0])
      .toEqual({ replies: true, decisions: true });
  } finally {
    await client.end();
  }
});

it('refuses to baseline a migration with no verify line, but applies it on a plain migrate', async () => {
  const dir = await mkdtemp(join(tempDir, 'noverify-'));
  await writeFile(join(dir, '0000-noverify.sql'),
    'ALTER TABLE rr20_demo_profiles ADD COLUMN noverify_probe boolean NOT NULL DEFAULT false;');
  const { client, url } = await createdb(`rr_migrate_noverify_${process.pid}_test`);
  try {
    await client.query(OLD_SCHEMA);
    const failure = await run(process.execPath, [script, '--baseline', '--dir', dir],
      { env: { ...process.env, DATABASE_URL: url } }).catch(error => error);
    expect(failure.code).toBe(1);
    expect(String(failure.stderr)).toContain("no '-- verify:' line");
    expect((await client.query('SELECT name FROM rr_schema_migrations')).rows).toEqual([]);
    expect(await migrate(url, '--dir', dir)).toBe('migrate: applied 1, already applied 0');
  } finally {
    await client.end();
  }
});

it('serializes two runners started together: the lock makes exactly one apply', async () => {
  const { client, url } = await createdb(`rr_migrate_lock_${process.pid}_test`);
  try {
    await client.query(OLD_SCHEMA);
    const options = { env: { ...process.env, DATABASE_URL: url } };
    // Both read an empty ledger at start; without the advisory lock the loser
    // would apply 0001 again and die on the duplicate column.
    const [first, second] = await Promise.all([
      run(process.execPath, [script], options),
      run(process.execPath, [script], options),
    ]);
    expect([first.stdout.trim(), second.stdout.trim()].sort()).toEqual([
      'migrate: applied 0, already applied 8',
      'migrate: applied 8, already applied 0',
    ]);
    expect((await client.query('SELECT name FROM rr_schema_migrations')).rows)
      .toEqual([
        { name: '0001-rr20-demo-profiles-fixture.sql' },
        { name: '0002-rr15-recruiter-replies.sql' },
        { name: '0003-rr15-reply-kind.sql' },
        { name: '0004-rr8-reply-tokens.sql' },
        { name: '0005-profile-claims-identity-provider.sql' },
        { name: '0006-rr23-cleanup-state.sql' },
        { name: '0007-rr26-expectation-management.sql' },
        { name: '0008-rr33-aggregate-indexes.sql' },
      ]);
  } finally {
    await client.end();
  }
});

it('rolls a failed migration back completely, then recovers forward', async () => {
  const dir = await mkdtemp(join(tempDir, 'broken-'));
  await writeFile(join(dir, '0000-broken.sql'), `
ALTER TABLE rr20_demo_profiles ADD COLUMN rollback_probe boolean NOT NULL DEFAULT false;
INSERT INTO no_such_table VALUES (1);`);
  const { client, url } = await createdb(`rr_migrate_rollback_${process.pid}_test`);
  try {
    await client.query(OLD_SCHEMA);
    const failure = await run(process.execPath, [script, '--dir', dir],
      { env: { ...process.env, DATABASE_URL: url } }).catch(error => error);
    expect(failure.code).toBe(1);
    expect(failure.stderr).toContain('0000-broken.sql failed and rolled back');
    expect(failure.stderr).toContain('no_such_table');
    const probe = await client.query(`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'rr20_demo_profiles' AND column_name = 'rollback_probe'`);
    expect(probe.rowCount).toBe(0);
    expect((await client.query('SELECT name FROM rr_schema_migrations')).rows).toEqual([]);
    // Forward recovery: with the bad file gone, the good migrations apply cleanly.
    await rm(dir, { recursive: true, force: true });
    expect(await migrate(url)).toBe('migrate: applied 8, already applied 0');
    expect((await client.query('SELECT fixture FROM rr20_demo_profiles WHERE user_id = 1')).rows[0].fixture).toBe(true);
  } finally {
    await client.end();
  }
});
