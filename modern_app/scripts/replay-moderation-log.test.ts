// RR-11: the replay pair end to end. A live store mutates after the backup
// timestamp; capture-moderation-log ships the post-backup delta off-box; replaying
// it onto a restored pre-mutation database reproduces the live end state —
// crucially including the hard delete that a plain restore resurrects. Both CLIs
// run as child processes exactly as the runbook invokes them, with a fresh
// disposable database playing the restored backup (never rr_test, which the suite
// truncates). The restored state is mirrored with the same ids the live store
// produced, including the decision history that existed at backup time.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import pg from 'pg';
import { insertRecruiter, pool, resetDb } from '../src/test/db';
import { moderate, permanentlyDelete, submit, type Actor } from '../rr8/reviews';
import { quarantine, liftQuarantine } from '../rr8/quarantine';
import type { ModerationLogCapture } from './capture-moderation-log';

const run = promisify(execFile);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const tsx = join(scriptDir, '..', 'node_modules', '.bin', 'tsx');
const captureScript = join(scriptDir, 'capture-moderation-log.ts');
const replayScript = join(scriptDir, 'replay-moderation-log.ts');
const testUrl = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rr_test');
const restoreUrl = new URL(testUrl);
restoreUrl.pathname = '/rr_restore_test';
const adminUrl = new URL(testUrl);
adminUrl.pathname = '/postgres';

const score = (n: number) => ({ rating: n, dimensions: { responsiveness: n } });
let restorePool: pg.Pool;
let adminClient: pg.Client;
let tempDir: string;
let replayedLog: string; // set by the first test; the refusal tests reuse it

// The restored database as of the backup: four reviews (approved, pending,
// approved, approved) with the three approval decisions already recorded. Same ids
// the live store produced, so the replayed delta rows land on the same subjects.
// Slots are inserted with a NULL pointer and backfilled after the reviews exist,
// exactly like the store's submit() does (slots.current_review_id and
// reviews.slot_id reference each other).
const RESTORE_STATE = `
INSERT INTO users (id, email_hmac, role) VALUES
  (1, 'rr8-synthetic-1', 'candidate'), (2, 'rr8-synthetic-2', 'candidate'),
  (3, 'rr8-synthetic-3', 'candidate'), (4, 'rr8-synthetic-4', 'candidate'),
  (5, 'rr8-synthetic-5', 'candidate'), (6, 'rr8-synthetic-6', 'moderator');
INSERT INTO recruiters (id, name, public_slug) VALUES (1, 'Synthetic Name', 'RR-0001');
INSERT INTO rr8_slots (id, recruiter_id, contributor_id)
  OVERRIDING SYSTEM VALUE VALUES (1, 1, 1), (2, 1, 2), (3, 1, 3), (4, 1, 4);
INSERT INTO rr8_submissions (id, contributor_id)
  OVERRIDING SYSTEM VALUE VALUES (1, 1), (2, 2), (3, 3), (4, 4);
INSERT INTO rr8_reviews (id, slot_id, rating, status) OVERRIDING SYSTEM VALUE VALUES
  (1, 1, 4, 'approved'), (2, 2, 3, 'pending'), (3, 3, 5, 'approved'), (4, 4, 2, 'approved');
UPDATE rr8_slots SET current_review_id = id;
INSERT INTO rr8_metrics (review_id, dimension, score) VALUES
  (1, 'responsiveness', 4), (2, 'responsiveness', 3), (3, 'responsiveness', 5), (4, 'responsiveness', 2);
INSERT INTO rr8_moderation_decisions (id, review_id, moderator_id, decision, decided_at)
  OVERRIDING SYSTEM VALUE VALUES
  (1, 1, 6, 'approve', now() - interval '3 minutes'),
  (2, 3, 6, 'approve', now() - interval '3 minutes'),
  (3, 4, 6, 'approve', now() - interval '3 minutes');
SELECT setval(pg_get_serial_sequence('rr8_slots', 'id'), 4),
       setval(pg_get_serial_sequence('rr8_submissions', 'id'), 4),
       setval(pg_get_serial_sequence('rr8_reviews', 'id'), 4),
       setval(pg_get_serial_sequence('rr8_moderation_decisions', 'id'), 3);
`;

const spawnCli = (script: string, args: string[], databaseUrl: URL) =>
  run(tsx, [script, ...args], {
    cwd: join(scriptDir, '..'),
    env: { ...process.env, DATABASE_URL: databaseUrl.toString() },
    timeout: 60_000,
  });

beforeAll(async () => {
  adminClient = new pg.Client({ connectionString: adminUrl.toString() });
  await adminClient.connect();
  await adminClient.query('DROP DATABASE IF EXISTS rr_restore_test WITH (FORCE)');
  await adminClient.query('CREATE DATABASE rr_restore_test');
  restorePool = new pg.Pool({ connectionString: restoreUrl.toString() });
  // Minimal legacy tables (no identity columns needed; nothing inserts into them
  // after the mirror) then the RR-8 schema, then the restored state itself.
  await restorePool.query(`CREATE TABLE users (id bigint PRIMARY KEY, email_hmac text, role text);
    CREATE TABLE recruiters (id bigint PRIMARY KEY, name text, public_slug text);
    CREATE TABLE companies (id bigint PRIMARY KEY, name text)`);
  await restorePool.query(await readFile(new URL('../rr8/schema.sql', import.meta.url), 'utf8'));
  await restorePool.query(RESTORE_STATE);
  tempDir = await mkdtemp(join(tmpdir(), 'rr11-replay-'));
  // The live store needs the schema too (a standalone run of this file must not
  // depend on other files having applied it).
  await pool.query('DROP TABLE IF EXISTS rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches CASCADE');
  await pool.query(await readFile(new URL('../rr8/schema.sql', import.meta.url), 'utf8'));
}, 120_000);

afterAll(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  if (restorePool) await restorePool.end();
  await adminClient.query('DROP DATABASE IF EXISTS rr_restore_test WITH (FORCE)');
  await adminClient.end();
  await pool.end();
}, 60_000);

it('replays a post-backup moderation delta onto a restored store, reproducing the live end state',
  async () => {
    // Live setup: the same state the restored database mirrors.
    await resetDb();
    const recruiter = await insertRecruiter({ name: 'Synthetic Name', slug: 'RR-0001' });
    const users = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
      SELECT 'rr8-synthetic-' || n, CASE WHEN n = 6 THEN 'moderator' ELSE 'candidate' END, now(), now()
      FROM generate_series(1, 6) n RETURNING id`);
    const candidates: Actor[] = users.rows.slice(0, 5).map(row => ({ userId: Number(row.id), role: 'candidate' }));
    const moderator: Actor = { userId: Number(users.rows[5].id), role: 'moderator' };
    const r1 = await submit(candidates[0], recruiter, score(4));
    const r2 = await submit(candidates[1], recruiter, score(3));
    const r3 = await submit(candidates[2], recruiter, score(5));
    const r4 = await submit(candidates[3], recruiter, score(2));
    await moderate(moderator, r1, 'approve');
    await moderate(moderator, r3, 'approve');
    await moderate(moderator, r4, 'approve');
    expect([r1, r2, r3, r4]).toEqual([1, 2, 3, 4]); // ids match the restored mirror

    const backupAt = (await pool.query('SELECT clock_timestamp() AS t')).rows[0].t as Date;
    // Post-backup mutations on the live store.
    await moderate(moderator, r2, 'approve');
    await moderate(moderator, r1, 'remove');
    await permanentlyDelete(moderator, r3);
    await quarantine(moderator, candidates[3].userId, 'rehearsal spam');
    await liftQuarantine(moderator, candidates[3].userId);

    const logPath = join(tempDir, 'delta.json');
    await spawnCli(captureScript, ['--since', new Date(backupAt).toISOString(), '--out', logPath], testUrl);
    const capture: ModerationLogCapture = JSON.parse(await readFile(logPath, 'utf8'));
    // The capture is exactly the post-backup delta: none of the pre-backup history.
    expect(capture.schema).toBe('rr11-moderation-log/1');
    expect(capture.rows.moderationDecisions.map(d => d.id)).toEqual([4, 5]);
    expect(capture.rows.quarantines.map(q => q.reason)).toEqual(['rehearsal spam']);
    expect(capture.rows.auditActions.map(a => a.action))
      .toEqual(['permanent_delete', 'quarantine', 'quarantine_lift']);
    expect(capture.sha256).toMatch(/^[0-9a-f]{64}$/);

    // The plain restore still contains the review that was hard-deleted after the
    // backup — that resurrection is exactly what the replay must undo.
    const resurrected = await restorePool.query(`SELECT status FROM rr8_reviews WHERE id = $1`, [r3]);
    expect(resurrected.rows[0].status).toBe('approved');

    const { stdout } = await spawnCli(replayScript, ['--log', logPath, '--actor', '6'], restoreUrl);
    expect(stdout).toContain('inserted 2 decisions, 1 quarantines, 3 audit actions');
    expect(stdout).toContain('2 status updates, 1 demotions, 1 deletions');

    // The restored database now matches the live end state: the removals stayed
    // removed, the approval went through, the hard-deleted review is gone again,
    // and the quarantined contributor's review left the public aggregates.
    const reviews = (p: pg.Pool) => p.query('SELECT id::int, status FROM rr8_reviews ORDER BY id');
    const decisions = (p: pg.Pool) =>
      p.query('SELECT id::int, review_id::int, decision FROM rr8_moderation_decisions ORDER BY id');
    const quarantined = (p: pg.Pool) =>
      p.query('SELECT user_id::int, reason, lifted_at IS NOT NULL AS lifted FROM rr8_quarantines ORDER BY id');
    expect((await reviews(restorePool)).rows).toEqual((await reviews(pool)).rows);
    expect((await decisions(restorePool)).rows).toEqual((await decisions(pool)).rows);
    expect((await quarantined(restorePool)).rows).toEqual((await quarantined(pool)).rows);
    const restoredReviews = (await reviews(restorePool)).rows;
    expect(restoredReviews).toEqual([
      { id: 1, status: 'removed' }, { id: 2, status: 'approved' }, { id: 4, status: 'pending' },
    ]);
    expect((await restorePool.query('SELECT current_review_id FROM rr8_slots WHERE id = 3')).rows[0].current_review_id).toBeNull();
    expect((await restorePool.query('SELECT count(*)::int AS count FROM rr8_metrics')).rows[0].count).toBe(3);
    const provenance = await restorePool.query(`SELECT notes FROM rr8_audit_actions WHERE action = 'restore_replay'`);
    expect(provenance.rows).toEqual([
      { notes: { sha256: capture.sha256, log: 'delta.json', since: capture.since,
        capturedFrom: capture.database,
        inserted: { moderationDecisions: 2, quarantines: 1, auditActions: 3 },
        effects: { deletions: 1, demotions: 1, statusUpdates: 2 } } },
    ]);
    // The id sequences were advanced past the replayed rows, so the store keeps
    // working after the replay instead of colliding with the inserted ids.
    const next = await restorePool.query(`INSERT INTO rr8_moderation_decisions (review_id, moderator_id, decision)
      VALUES (2, 6, 'approve') RETURNING id::int`);
    expect(next.rows[0].id).toBeGreaterThan(5);
    replayedLog = logPath;
  }, 120_000);

it('refuses to replay the same log twice and rejects a log whose contents were edited',
  async () => {
    const before = await restorePool.query('SELECT count(*)::int AS count FROM rr8_moderation_decisions');
    const replay = (logPath: string) =>
      spawnCli(replayScript, ['--log', logPath, '--actor', '6'], restoreUrl)
        .catch(error => error);
    const again = await replay(replayedLog);
    expect(again.code).toBe(1);
    expect(String(again.stderr)).toContain('already replayed');
    expect((await restorePool.query('SELECT count(*)::int AS count FROM rr8_moderation_decisions')).rows[0].count)
      .toBe(before.rows[0].count);

    // Same file, one decision quietly flipped: the recorded sha256 no longer matches
    // the contents, so the replay refuses before touching the database.
    const tamperedPath = join(tempDir, 'tampered.json');
    const tampered = JSON.parse(await readFile(replayedLog, 'utf8'));
    tampered.rows.moderationDecisions[0].decision = 'remove';
    await writeFile(tamperedPath, JSON.stringify(tampered, null, 2) + '\n');
    const rejected = await replay(tamperedPath);
    expect(rejected.code).toBe(1);
    expect(String(rejected.stderr)).toContain('integrity check');
    expect((await restorePool.query('SELECT count(*)::int AS count FROM rr8_moderation_decisions')).rows[0].count)
      .toBe(before.rows[0].count);
  }, 120_000);

it('replays an empty delta — a restore with no post-backup mutations — and still records provenance',
  async () => {
    // Nothing mutated since the last test, so a capture from now carries no rows:
    // the restore stands as-is and the replay only writes its provenance row.
    const emptyPath = join(tempDir, 'empty.json');
    const { stdout: captureOut } = await spawnCli(captureScript,
      ['--since', new Date().toISOString(), '--out', emptyPath], testUrl);
    expect(captureOut).toContain('0 decisions, 0 quarantines, 0 audit actions');
    const empty = JSON.parse(await readFile(emptyPath, 'utf8'));
    expect(empty.rows).toEqual({ moderationDecisions: [], quarantines: [], auditActions: [] });

    const before = await restorePool.query(`SELECT count(*)::int AS count FROM rr8_audit_actions WHERE action = 'restore_replay'`);
    const { stdout } = await spawnCli(replayScript, ['--log', emptyPath, '--actor', '6'], restoreUrl);
    expect(stdout).toContain('inserted 0 decisions, 0 quarantines, 0 audit actions');
    expect(stdout).toContain('0 status updates, 0 demotions, 0 deletions');
    const after = await restorePool.query(`SELECT notes FROM rr8_audit_actions WHERE action = 'restore_replay' ORDER BY id`);
    expect(after.rows.length).toBe(before.rows[0].count + 1);
    expect(after.rows[after.rows.length - 1].notes.sha256).toBe(empty.sha256);
    // And re-replaying the same empty log is refused like any other duplicate.
    const again = await spawnCli(replayScript, ['--log', emptyPath, '--actor', '6'], restoreUrl).catch(error => error);
    expect(again.code).toBe(1);
    expect(String(again.stderr)).toContain('already replayed');
  }, 120_000);

