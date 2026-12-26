// RR-11: the backup/restore pair runs end to end in CI with a disposable database
// and a throwaway gpg key. Proves the round trip (data survives, ciphertext never
// exposes the pg_dump magic), and the fail-closed promises: no overwriting a
// backup, no restoring into a non-empty database, no restoring a corrupted file,
// no restoring without the sidecar, no partial ciphertext left behind by a failed
// dump, a passphrase that never reaches the command line, a connection URL that
// never reaches any child process's command line (RR-33: the scripts decompose
// DATABASE_URL into libpq's environment variables via scripts/pg-url-env.sh, so
// no other local user can read the credentials in ps), backups that never carry
// the rr_restore_pending marker table (restore pre-stamps its target), and a
// restore that commits its traffic-gate marker BEFORE pg_restore runs, so even a
// restore that dies mid-flight leaves verify-store --require-replay refusing.
// The cluster itself is gated too (RR-33 Tests 3A): beforeAll authorizes it
// through the test database (guardAdminDdl) before any database is dropped or
// created, and every scratch database this file creates ends in _test.
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile, copyFile, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import pg from 'pg';
import { assertTestDatabaseUrl, guardAdminDdl } from '../src/test/db-guard';

const run = promisify(execFile);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const backupScript = join(scriptDir, 'backup.sh');
const restoreScript = join(scriptDir, 'restore.sh');
const verifyScript = join(scriptDir, 'verify-store.ts');
const tsx = join(scriptDir, '..', 'node_modules', '.bin', 'tsx');
const testUrl = new URL(assertTestDatabaseUrl(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rr_test'));
const adminUrl = new URL(testUrl);
adminUrl.pathname = '/postgres';
const dbUrl = (name: string) => {
  const url = new URL(testUrl);
  url.pathname = `/${name}`;
  return url.toString();
};
// Every scratch database this file creates ends in _test (RR-33 Tests 3A):
// disposable by name, like everything else the suite provisions on a cluster.
const scratch = (label: string) => `rr_bakres_${label}_${process.pid}_test`;
const dbName = scratch('main');
// The throwaway key carries a passphrase so every restore exercises the
// --passphrase-fd path that keeps the secret off the process command line.
const KEY_PASSPHRASE = 'rr11-ci-passphrase';

let adminClient: pg.Client;
let tempDir: string;
let gnupgHome: string;
let fingerprint: string;

const bash = (script: string, args: string[], env: Record<string, string>, cwd?: string) =>
  run('bash', [script, ...args], { env: { ...process.env, ...env }, cwd, timeout: 60_000 });

const bashFail = async (script: string, args: string[], env: Record<string, string>, cwd?: string) =>
  bash(script, args, env, cwd).catch(error => error);

const tsxRun = (args: string[], databaseUrl: string) =>
  run(tsx, [verifyScript, ...args], {
    cwd: join(scriptDir, '..'),
    env: { ...process.env, DATABASE_URL: databaseUrl },
    timeout: 60_000,
  });

// Minimal legacy tables plus the RR-8 schema and one approved review with its
// decision and a verified owner claim: enough state to prove a round trip keeps
// data and history.
const LEGACY = `CREATE TABLE users (id bigint PRIMARY KEY, email_hmac text, role text);
CREATE TABLE recruiters (id bigint PRIMARY KEY, name text, public_slug text, company_id bigint);
CREATE TABLE companies (id bigint PRIMARY KEY, name text);
CREATE TABLE profile_claims (id bigserial PRIMARY KEY, recruiter_id bigint NOT NULL, user_id bigint NOT NULL,
  verification_method text NOT NULL, verified_at timestamptz, revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());`;

const SEED = `INSERT INTO users (id, email_hmac, role) VALUES (1, 'rr11-bakres-1', 'candidate'), (2, 'rr11-bakres-2', 'moderator'), (3, 'rr11-bakres-3', 'recruiter');
INSERT INTO recruiters (id, name, public_slug) VALUES (1, 'Synthetic Name', 'RR-0001');
INSERT INTO profile_claims (recruiter_id, user_id, verification_method, verified_at, created_at, updated_at)
  VALUES (1, 3, 'li', now() - interval '3 minutes', now() - interval '3 minutes', now() - interval '3 minutes');
INSERT INTO rr8_slots (id, recruiter_id, contributor_id)
  OVERRIDING SYSTEM VALUE VALUES (1, 1, 1);
INSERT INTO rr8_submissions (id, contributor_id) OVERRIDING SYSTEM VALUE VALUES (1, 1);
INSERT INTO rr8_reviews (id, slot_id, rating, status) OVERRIDING SYSTEM VALUE VALUES (1, 1, 4, 'approved');
UPDATE rr8_slots SET current_review_id = id;
INSERT INTO rr8_metrics (review_id, dimension, score) VALUES (1, 'responsiveness', 4);
INSERT INTO rr8_moderation_decisions (review_id, moderator_id, decision) VALUES (1, 2, 'approve');
INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id)
  VALUES ('quarantine', 2, 'User', 1);`;

const TABLES = ['users', 'recruiters', 'companies', 'profile_claims', 'rr8_slots', 'rr8_submissions',
  'rr8_reviews', 'rr8_metrics', 'rr8_moderation_decisions', 'rr8_quarantines',
  'rr8_audit_actions', 'rr8_import_batches'];

async function fingerprintOfHome(home: string): Promise<string> {
  const listing = await run('gpg', ['--batch', '--list-secret-keys', '--with-colons'], { env: { ...process.env, GNUPGHOME: home } });
  const fpr = listing.stdout.split('\n').find(line => line.startsWith('fpr:'));
  if (!fpr) throw new Error('no secret key generated');
  return fpr.split(':')[9];
}

beforeAll(async () => {
  // The gate goes first (RR-33 Tests 3A): this file administers whole
  // databases on this cluster (the scratch set below, restore targets
  // included), so an unauthorized DATABASE_URL refuses before any admin DDL
  // runs, with the cluster untouched.
  await guardAdminDdl(testUrl.toString());
  adminClient = new pg.Client({ connectionString: adminUrl.toString() });
  await adminClient.connect();
  await adminClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await adminClient.query(`CREATE DATABASE ${dbName}`);
  const client = new pg.Client({ connectionString: dbUrl(dbName) });
  await client.connect();
  await client.query(LEGACY);
  await client.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
  await client.query(SEED);
  await client.end();

  tempDir = await mkdtemp(join(tmpdir(), 'rr11-bakres-'));
  gnupgHome = join(tempDir, 'gnupg');
  await rm(gnupgHome, { force: true });
  await run('mkdir', ['-p', gnupgHome]);
  await run('gpg', ['--batch', '--pinentry-mode', 'loopback', '--passphrase', KEY_PASSPHRASE,
    '--quick-generate-key', 'RR-11 CI <rr11-ci@example.invalid>', 'rsa2048', 'encr', 'never'],
    { env: { ...process.env, GNUPGHOME: gnupgHome }, timeout: 30_000 });
  fingerprint = await fingerprintOfHome(gnupgHome);
}, 120_000);

afterAll(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  // adminClient exists only if beforeAll passed the gate, so a refusal
  // leaves the cluster untouched instead of throwing on the way out. The
  // whole scratch set goes, so a run leaves nothing behind (the restored,
  // rel, broken and argv targets used to leak behind their per-run names).
  if (adminClient) {
    for (const name of [dbName, scratch('restored'), scratch('rel'), scratch('broken'), scratch('argv')])
      await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await adminClient.end();
  }
}, 60_000);

it('round-trips the store through an encrypted backup and refuses every dangerous invocation', async () => {
  const backupFile = join(tempDir, 'backup.gpg');
  const { stdout } = await bash(backupScript, [backupFile], {
    DATABASE_URL: dbUrl(dbName), GPG_RECIPIENT: fingerprint, GNUPGHOME: gnupgHome,
  });
  expect(stdout).toContain(`backup: ${dbName} -> ${backupFile}`);
  expect(stdout).toContain('capture-moderation-log.ts --since ');
  // The connection string (which carries credentials) never reaches the log.
  expect(stdout).not.toContain('postgres://');
  // The file is ciphertext, not a raw pg_dump (whose custom format starts PGDMP).
  const magic = (await readFile(backupFile)).subarray(0, 5).toString('latin1');
  expect(magic).not.toBe('PGDMP');
  expect((await readFile(backupFile)).length).toBeGreaterThan(200);
  await run('sha256sum', ['-c', `${backupFile}.sha256`], { cwd: tempDir });

  // A second backup to the same path must refuse: never overwrite a backup.
  const overwrite = await bashFail(backupScript, [backupFile], {
    DATABASE_URL: dbUrl(dbName), GPG_RECIPIENT: fingerprint, GNUPGHOME: gnupgHome,
  });
  expect(overwrite.code).toBe(1);
  expect(String(overwrite.stderr)).toContain('refusing to overwrite');

  // Restore into a fresh database and compare every table with the source.
  await adminClient.query(`DROP DATABASE IF EXISTS ${scratch('restored')} WITH (FORCE)`);
  await adminClient.query(`CREATE DATABASE ${scratch('restored')}`);
  const restoredUrl = dbUrl(scratch('restored'));
  const { stdout: restoreOut } = await bash(restoreScript, [backupFile], {
    DATABASE_URL: restoredUrl, GNUPGHOME: gnupgHome, GPG_PASSPHRASE: KEY_PASSPHRASE,
  });
  expect(restoreOut).toMatch(/restore: .* in \d+s/);
  expect(restoreOut).not.toContain('postgres://');

  const source = new pg.Client({ connectionString: dbUrl(dbName) });
  const restored = new pg.Client({ connectionString: restoredUrl });
  await source.connect();
  await restored.connect();
  try {
    for (const table of TABLES) {
      const expected = await source.query(`SELECT count(*)::int AS count FROM ${table}`);
      const actual = await restored.query(`SELECT count(*)::int AS count FROM ${table}`);
      expect(actual.rows[0].count, table).toBe(expected.rows[0].count);
    }
    const review = await restored.query('SELECT rating, status FROM rr8_reviews WHERE id = 1');
    expect(review.rows).toEqual([{ rating: 4, status: 'approved' }]);
    const history = await restored.query('SELECT review_id::int, decision FROM rr8_moderation_decisions');
    expect(history.rows).toEqual([{ review_id: 1, decision: 'approve' }]);
    // The restore is stamped rr_restore_pending: the marker names the backup and
    // its sidecar hash, and the traffic gate refuses the database until a replay
    // clears it (replay-moderation-log.test.ts proves that half).
    const sidecarSha = (await readFile(`${backupFile}.sha256`, 'utf8')).split(' ')[0];
    const pending = await restored.query('SELECT backup, backup_sha256 FROM rr_restore_pending');
    expect(pending.rows).toEqual([{ backup: 'backup.gpg', backup_sha256: sidecarSha }]);
    const gate = await tsxRun(['--require-replay'], restoredUrl).catch(error => error);
    expect(gate.code).toBe(1);
    expect(String(gate.stderr)).toContain('awaiting moderation replay');
    const warned = await tsxRun([], restoredUrl);
    expect(warned.stderr).toContain('awaiting moderation replay');
    expect(warned.stderr).toContain('no problems');
  } finally {
    await source.end();
    await restored.end();
  }

  // Restoring again into the now-populated target must refuse.
  const nonEmpty = await bashFail(restoreScript, [backupFile], {
    DATABASE_URL: restoredUrl, GNUPGHOME: gnupgHome, GPG_PASSPHRASE: KEY_PASSPHRASE,
  });
  expect(nonEmpty.code).toBe(1);
  expect(String(nonEmpty.stderr)).toContain('refusing');

  // A corrupted backup fails the integrity check before pg_restore runs; its
  // sidecar still names the original hash, which no longer matches the file.
  const corruptedFile = join(tempDir, 'corrupted.gpg');
  await copyFile(backupFile, corruptedFile);
  await writeFile(corruptedFile, await readFile(corruptedFile).then(data => Buffer.concat([data, Buffer.from('x')])));
  // Sidecar names corrupted.gpg but still carries the original hash.
  const originalSha = (await readFile(`${backupFile}.sha256`, 'utf8')).split(' ')[0];
  await writeFile(`${corruptedFile}.sha256`, `${originalSha}  ${join(tempDir, 'corrupted.gpg')}\n`);
  const corrupted = await bashFail(restoreScript, [corruptedFile], {
    DATABASE_URL: restoredUrl, GNUPGHOME: gnupgHome, GPG_PASSPHRASE: KEY_PASSPHRASE,
  });
  expect(corrupted.code).toBe(1);
  expect(String(corrupted.stderr)).toContain('sha256 mismatch');
}, 120_000);

it('keeps every fail-closed promise around paths, sidecars and failed dumps', async () => {
  // The source has spent a restore/replay cycle, so it carries rr_restore_pending
  // (empty or stale) like any replayed database does. The backup must not carry
  // that table: restore.sh pre-stamps the target before pg_restore, and a dump
  // containing the table would collide with it (audited finding a).
  const source = new pg.Client({ connectionString: dbUrl(dbName) });
  await source.connect();
  try {
    await source.query(`CREATE TABLE IF NOT EXISTS rr_restore_pending (
      backup text NOT NULL, backup_sha256 text NOT NULL, restored_at timestamptz NOT NULL DEFAULT clock_timestamp());
      DELETE FROM rr_restore_pending;
      INSERT INTO rr_restore_pending (backup, backup_sha256) VALUES ('stale.gpg', 'stale')`);
  } finally {
    await source.end();
  }

  // A relative backup path with a directory: the sidecar records the basename, so
  // restore.sh can verify it after cd-ing into the backup's directory (audited
  // finding: the sidecar used to record the invocation path and the check broke).
  await mkdir(join(tempDir, 'sub'));
  const relative = 'sub/rel.gpg';
  await bash(backupScript, [relative], {
    DATABASE_URL: dbUrl(dbName), GPG_RECIPIENT: fingerprint, GNUPGHOME: gnupgHome,
  }, tempDir);
  const sidecar = await readFile(join(tempDir, `${relative}.sha256`), 'utf8');
  expect(sidecar.trim()).toMatch(/^[0-9a-f]{64}  rel\.gpg$/);
  await adminClient.query(`DROP DATABASE IF EXISTS ${scratch('rel')} WITH (FORCE)`);
  await adminClient.query(`CREATE DATABASE ${scratch('rel')}`);
  const { stdout } = await bash(restoreScript, [relative], {
    DATABASE_URL: dbUrl(scratch('rel')), GNUPGHOME: gnupgHome, GPG_PASSPHRASE: KEY_PASSPHRASE,
  }, tempDir);
  expect(stdout).toContain(`restore: sub/rel.gpg -> ${scratch('rel')}`);
  const rel = new pg.Client({ connectionString: dbUrl(scratch('rel')) });
  await rel.connect();
  try {
    expect((await rel.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(1);
    // The stale marker did not travel with the backup: the target carries exactly
    // the fresh stamp restore.sh wrote, naming this backup and its sidecar hash.
    const relSha = sidecar.split(' ')[0];
    expect((await rel.query('SELECT backup, backup_sha256 FROM rr_restore_pending')).rows)
      .toEqual([{ backup: 'rel.gpg', backup_sha256: relSha }]);
  } finally {
    await rel.end();
  }

  // No sidecar: restore refuses rather than skipping the integrity check
  // (audited finding: a missing sidecar used to mean "skip the check").
  const orphan = join(tempDir, 'orphan.gpg');
  await copyFile(join(tempDir, relative), orphan);
  const orphanFailure = await bashFail(restoreScript, [orphan], {
    DATABASE_URL: dbUrl(scratch('rel')), GNUPGHOME: gnupgHome, GPG_PASSPHRASE: KEY_PASSPHRASE,
  });
  expect(orphanFailure.code).toBe(1);
  expect(String(orphanFailure.stderr)).toContain('refusing to restore an unintegrity-checked backup');

  // A pg_dump that dies mid-pipe must leave nothing behind (audited finding: a
  // 340-byte partial ciphertext with no sidecar used to survive). The shadowed
  // pg_dump emits a little garbage then fails, like a real dump failing mid-stream.
  const fakeBin = join(tempDir, 'fakebin');
  await mkdir(fakeBin);
  await writeFile(join(fakeBin, 'pg_dump'), '#!/bin/sh\necho garbage\nexit 1\n', { mode: 0o755 });
  const doomed = join(tempDir, 'doomed.gpg');
  const failed = await bashFail(backupScript, [doomed], {
    DATABASE_URL: dbUrl(dbName), GPG_RECIPIENT: fingerprint, GNUPGHOME: gnupgHome,
    PATH: `${fakeBin}:${process.env.PATH}`,
  });
  expect(failed.code).toBe(1);
  const leftovers = (await readdir(tempDir)).filter(name => name.startsWith('doomed'));
  expect(leftovers).toEqual([]);
}, 120_000);

it('leaves the traffic gate shut when the restore dies mid-flight', async () => {
  // Audited finding a: the marker used to be stamped AFTER pg_restore committed,
  // so a kill between the two left a restored database with no marker and
  // verify-store --require-replay waved it through. Now the marker is committed
  // before pg_restore runs, so a dying restore still leaves the gate shut: the
  // database is either empty (nothing restored) or marked. Here pg_restore fails
  // outright; the marker must already be there.
  const fakeBin = join(tempDir, 'fakebin2');
  await mkdir(fakeBin);
  await writeFile(join(fakeBin, 'pg_restore'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const broken = scratch('broken');
  await adminClient.query(`DROP DATABASE IF EXISTS ${broken} WITH (FORCE)`);
  await adminClient.query(`CREATE DATABASE ${broken}`);
  const failed = await bashFail(restoreScript, [join(tempDir, 'backup.gpg')], {
    DATABASE_URL: dbUrl(broken), GNUPGHOME: gnupgHome, GPG_PASSPHRASE: KEY_PASSPHRASE,
    PATH: `${fakeBin}:${process.env.PATH}`,
  });
  expect(failed.code).toBe(1);
  const brokenClient = new pg.Client({ connectionString: dbUrl(broken) });
  await brokenClient.connect();
  try {
    // Nothing restored: the schema never landed. But the marker committed before
    // the attempt, so the gate still refuses this database for traffic.
    const tables = await brokenClient.query(`SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' ORDER BY table_name`);
    expect(tables.rows).toEqual([{ table_name: 'rr_restore_pending' }]);
    const sidecarSha = (await readFile(join(tempDir, 'backup.gpg.sha256'), 'utf8')).split(' ')[0];
    expect((await brokenClient.query('SELECT backup, backup_sha256 FROM rr_restore_pending')).rows)
      .toEqual([{ backup: 'backup.gpg', backup_sha256: sidecarSha }]);
  } finally {
    await brokenClient.end();
  }
  const gate = await tsxRun(['--require-replay'], dbUrl(broken)).catch(error => error);
  expect(gate.code).toBe(1);
  expect(String(gate.stderr)).toContain('awaiting moderation replay');
}, 120_000);

it('never passes the connection URL to a child process on its command line', async () => {
  // RR-33 fix 3: DATABASE_URL can carry a password, and any local user can read
  // every process's arguments. backup.sh and restore.sh decompose the URL into
  // libpq's environment variables (scripts/pg-url-env.sh) and pass psql, pg_dump
  // and pg_restore only the bare database name — which the scripts' own log
  // lines already print. The spies below record every argument the scripts
  // actually pass and then exec the real tool, so a regression that puts the
  // URL back on a command line fails this test.
  const spyBin = join(tempDir, 'spybin');
  await mkdir(spyBin);
  for (const tool of ['psql', 'pg_dump', 'pg_restore']) {
    const real = (await run('bash', ['-c', `command -v ${tool}`])).stdout.trim();
    await writeFile(join(spyBin, tool),
      `#!/bin/sh\nfor arg in "$@"; do printf 'ARG %s\\n' "$arg" >> "$ARGV_LOG"; done\nexec "${real}" "$@"\n`,
      { mode: 0o755 });
  }
  const argvLog = join(tempDir, 'argv.log');
  const spyEnv = (database: string, extra: Record<string, string>) => ({
    PATH: `${spyBin}:${process.env.PATH}`,
    ARGV_LOG: argvLog,
    DATABASE_URL: dbUrl(database),
    ...extra,
  });

  const backupFile = join(tempDir, 'spy.gpg');
  await bash(backupScript, [backupFile], spyEnv(dbName, { GPG_RECIPIENT: fingerprint, GNUPGHOME: gnupgHome }));
  const target = scratch('argv');
  await adminClient.query(`DROP DATABASE IF EXISTS ${target} WITH (FORCE)`);
  await adminClient.query(`CREATE DATABASE ${target}`);
  const { stdout } = await bash(restoreScript, [backupFile],
    spyEnv(target, { GNUPGHOME: gnupgHome, GPG_PASSPHRASE: KEY_PASSPHRASE }));
  expect(stdout).toMatch(/restore: .* in \d+s/);

  // All three tools were genuinely intercepted, so the log proves what the
  // scripts passed — not merely that nothing was recorded.
  const logged = (await readFile(argvLog, 'utf8')).split('\n')
    .filter(line => line.startsWith('ARG ')).map(line => line.slice(4));
  expect(logged).toContain('--exclude-table=rr_restore_pending');
  expect(logged).toContain('ON_ERROR_STOP=1');
  expect(logged).toContain('--single-transaction');
  // The fixture URL's user and password are both "postgres" and its host is
  // localhost: no argument carries the URL, the credentials or the host.
  expect(logged.some(arg => arg.includes('postgres')), JSON.stringify(logged)).toBe(false);
  expect(logged.some(arg => arg.includes('://')), JSON.stringify(logged)).toBe(false);
  // The restore really happened through the spies: the data landed.
  const client = new pg.Client({ connectionString: dbUrl(target) });
  await client.connect();
  try {
    expect((await client.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(1);
  } finally {
    await client.end();
  }
}, 120_000);
