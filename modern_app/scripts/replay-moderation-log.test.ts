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
import { dropTestTables, guardDestructiveSetup } from '../src/test/db-guard';
import { endPoolFully } from '../src/test/pool-drain';
import { moderate, permanentlyDelete, submit, type Actor } from '../reviews/reviews';
import { moderateReply, replyTokens, submitReply } from '../reviews/replies';
import { quarantine, liftQuarantine } from '../reviews/quarantine';
import { replaySha256 } from './replay-moderation-log';
import type { ModerationLogCapture } from './capture-moderation-log';

const run = promisify(execFile);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const tsx = join(scriptDir, '..', 'node_modules', '.bin', 'tsx');
const captureScript = join(scriptDir, 'capture-moderation-log.ts');
const replayScript = join(scriptDir, 'replay-moderation-log.ts');
const verifyScript = join(scriptDir, 'verify-store.ts');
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
  // The gate goes first (RR-33 Tests 3A): this file administers whole
  // databases on this cluster — rr_restore_test here, rr_lift_test and
  // rr_reapprove_test in the cases below — so an unauthorized DATABASE_URL
  // must refuse before any admin DDL runs. Before the fix this DROP ran
  // ahead of the first gate check, destroying a pre-existing rr_restore_test
  // and only then failing.
  await guardDestructiveSetup(pool);
  adminClient = new pg.Client({ connectionString: adminUrl.toString() });
  await adminClient.connect();
  await adminClient.query('DROP DATABASE IF EXISTS rr_restore_test WITH (FORCE)');
  await adminClient.query('CREATE DATABASE rr_restore_test');
  // idleTimeoutMillis: 0 keeps every client countable for endPoolFully
  // (pool-drain.ts): pg-pool's idle timer would otherwise remove — and start
  // closing — a client before the drain snapshots totalCount.
  restorePool = new pg.Pool({ connectionString: restoreUrl.toString(), idleTimeoutMillis: 0 });
  // Minimal legacy tables (no identity columns needed; nothing inserts into them
  // after the mirror) then the RR-8 schema, then the restored state itself.
  await restorePool.query(`CREATE TABLE users (id bigint PRIMARY KEY, email_hmac text, role text);
    CREATE TABLE recruiters (id bigint PRIMARY KEY, name text, public_slug text);
    CREATE TABLE companies (id bigint PRIMARY KEY, name text)`);
  await restorePool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
  await restorePool.query(RESTORE_STATE);
  tempDir = await mkdtemp(join(tmpdir(), 'rr11-replay-'));
  // The live store needs the schema too (a standalone run of this file must not
  // depend on other files having applied it).
  await dropTestTables(pool);
  await pool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
}, 120_000);

afterAll(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  // Drain before the FORCE drop below: a bare pool.end() resolves before the
  // client sockets have closed, and the drop would kill a still-live backend
  // whose FATAL 57P01 comes back as an uncaught pool error (PR #91 CI run
  // 51944042200: every test passed, the runner still exited 1).
  if (restorePool) await endPoolFully(restorePool);
  // adminClient exists only if beforeAll passed the gate, so a refusal leaves
  // the cluster untouched instead of throwing on the way out.
  if (adminClient) {
    await adminClient.query('DROP DATABASE IF EXISTS rr_restore_test WITH (FORCE)');
    await adminClient.end();
  }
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
    // pg timestamps carry microseconds but a JS Date only milliseconds, so a
    // write in the same millisecond as the backup marker below would slip past
    // the ms-precise --since and pollute the exact-delta assertions. Keep a gap.
    await new Promise(resolve => setTimeout(resolve, 5));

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
    expect(capture.schema).toBe('rr11-moderation-log/2');
    expect(capture.rows.moderationDecisions.map(d => d.id)).toEqual([4, 5]);
    expect(capture.rows.replyDecisions).toEqual([]);
    expect(capture.rows.quarantines.map(q => q.reason)).toEqual(['rehearsal spam']);
    expect(capture.rows.auditActions.map(a => a.action))
      .toEqual(['permanent_delete', 'quarantine', 'quarantine_lift']);
    expect(capture.sha256).toMatch(/^[0-9a-f]{64}$/);

    // The plain restore still contains the review that was hard-deleted after the
    // backup — that resurrection is exactly what the replay must undo.
    const resurrected = await restorePool.query(`SELECT status FROM rr8_reviews WHERE id = $1`, [r3]);
    expect(resurrected.rows[0].status).toBe('approved');

    const { stdout } = await spawnCli(replayScript, ['--log', logPath, '--actor', '6'], restoreUrl);
    expect(stdout).toContain('inserted 2 decisions, 0 reply decisions, 1 quarantines, 3 audit actions');
    expect(stdout).toContain('2 status updates, 1 demotions, 1 deletions, 0 reply status updates');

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
        inserted: { moderationDecisions: 2, replyDecisions: 0, quarantines: 1, auditActions: 3 },
        effects: { deletions: 1, demotions: 1, statusUpdates: 2, replyStatusUpdates: 0 } } },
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
    expect(captureOut).toContain('0 decisions, 0 reply decisions, 0 quarantines, 0 audit actions');
    const empty = JSON.parse(await readFile(emptyPath, 'utf8'));
    expect(empty.rows).toEqual({ moderationDecisions: [], replyDecisions: [], quarantines: [], auditActions: [] });

    const before = await restorePool.query(`SELECT count(*)::int AS count FROM rr8_audit_actions WHERE action = 'restore_replay'`);
    const { stdout } = await spawnCli(replayScript, ['--log', emptyPath, '--actor', '6'], restoreUrl);
    expect(stdout).toContain('inserted 0 decisions, 0 reply decisions, 0 quarantines, 0 audit actions');
    expect(stdout).toContain('0 status updates, 0 demotions, 0 deletions');
    const after = await restorePool.query(`SELECT notes FROM rr8_audit_actions WHERE action = 'restore_replay' ORDER BY id`);
    expect(after.rows.length).toBe(before.rows[0].count + 1);
    expect(after.rows[after.rows.length - 1].notes.sha256).toBe(empty.sha256);
    // And re-replaying the same empty log is refused like any other duplicate.
    const again = await spawnCli(replayScript, ['--log', emptyPath, '--actor', '6'], restoreUrl).catch(error => error);
    expect(again.code).toBe(1);
    expect(String(again.stderr)).toContain('already replayed');
  }, 120_000);

it('replays a pre-backup quarantine that was lifted after the backup, and gates traffic until the replay commits',
  async () => {
    // The audited failure this pins: a quarantine that started BEFORE the backup
    // and was lifted after it. The lift is an UPDATE of an old rr8_quarantines row,
    // so the old capture (quarantined_at > since only) missed it and the old insert
    // (ON CONFLICT DO NOTHING) ignored it, leaving the restored copy quarantined
    // forever — the re-approved review stayed excluded and the public numbers
    // diverged from live. The probe reproduces the finding end to end.
    await resetDb();
    const recruiter = await insertRecruiter({ name: 'Synthetic Name', slug: 'RR-0001' });
    const users = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
      SELECT 'rr8-lift-' || n, CASE WHEN n = 8 THEN 'moderator' ELSE 'candidate' END, now(), now()
      FROM generate_series(1, 8) n RETURNING id`);
    const candidates: Actor[] = users.rows.slice(0, 7).map(row => ({ userId: Number(row.id), role: 'candidate' }));
    const moderator: Actor = { userId: Number(users.rows[7].id), role: 'moderator' };
    const ratings = [4, 5, 4, 3, 5, 3, 4];
    const reviews: number[] = [];
    for (let i = 0; i < 7; i++) reviews.push(await submit(candidates[i], recruiter, score(ratings[i])));
    for (const id of reviews) await moderate(moderator, id, 'approve');
    // BEFORE the backup: contributor 1 is quarantined, so review 1 leaves the
    // public aggregates and sits pending at backup time.
    await quarantine(moderator, candidates[0].userId, 'rehearsal probe');
    expect(reviews).toEqual([1, 2, 3, 4, 5, 6, 7]); // ids match the restored mirror below
    // Same-millisecond hazard: keep the pre-backup quarantine out of the capture
    // (pg microseconds vs the ms-precise --since), so the delta stays exact.
    await new Promise(resolve => setTimeout(resolve, 5));

    const backupAt = (await pool.query('SELECT clock_timestamp() AS t')).rows[0].t as Date;
    // AFTER the backup: the quarantine is lifted, review 1 is re-approved, and
    // review 2 is permanently deleted. Live ends with six approved reviews and
    // no active quarantine.
    await liftQuarantine(moderator, candidates[0].userId);
    await moderate(moderator, reviews[0], 'approve');
    await permanentlyDelete(moderator, reviews[1]);

    // The restored backup: the same backup-time state mirrored with the same ids
    // the live store produced (review 1 pending from the pre-backup quarantine).
    await adminClient.query('DROP DATABASE IF EXISTS rr_lift_test WITH (FORCE)');
    await adminClient.query('CREATE DATABASE rr_lift_test');
    const liftUrl = new URL(testUrl);
    liftUrl.pathname = '/rr_lift_test';
    // idleTimeoutMillis: 0 keeps every client countable for endPoolFully (pool-drain.ts).
    const liftPool = new pg.Pool({ connectionString: liftUrl.toString(), idleTimeoutMillis: 0 });
    try {
      await liftPool.query(`CREATE TABLE users (id bigint PRIMARY KEY, email_hmac text, role text)`);
      await liftPool.query(`CREATE TABLE recruiters (id bigint PRIMARY KEY, name text, public_slug text, company_id bigint);
        CREATE TABLE companies (id bigint PRIMARY KEY, name text);
        CREATE TABLE profile_claims (id bigserial PRIMARY KEY, recruiter_id bigint NOT NULL, user_id bigint NOT NULL,
          verification_method text NOT NULL, verified_at timestamptz, revoked_at timestamptz,
          created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`);
      await liftPool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
      await liftPool.query(`INSERT INTO users (id, email_hmac, role) VALUES
        (1, 'rr8-lift-1', 'candidate'), (2, 'rr8-lift-2', 'candidate'), (3, 'rr8-lift-3', 'candidate'),
        (4, 'rr8-lift-4', 'candidate'), (5, 'rr8-lift-5', 'candidate'), (6, 'rr8-lift-6', 'candidate'),
        (7, 'rr8-lift-7', 'candidate'), (8, 'rr8-lift-8', 'moderator');
        INSERT INTO recruiters (id, name, public_slug) VALUES (1, 'Synthetic Name', 'RR-0001');
        INSERT INTO rr8_slots (id, recruiter_id, contributor_id)
          OVERRIDING SYSTEM VALUE VALUES (1, 1, 1), (2, 1, 2), (3, 1, 3), (4, 1, 4),
          (5, 1, 5), (6, 1, 6), (7, 1, 7);
        INSERT INTO rr8_submissions (id, contributor_id)
          OVERRIDING SYSTEM VALUE VALUES (1, 1), (2, 2), (3, 3), (4, 4), (5, 5), (6, 6), (7, 7);
        INSERT INTO rr8_reviews (id, slot_id, rating, status) OVERRIDING SYSTEM VALUE VALUES
          (1, 1, 4, 'pending'), (2, 2, 5, 'approved'), (3, 3, 4, 'approved'), (4, 4, 3, 'approved'),
          (5, 5, 5, 'approved'), (6, 6, 3, 'approved'), (7, 7, 4, 'approved');
        UPDATE rr8_slots SET current_review_id = id;
        INSERT INTO rr8_metrics (review_id, dimension, score) VALUES
          (1, 'responsiveness', 4), (2, 'responsiveness', 5), (3, 'responsiveness', 4),
          (4, 'responsiveness', 3), (5, 'responsiveness', 5), (6, 'responsiveness', 3),
          (7, 'responsiveness', 4);
        INSERT INTO rr8_moderation_decisions (id, review_id, moderator_id, decision, decided_at)
          OVERRIDING SYSTEM VALUE VALUES
          (1, 1, 8, 'approve', now() - interval '3 minutes'), (2, 2, 8, 'approve', now() - interval '3 minutes'),
          (3, 3, 8, 'approve', now() - interval '3 minutes'), (4, 4, 8, 'approve', now() - interval '3 minutes'),
          (5, 5, 8, 'approve', now() - interval '3 minutes'), (6, 6, 8, 'approve', now() - interval '3 minutes'),
          (7, 7, 8, 'approve', now() - interval '3 minutes');
        INSERT INTO rr8_quarantines (id, user_id, reason, quarantined_by, quarantined_at)
          OVERRIDING SYSTEM VALUE VALUES (1, 1, 'rehearsal probe', 8, now() - interval '2 minutes');
        INSERT INTO rr8_audit_actions (id, action, actor_id, subject_type, subject_id, notes, created_at)
          OVERRIDING SYSTEM VALUE VALUES
          (1, 'quarantine', 8, 'User', 1, '{"reason":"rehearsal probe","demoted":1}', now() - interval '2 minutes');
        SELECT setval(pg_get_serial_sequence('rr8_slots', 'id'), 7),
               setval(pg_get_serial_sequence('rr8_submissions', 'id'), 7),
               setval(pg_get_serial_sequence('rr8_reviews', 'id'), 7),
               setval(pg_get_serial_sequence('rr8_moderation_decisions', 'id'), 7),
               setval(pg_get_serial_sequence('rr8_quarantines', 'id'), 1),
               setval(pg_get_serial_sequence('rr8_audit_actions', 'id'), 1)`);
      // What restore.sh stamps: the restored database is not servable until a
      // replay commits and clears the marker.
      await liftPool.query(`CREATE TABLE rr_restore_pending (
        backup text NOT NULL, backup_sha256 text NOT NULL, restored_at timestamptz NOT NULL DEFAULT clock_timestamp());
        INSERT INTO rr_restore_pending (backup, backup_sha256) VALUES ('probe.gpg', 'deadbeef')`);
      const gate = await spawnCli(verifyScript, ['--require-replay'], liftUrl).catch(error => error);
      expect(gate.code).toBe(1);
      expect(String(gate.stderr)).toContain('awaiting moderation replay');
      const warn = await spawnCli(verifyScript, [], liftUrl);
      expect(warn.stderr).toContain('awaiting moderation replay');
      expect(warn.stderr).toContain('no problems');

      const logPath = join(tempDir, 'lift-delta.json');
      await spawnCli(captureScript, ['--since', new Date(backupAt).toISOString(), '--out', logPath], testUrl);
      const capture: ModerationLogCapture = JSON.parse(await readFile(logPath, 'utf8'));
      // The fix under test: the pre-backup quarantine IS captured, because its
      // lift happened after the backup. The old capture selected
      // quarantined_at > since only and missed this row entirely.
      expect(capture.rows.moderationDecisions.map(d => d.id)).toEqual([8]);
      expect(capture.rows.quarantines).toHaveLength(1);
      const lifted = capture.rows.quarantines[0];
      expect(lifted.userId).toBe(1);
      expect(lifted.reason).toBe('rehearsal probe');
      expect(lifted.liftedAt).not.toBeNull();
      expect(new Date(lifted.quarantinedAt).getTime()).toBeLessThan(new Date(capture.since).getTime());
      expect(capture.rows.auditActions.map(a => a.action)).toEqual(['quarantine_lift', 'permanent_delete']);

      const { stdout } = await spawnCli(replayScript, ['--log', logPath, '--actor', '8'], liftUrl);
      // The quarantine row conflicted with the restored copy and was upserted
      // (its lift columns refreshed) rather than inserted and ignored.
      expect(stdout).toContain('inserted 1 decisions, 0 reply decisions, 1 quarantines, 2 audit actions');
      expect(stdout).toContain('re-applied 1 status updates, 0 demotions, 1 deletions');
      expect(stdout).toContain('cleared 1 rr_restore_pending marker(s)');

      // The restored database now matches the live end state: review 1 approved
      // (its lift and re-approval survived), review 2 gone, and the same public
      // numbers live serves — no active quarantine either side.
      const reviewsState = (p: pg.Pool) => p.query('SELECT id::int, status FROM rr8_reviews ORDER BY id');
      expect((await reviewsState(liftPool)).rows).toEqual((await reviewsState(pool)).rows);
      expect((await reviewsState(liftPool)).rows).toEqual([
        { id: 1, status: 'approved' }, { id: 3, status: 'approved' }, { id: 4, status: 'approved' },
        { id: 5, status: 'approved' }, { id: 6, status: 'approved' }, { id: 7, status: 'approved' },
      ]);
      const quarantines = (p: pg.Pool) =>
        p.query('SELECT id::int, user_id::int, reason, lifted_at IS NOT NULL AS lifted FROM rr8_quarantines ORDER BY id');
      expect((await quarantines(liftPool)).rows).toEqual((await quarantines(pool)).rows);
      expect((await quarantines(liftPool)).rows).toEqual([{ id: 1, user_id: 1, reason: 'rehearsal probe', lifted: true }]);
      const publicNumbers = (p: pg.Pool) => p.query(`SELECT count(*)::int AS count, avg(rating)::float AS average
        FROM rr8_reviews r JOIN rr8_slots s ON s.current_review_id = r.id AND r.slot_id = s.id
        WHERE r.status = 'approved' AND s.recruiter_id = 1
          AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q
            WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)`);
      expect((await publicNumbers(liftPool)).rows).toEqual((await publicNumbers(pool)).rows);
      expect((await publicNumbers(liftPool)).rows).toEqual([{ count: 6, average: 23 / 6 }]);
      expect((await liftPool.query('SELECT count(*)::int AS n FROM rr_restore_pending')).rows[0].n).toBe(0);
      // The traffic gate passes now that the replay has committed.
      const gateAfter = await spawnCli(verifyScript, ['--require-replay'], liftUrl);
      expect(gateAfter.stderr).toContain('no problems');
    } finally {
      // Drain before the FORCE drop: endPoolFully waits for the sockets to
      // actually close so the drop cannot kill a mid-close backend.
      await endPoolFully(liftPool);
      await adminClient.query('DROP DATABASE IF EXISTS rr_lift_test WITH (FORCE)');
    }
  }, 120_000);

it('keeps a pre-backup re-approval made under a still-active quarantine, replaying only the lift', async () => {
    // The audited failure this pins: replay turned EVERY captured quarantine row
    // into a demotion event, including one captured only because of its post-backup
    // lift. Its quarantined_at predates the backup, so the restored copy already
    // contains that demotion — and if the moderator re-approved the review while
    // the quarantine was still active (moderate() allows it), that approval is in
    // the copy too but predates the capture, so replaying the old demotion
    // reverted the approval and the public numbers diverged from live.
    await resetDb();
    const recruiter = await insertRecruiter({ name: 'Synthetic Name', slug: 'RR-0001' });
    const users = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
      SELECT 'rr8-reapprove-' || n, CASE WHEN n = 8 THEN 'moderator' ELSE 'candidate' END, now(), now()
      FROM generate_series(1, 8) n RETURNING id`);
    const candidates: Actor[] = users.rows.slice(0, 7).map(row => ({ userId: Number(row.id), role: 'candidate' }));
    const moderator: Actor = { userId: Number(users.rows[7].id), role: 'moderator' };
    const ratings = [4, 5, 4, 3, 5, 3, 4];
    const reviews: number[] = [];
    for (let i = 0; i < 7; i++) reviews.push(await submit(candidates[i], recruiter, score(ratings[i])));
    for (const id of reviews) await moderate(moderator, id, 'approve');
    // BEFORE the backup: contributor 1 is quarantined (review 1 demoted to
    // pending), then the moderator re-approves review 1 while the quarantine is
    // still active. At backup time review 1 is approved under an active quarantine.
    await quarantine(moderator, candidates[0].userId, 'rehearsal probe');
    await moderate(moderator, reviews[0], 'approve');
    expect(reviews).toEqual([1, 2, 3, 4, 5, 6, 7]); // ids match the restored mirror below
    // --since truncates to the second in the runbook (backup.sh prints date -u
    // +%S), so keep more than a second between the pre-backup approval and the
    // backup: without the gap the same-second approval sneaks into the capture
    // and masks the bug the test must expose.
    await new Promise(resolve => setTimeout(resolve, 1100));
    const backupAt = (await pool.query('SELECT clock_timestamp() AS t')).rows[0].t as Date;
    // AFTER the backup: the quarantine is lifted and review 2 is permanently
    // deleted. Live ends with six approved reviews, including the re-approved
    // review 1, and no active quarantine.
    await liftQuarantine(moderator, candidates[0].userId);
    await permanentlyDelete(moderator, reviews[1]);

    // The restored backup: the backup-time state mirrored with the same ids the
    // live store produced — review 1 APPROVED under the active quarantine (the
    // re-approval predates the backup), decision 8 recording it.
    await adminClient.query('DROP DATABASE IF EXISTS rr_reapprove_test WITH (FORCE)');
    await adminClient.query('CREATE DATABASE rr_reapprove_test');
    const reapproveUrl = new URL(testUrl);
    reapproveUrl.pathname = '/rr_reapprove_test';
    // idleTimeoutMillis: 0 keeps every client countable for endPoolFully (pool-drain.ts).
    const reapprovePool = new pg.Pool({ connectionString: reapproveUrl.toString(), idleTimeoutMillis: 0 });
    try {
      await reapprovePool.query(`CREATE TABLE users (id bigint PRIMARY KEY, email_hmac text, role text)`);
      await reapprovePool.query(`CREATE TABLE recruiters (id bigint PRIMARY KEY, name text, public_slug text, company_id bigint);
        CREATE TABLE companies (id bigint PRIMARY KEY, name text)`);
      await reapprovePool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
      await reapprovePool.query(`INSERT INTO users (id, email_hmac, role) VALUES
        (1, 'rr8-reapprove-1', 'candidate'), (2, 'rr8-reapprove-2', 'candidate'), (3, 'rr8-reapprove-3', 'candidate'),
        (4, 'rr8-reapprove-4', 'candidate'), (5, 'rr8-reapprove-5', 'candidate'), (6, 'rr8-reapprove-6', 'candidate'),
        (7, 'rr8-reapprove-7', 'candidate'), (8, 'rr8-reapprove-8', 'moderator');
        INSERT INTO recruiters (id, name, public_slug) VALUES (1, 'Synthetic Name', 'RR-0001');
        INSERT INTO rr8_slots (id, recruiter_id, contributor_id)
          OVERRIDING SYSTEM VALUE VALUES (1, 1, 1), (2, 1, 2), (3, 1, 3), (4, 1, 4),
          (5, 1, 5), (6, 1, 6), (7, 1, 7);
        INSERT INTO rr8_submissions (id, contributor_id)
          OVERRIDING SYSTEM VALUE VALUES (1, 1), (2, 2), (3, 3), (4, 4), (5, 5), (6, 6), (7, 7);
        INSERT INTO rr8_reviews (id, slot_id, rating, status) OVERRIDING SYSTEM VALUE VALUES
          (1, 1, 4, 'approved'), (2, 2, 5, 'approved'), (3, 3, 4, 'approved'), (4, 4, 3, 'approved'),
          (5, 5, 5, 'approved'), (6, 6, 3, 'approved'), (7, 7, 4, 'approved');
        UPDATE rr8_slots SET current_review_id = id;
        INSERT INTO rr8_metrics (review_id, dimension, score) VALUES
          (1, 'responsiveness', 4), (2, 'responsiveness', 5), (3, 'responsiveness', 4),
          (4, 'responsiveness', 3), (5, 'responsiveness', 5), (6, 'responsiveness', 3),
          (7, 'responsiveness', 4);
        INSERT INTO rr8_moderation_decisions (id, review_id, moderator_id, decision, decided_at)
          OVERRIDING SYSTEM VALUE VALUES
          (1, 1, 8, 'approve', now() - interval '3 minutes'), (2, 2, 8, 'approve', now() - interval '3 minutes'),
          (3, 3, 8, 'approve', now() - interval '3 minutes'), (4, 4, 8, 'approve', now() - interval '3 minutes'),
          (5, 5, 8, 'approve', now() - interval '3 minutes'), (6, 6, 8, 'approve', now() - interval '3 minutes'),
          (7, 7, 8, 'approve', now() - interval '3 minutes'),
          (8, 1, 8, 'approve', now() - interval '2 minutes');
        INSERT INTO rr8_quarantines (id, user_id, reason, quarantined_by, quarantined_at)
          OVERRIDING SYSTEM VALUE VALUES (1, 1, 'rehearsal probe', 8, now() - interval '2 minutes');
        INSERT INTO rr8_audit_actions (id, action, actor_id, subject_type, subject_id, notes, created_at)
          OVERRIDING SYSTEM VALUE VALUES
          (1, 'quarantine', 8, 'User', 1, '{"reason":"rehearsal probe","demoted":1}', now() - interval '2 minutes');
        SELECT setval(pg_get_serial_sequence('rr8_slots', 'id'), 7),
               setval(pg_get_serial_sequence('rr8_submissions', 'id'), 7),
               setval(pg_get_serial_sequence('rr8_reviews', 'id'), 7),
               setval(pg_get_serial_sequence('rr8_moderation_decisions', 'id'), 8),
               setval(pg_get_serial_sequence('rr8_quarantines', 'id'), 1),
               setval(pg_get_serial_sequence('rr8_audit_actions', 'id'), 1)`);
      // What restore.sh stamps: the restored database is not servable until a
      // replay commits and clears the marker.
      await reapprovePool.query(`CREATE TABLE rr_restore_pending (
        backup text NOT NULL, backup_sha256 text NOT NULL, restored_at timestamptz NOT NULL DEFAULT clock_timestamp());
        INSERT INTO rr_restore_pending (backup, backup_sha256) VALUES ('probe.gpg', 'deadbeef')`);

      const logPath = join(tempDir, 'reapprove-delta.json');
      await spawnCli(captureScript, ['--since', new Date(backupAt).toISOString(), '--out', logPath], testUrl);
      const capture: ModerationLogCapture = JSON.parse(await readFile(logPath, 'utf8'));
      // The capture holds the quarantine row only because of its post-backup
      // lift — its quarantined_at predates the backup — and the pre-backup
      // re-approval (decision 8) is correctly absent: it is already in the copy.
      expect(capture.rows.moderationDecisions).toEqual([]);
      expect(capture.rows.quarantines).toHaveLength(1);
      const lifted = capture.rows.quarantines[0];
      expect(lifted.userId).toBe(1);
      expect(new Date(lifted.quarantinedAt).getTime()).toBeLessThan(new Date(capture.since).getTime());
      expect(new Date(lifted.liftedAt ?? 0).getTime()).toBeGreaterThan(new Date(capture.since).getTime());
      expect(capture.rows.auditActions.map(a => a.action)).toEqual(['quarantine_lift', 'permanent_delete']);

      const { stdout } = await spawnCli(replayScript, ['--log', logPath, '--actor', '8'], reapproveUrl);
      // The quarantine row is upserted (lift columns refreshed) but its demotion
      // is NOT re-applied: 0 demotions is the fix under test. The old replay
      // printed 1 demotions and reverted the pre-backup re-approval.
      expect(stdout).toContain('inserted 0 decisions, 0 reply decisions, 1 quarantines, 2 audit actions');
      expect(stdout).toContain('re-applied 0 status updates, 0 demotions, 1 deletions');
      expect(stdout).toContain('cleared 1 rr_restore_pending marker(s)');

      // The restored database matches the live end state: the re-approved
      // review 1 still approved, review 2 gone, quarantine lifted, and the same
      // public numbers live serves.
      const reviewsState = (p: pg.Pool) => p.query('SELECT id::int, status FROM rr8_reviews ORDER BY id');
      expect((await reviewsState(reapprovePool)).rows).toEqual((await reviewsState(pool)).rows);
      expect((await reviewsState(reapprovePool)).rows).toEqual([
        { id: 1, status: 'approved' }, { id: 3, status: 'approved' }, { id: 4, status: 'approved' },
        { id: 5, status: 'approved' }, { id: 6, status: 'approved' }, { id: 7, status: 'approved' },
      ]);
      const quarantines = (p: pg.Pool) =>
        p.query('SELECT id::int, user_id::int, reason, lifted_at IS NOT NULL AS lifted FROM rr8_quarantines ORDER BY id');
      expect((await quarantines(reapprovePool)).rows).toEqual((await quarantines(pool)).rows);
      expect((await quarantines(reapprovePool)).rows).toEqual([{ id: 1, user_id: 1, reason: 'rehearsal probe', lifted: true }]);
      const publicNumbers = (p: pg.Pool) => p.query(`SELECT count(*)::int AS count, avg(rating)::float AS average
        FROM rr8_reviews r JOIN rr8_slots s ON s.current_review_id = r.id AND r.slot_id = s.id
        WHERE r.status = 'approved' AND s.recruiter_id = 1
          AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q
            WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)`);
      expect((await publicNumbers(reapprovePool)).rows).toEqual((await publicNumbers(pool)).rows);
      expect((await publicNumbers(reapprovePool)).rows).toEqual([{ count: 6, average: 23 / 6 }]);
      expect((await reapprovePool.query('SELECT count(*)::int AS n FROM rr_restore_pending')).rows[0].n).toBe(0);
    } finally {
      // Drain before the FORCE drop: endPoolFully waits for the sockets to
      // actually close so the drop cannot kill a mid-close backend.
      await endPoolFully(reapprovePool);
      await adminClient.query('DROP DATABASE IF EXISTS rr_reapprove_test WITH (FORCE)');
    }
  }, 120_000);

it('replays a post-backup recruiter-response hide and still replays pre-RR-15 /1 logs', async () => {
  // Live: an approved review carries an APPROVED recruiter response at backup
  // time; the moderator hides it afterwards. A plain restore resurrects the
  // response as public — the replay must re-hide it on the copy.
  await resetDb();
  const recruiter = await insertRecruiter({ name: 'Synthetic Name', slug: 'RR-0001' });
  const users = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
    SELECT 'rr8-reply-' || n,
           CASE WHEN n = 1 THEN 'candidate' WHEN n = 2 THEN 'recruiter' ELSE 'moderator' END, now(), now()
    FROM generate_series(1, 3) n RETURNING id`);
  const candidate: Actor = { userId: Number(users.rows[0].id), role: 'candidate' };
  const moderator: Actor = { userId: Number(users.rows[2].id), role: 'moderator' };
  await pool.query(`INSERT INTO profile_claims (recruiter_id, user_id, verification_method, verified_at, created_at, updated_at)
    VALUES ($1, $2, 'li', now(), now(), now())`, [recruiter, Number(users.rows[1].id)]);
  const review = await submit(candidate, recruiter, score(4));
  await moderate(moderator, review, 'approve');
  // RR-15's reply surfaces sit behind the publication threshold, so the live
  // store needs five distinct approved contributors (ids 4-7 plus the first
  // candidate, matching the mirror below) before the owner can answer.
  for (let n = 4; n <= 7; n++) {
    const extra = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
      VALUES ('rr8-reply-' || $1, 'candidate', now(), now()) RETURNING id`, [n]);
    const extraReview = await submit({ userId: Number(extra.rows[0].id), role: 'candidate' }, recruiter, score(4));
    await moderate(moderator, extraReview, 'approve');
  }
  const token = (await replyTokens([review])).get(review)!;
  const reply = await submitReply({ userId: Number(users.rows[1].id) }, token, 'extenuating_circumstances');
  await moderateReply(moderator, reply, 'approve');
  expect([review, reply]).toEqual([1, 1]); // ids match the mirrors below
  // Same-millisecond hazard: keep the pre-backup approval out of the capture
  // (pg microseconds vs the ms-precise --since), so the delta stays exact.
  await new Promise(resolve => setTimeout(resolve, 5));
  const backupAt = (await pool.query('SELECT clock_timestamp() AS t')).rows[0].t as Date;
  await moderateReply(moderator, reply, 'hide');

  const logPath = join(tempDir, 'reply-delta.json');
  await spawnCli(captureScript, ['--since', new Date(backupAt).toISOString(), '--out', logPath], testUrl);
  const capture: ModerationLogCapture = JSON.parse(await readFile(logPath, 'utf8'));
  // Exactly the post-backup delta: one reply decision (the hide) with its audit
  // action, and nothing else — the pre-backup approval stays only in the copy.
  expect(capture.schema).toBe('rr11-moderation-log/2');
  expect(capture.rows.moderationDecisions).toEqual([]);
  expect(capture.rows.replyDecisions.map(d => d.id)).toEqual([2]);
  expect(capture.rows.replyDecisions[0]).toMatchObject(
    { replyId: reply, moderatorId: moderator.userId, decision: 'hide' });
  expect(capture.rows.quarantines).toEqual([]);
  expect(capture.rows.auditActions.map(a => a.action)).toEqual(['reply_hide']);

  // The backup-time state, mirrored with the same ids the live store produced:
  // five distinct approved contributors (so the listing publishes and the reply
  // surfaces are open), review 1 approved and the response APPROVED — public,
  // exactly what a plain restore resurrects.
  const REPLY_MIRROR = `
INSERT INTO users (id, email_hmac, role) VALUES
  (1, 'rr8-reply-1', 'candidate'), (2, 'rr8-reply-2', 'recruiter'), (3, 'rr8-reply-3', 'moderator'),
  (4, 'rr8-reply-4', 'candidate'), (5, 'rr8-reply-5', 'candidate'),
  (6, 'rr8-reply-6', 'candidate'), (7, 'rr8-reply-7', 'candidate');
INSERT INTO recruiters (id, name, public_slug) VALUES (1, 'Synthetic Name', 'RR-0001');
INSERT INTO profile_claims (recruiter_id, user_id, verification_method, verified_at, created_at, updated_at)
  VALUES (1, 2, 'li', now() - interval '3 minutes', now() - interval '3 minutes', now() - interval '3 minutes');
INSERT INTO rr8_slots (id, recruiter_id, contributor_id) OVERRIDING SYSTEM VALUE VALUES
  (1, 1, 1), (2, 1, 4), (3, 1, 5), (4, 1, 6), (5, 1, 7);
INSERT INTO rr8_submissions (id, contributor_id) OVERRIDING SYSTEM VALUE VALUES
  (1, 1), (2, 4), (3, 5), (4, 6), (5, 7);
INSERT INTO rr8_reviews (id, slot_id, rating, status) OVERRIDING SYSTEM VALUE VALUES
  (1, 1, 4, 'approved'), (2, 2, 4, 'approved'), (3, 3, 4, 'approved'), (4, 4, 4, 'approved'), (5, 5, 4, 'approved');
UPDATE rr8_slots SET current_review_id = id;
INSERT INTO rr8_metrics (review_id, dimension, score) VALUES
  (1, 'responsiveness', 4), (2, 'responsiveness', 4), (3, 'responsiveness', 4),
  (4, 'responsiveness', 4), (5, 'responsiveness', 4);
INSERT INTO rr8_moderation_decisions (id, review_id, moderator_id, decision, decided_at)
  OVERRIDING SYSTEM VALUE VALUES (1, 1, 3, 'approve', now() - interval '3 minutes');
INSERT INTO rr8_replies (id, review_id, author_id, kind, status)
  OVERRIDING SYSTEM VALUE VALUES (1, 1, 2, 'extenuating_circumstances', 'approved');
INSERT INTO rr8_reply_decisions (id, reply_id, moderator_id, decision, decided_at)
  OVERRIDING SYSTEM VALUE VALUES (1, 1, 3, 'approve', now() - interval '2 minutes');
SELECT setval(pg_get_serial_sequence('rr8_slots', 'id'), 5),
       setval(pg_get_serial_sequence('rr8_submissions', 'id'), 5),
       setval(pg_get_serial_sequence('rr8_reviews', 'id'), 5),
       setval(pg_get_serial_sequence('rr8_moderation_decisions', 'id'), 1),
       setval(pg_get_serial_sequence('rr8_replies', 'id'), 1),
       setval(pg_get_serial_sequence('rr8_reply_decisions', 'id'), 1);`;
  const createMirror = async (name: string) => {
    await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await adminClient.query(`CREATE DATABASE ${name}`);
    const url = new URL(testUrl);
    url.pathname = `/${name}`;
    // idleTimeoutMillis: 0 keeps every client countable for endPoolFully (pool-drain.ts).
    const mirrorPool = new pg.Pool({ connectionString: url.toString(), idleTimeoutMillis: 0 });
    await mirrorPool.query(`CREATE TABLE users (id bigint PRIMARY KEY, email_hmac text, role text)`);
    await mirrorPool.query(`CREATE TABLE recruiters (id bigint PRIMARY KEY, name text, public_slug text, company_id bigint);
      CREATE TABLE companies (id bigint PRIMARY KEY, name text);
      CREATE TABLE profile_claims (id bigserial PRIMARY KEY, recruiter_id bigint NOT NULL, user_id bigint NOT NULL,
        verification_method text NOT NULL, verified_at timestamptz, revoked_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`);
    await mirrorPool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
    await mirrorPool.query(REPLY_MIRROR);
    return { url, mirrorPool };
  };
  // The public response surface, mirroring publishedReplies()'s SQL exactly: the
  // listing publishes (five distinct approved contributors), the response is
  // approved on a slot-current approved review, its author is not quarantined,
  // and the author's claim on the listing is still verified.
  const publicReplies = (p: pg.Pool) => p.query(`WITH published_listing AS (
      SELECT s.recruiter_id FROM rr8_slots s
      JOIN rr8_reviews r ON r.id = s.current_review_id AND r.slot_id = s.id
      JOIN recruiters rec ON rec.id = s.recruiter_id AND rec.public_slug = 'RR-0001'
      WHERE r.status = 'approved'
        AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q
          WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)
      GROUP BY s.recruiter_id HAVING COUNT(DISTINCT s.contributor_id) >= 5
    )
    SELECT rep.kind
    FROM rr8_replies rep
    JOIN rr8_reviews r ON r.id = rep.review_id AND r.status = 'approved'
    JOIN rr8_slots s ON s.id = r.slot_id AND s.current_review_id = r.id
    JOIN published_listing pl ON pl.recruiter_id = s.recruiter_id
    WHERE rep.status = 'approved'
      AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q
        WHERE q.user_id = rep.author_id AND q.lifted_at IS NULL)
      AND EXISTS (SELECT 1 FROM profile_claims pc
        WHERE pc.user_id = rep.author_id AND pc.recruiter_id = s.recruiter_id
          AND pc.verified_at IS NOT NULL AND pc.revoked_at IS NULL)`);
  const replyState = (p: pg.Pool) =>
    p.query(`SELECT id::int, review_id::int, author_id::int, status FROM rr8_replies ORDER BY id`);
  const replyDecisions = (p: pg.Pool) =>
    p.query(`SELECT id::int, reply_id::int, moderator_id::int, decision FROM rr8_reply_decisions ORDER BY id`);

  // Replay onto the first mirror: the resurrected response is hidden again.
  const { url: hideUrl, mirrorPool: hidePool } = await createMirror('rr_reply_test');
  try {
    expect((await publicReplies(hidePool)).rows)
      .toEqual([{ kind: 'extenuating_circumstances' }]); // the resurrection
    const { stdout } = await spawnCli(replayScript, ['--log', logPath, '--actor', '3'], hideUrl);
    expect(stdout).toContain('inserted 0 decisions, 1 reply decisions, 0 quarantines, 1 audit actions');
    expect(stdout).toContain('re-applied 0 status updates, 0 demotions, 0 deletions, 1 reply status updates');
    expect((await replyState(hidePool)).rows).toEqual((await replyState(pool)).rows);
    expect((await replyDecisions(hidePool)).rows).toEqual((await replyDecisions(pool)).rows);
    expect((await replyState(hidePool)).rows).toEqual([{ id: 1, review_id: 1, author_id: 2, status: 'hidden' }]);
    expect((await publicReplies(hidePool)).rows).toEqual([]);
    const provenance = await hidePool.query(`SELECT notes FROM rr8_audit_actions WHERE action = 'restore_replay'`);
    expect(provenance.rows[0].notes).toMatchObject({
      inserted: { moderationDecisions: 0, replyDecisions: 1, quarantines: 0, auditActions: 1 },
      effects: { deletions: 0, demotions: 0, statusUpdates: 0, replyStatusUpdates: 1 },
    });
    // The reply-decision sequence was advanced past the replayed row.
    const next = await hidePool.query(`INSERT INTO rr8_reply_decisions (reply_id, moderator_id, decision)
      VALUES (1, 3, 'unhide') RETURNING id`);
    expect(Number(next.rows[0].id)).toBeGreaterThan(2);
    // The fingerprint covers the reply tables and stays clean on the mirror.
    const verify = await spawnCli(verifyScript, [], hideUrl);
    expect(verify.stderr).toContain('no problems');
  } finally {
    // Drain before the FORCE drop: endPoolFully waits for the sockets to
    // actually close so the drop cannot kill a mid-close backend.
    await endPoolFully(hidePool);
    await adminClient.query('DROP DATABASE IF EXISTS rr_reply_test WITH (FORCE)');
  }

  // Back-compat: a /1 log captured before replies existed replays without the
  // reply rows — the response stays as the backup had it, the honest limit of a
  // pre-RR-15 capture (its audit action still replays).
  const { url: v1Url, mirrorPool: v1Pool } = await createMirror('rr_reply_v1_test');
  try {
    const v1 = JSON.parse(await readFile(logPath, 'utf8'));
    delete v1.rows.replyDecisions;
    v1.schema = 'rr11-moderation-log/1';
    v1.sha256 = replaySha256(v1);
    const v1Path = join(tempDir, 'reply-v1.json');
    await writeFile(v1Path, JSON.stringify(v1, null, 2) + '\n');
    const { stdout } = await spawnCli(replayScript, ['--log', v1Path, '--actor', '3'], v1Url);
    expect(stdout).toContain('inserted 0 decisions, 0 reply decisions, 0 quarantines, 1 audit actions');
    expect(stdout).toContain('re-applied 0 status updates, 0 demotions, 0 deletions, 0 reply status updates');
    expect((await replyState(v1Pool)).rows)
      .toEqual([{ id: 1, review_id: 1, author_id: 2, status: 'approved' }]);
  } finally {
    // Drain before the FORCE drop: endPoolFully waits for the sockets to
    // actually close so the drop cannot kill a mid-close backend.
    await endPoolFully(v1Pool);
    await adminClient.query('DROP DATABASE IF EXISTS rr_reply_v1_test WITH (FORCE)');
  }

  // The captured decisions can also reference replies created after the backup
  // point: those replies are not restored (the documented RPO), so their
  // decisions land as history for a missing subject — rr8_reply_decisions has no
  // FK by design. Replay must bump rr8_replies' sequence past the largest
  // captured reply id, or a response written after the restore would reuse the id
  // and silently inherit the logged decisions of a lost reply.
  const orphans = JSON.parse(await readFile(logPath, 'utf8')) as ModerationLogCapture;
  orphans.rows.replyDecisions.push({ id: 3, replyId: 7, moderatorId: moderator.userId, decision: 'hide',
    decidedAt: new Date().toISOString() });
  orphans.rows.auditActions.push({ id: 3, action: 'reply_hide', actorId: moderator.userId,
    subjectType: 'Reply', subjectId: 7, notes: null, createdAt: new Date().toISOString() });
  orphans.sha256 = replaySha256(orphans);
  const orphanPath = join(tempDir, 'reply-orphan.json');
  await writeFile(orphanPath, JSON.stringify(orphans, null, 2) + '\n');
  const { url: seqUrl, mirrorPool: seqPool } = await createMirror('rr_reply_seq_test');
  try {
    await spawnCli(replayScript, ['--log', orphanPath, '--actor', '3'], seqUrl);
    // Review 2 has no live response (one per review+author), so the probe can
    // insert there; what matters is only the id the sequence hands out.
    const next = await seqPool.query(`INSERT INTO rr8_replies (review_id, author_id, kind, status)
      VALUES (2, 2, 'extenuating_circumstances', 'pending') RETURNING id`);
    expect(Number(next.rows[0].id)).toBeGreaterThan(7);
  } finally {
    // Drain before the FORCE drop: endPoolFully waits for the sockets to
    // actually close so the drop cannot kill a mid-close backend.
    await endPoolFully(seqPool);
    await adminClient.query('DROP DATABASE IF EXISTS rr_reply_seq_test WITH (FORCE)');
  }
}, 120_000);

