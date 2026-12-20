import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool, resetDb } from '../src/test/db';
import { RETENTION_DAYS, submitIntake } from './intake';
import {
  CLEANUP_LOCK_KEY, CLEANUP_INTERVAL_HOURS, maybeRunRetentionCleanup, startRetentionCleanup,
} from './cleanup-scheduler';

// RR-23: retention cleanup must run even with no traffic and no external scheduler,
// because the owner ruled out Render cron jobs (a paid type): the web service itself
// runs the cutoff at most once per throttle window, concurrency-safe across
// instances. These tests cover the permitted path (a due run purges stale private
// text and records itself) and the denied paths (a recent run throttles, a concurrent
// runner is skipped, a failure never takes the server down), plus the boundary the
// window keys on.

const run = promisify(execFile);
const rows = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;
const stateRow = () => rows('SELECT last_completed_at, last_purged FROM rr9_cleanup_state WHERE id = 1');
const intakeRows = () => rows('SELECT * FROM rr9_private_requests ORDER BY id');
const purgeEvents = () => rows("SELECT count(*)::int AS count FROM rr9_request_events WHERE action = 'purged'");

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr9_intake_events, rr9_request_events, rr9_private_requests, rr9_cleanup_state CASCADE');
  await pool.query('DROP TABLE IF EXISTS rr20_demo_owner_moderator, rr20_demo_profiles, rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches, rr8_replies, rr8_reply_decisions, rr8_reply_tokens CASCADE');
  await pool.query(await readFile(new URL('../rr8/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./rr9-schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDb();
  // Like rr9_intake_events, the cleanup state holds no FK, so resetDb's cascade from
  // the legacy tables never reaches it.
  await pool.query('DELETE FROM rr9_intake_events');
  await pool.query('DELETE FROM rr9_cleanup_state');
});
afterAll(() => pool.end());

// Backdate one submitted request past the retention window so a due run has stale
// private text to purge. Only that row: the lazy cutoff purges whatever is stale at
// submission time, so backdating anything else would fire it.
async function makeOneStale(): Promise<void> {
  await submitIntake({ user: null, peer: '198.51.100.100', kind: 'feedback', reference: '', message: 'stale message', contact: 'stale@example.net' });
  await pool.query(
    `UPDATE rr9_private_requests SET submitted_at = clock_timestamp() - make_interval(days => $1) WHERE message = 'stale message'`,
    [RETENTION_DAYS + 2]
  );
}

describe('RR-23 in-app throttled retention cleanup', () => {
  it('runs the cutoff when due, purges stale private text and records the run', async () => {
    // The fresh request first: every submission lazily applies the cutoff (intake.ts),
    // so backdating must come after it or the lazy path would purge for us.
    await submitIntake({ user: null, peer: '198.51.100.100', kind: 'feedback', reference: '', message: 'fresh message', contact: '' });
    await makeOneStale();

    // No state row at all — a fresh database — counts as due.
    expect(await stateRow()).toEqual([]);
    const attempt = await maybeRunRetentionCleanup();
    expect(attempt).toEqual({ ran: true, reason: 'completed', purged: 1 });

    const stored = await intakeRows();
    expect(stored[0]).toMatchObject({ message: 'fresh message', purged_at: null });
    expect(stored[1]).toMatchObject({ message: null, contact: null, purge_reason: 'retention_cutoff' });
    expect(await purgeEvents()).toEqual([{ count: 1 }]);

    const state = await stateRow();
    expect(state).toHaveLength(1);
    expect(state[0].last_completed_at).toBeTruthy();
    expect(Number(state[0].last_purged)).toBe(1);
  });

  it('throttles within the window, purges nothing, then runs again once the window has passed', async () => {
    // A completed run exists (fresh, well inside the window).
    expect((await maybeRunRetentionCleanup()).purged).toBe(0);
    const before = (await stateRow())[0].last_completed_at;

    // Stale text appears, but the run is not due: the text must survive the check.
    await makeOneStale();
    expect(await maybeRunRetentionCleanup()).toEqual({ ran: false, reason: 'throttled', purged: 0 });
    expect((await intakeRows())[0]).toMatchObject({ message: 'stale message', purged_at: null });
    expect((await stateRow())[0].last_completed_at).toEqual(before);

    // One second past the window (in database time) the same call purges it.
    await pool.query('UPDATE rr9_cleanup_state SET last_completed_at = clock_timestamp() - make_interval(hours => $1) - interval \'1 second\'', [CLEANUP_INTERVAL_HOURS]);
    expect(await maybeRunRetentionCleanup()).toEqual({ ran: true, reason: 'completed', purged: 1 });
    expect((await intakeRows())[0]).toMatchObject({ message: null, purge_reason: 'retention_cutoff' });
  });

  it('skips while another runner holds the purge lock, and runs once it is released', async () => {
    await makeOneStale();
    // Session advisory locks live on one connection: hold the purge lock the same
    // way another instance would.
    const blocker = await pool.connect();
    await blocker.query('SELECT pg_advisory_lock(hashtext($1))', [CLEANUP_LOCK_KEY]);
    try {
      expect(await maybeRunRetentionCleanup()).toEqual({ ran: false, reason: 'busy', purged: 0 });
      expect((await intakeRows())[0]).toMatchObject({ message: 'stale message', purged_at: null });
      expect(await stateRow()).toEqual([]);
    } finally {
      await blocker.query('SELECT pg_advisory_unlock(hashtext($1))', [CLEANUP_LOCK_KEY]);
      blocker.release();
    }
    expect(await maybeRunRetentionCleanup()).toEqual({ ran: true, reason: 'completed', purged: 1 });
  });

  it('destroys a client whose unlock failed, instead of pooling a still-locked connection', async () => {
    await makeOneStale();
    // Simulate an unlock failure on an otherwise healthy connection: every other
    // query passes through; only the unlock statement fails.
    const realQuery = pg.Client.prototype.query;
    const failUnlocks = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const text = args[0];
      if (typeof text === 'string' && text.includes('pg_advisory_unlock'))
        return Promise.reject(new Error('simulated unlock failure')) as never;
      return (realQuery as (...a: unknown[]) => unknown).apply(this, args) as never;
    });
    let attempt: Awaited<ReturnType<typeof maybeRunRetentionCleanup>>;
    try {
      attempt = await maybeRunRetentionCleanup();
    } finally {
      failUnlocks.mockRestore();
    }
    // The unlock failure must not mask the purge result: the run completed and reported.
    expect(attempt).toEqual({ ran: true, reason: 'completed', purged: 1 });

    // The failed unlock must not leak the session lock back into the pool: a session
    // advisory lock dies only with its connection, so a pooled client still holding it
    // would answer 'busy' to every later attempt for the life of the process. A fresh
    // connection outside the pool must be able to take the lock. The server releases
    // the lock as the destroyed connection's backend exits, so the probe retries
    // briefly instead of racing it.
    const probe = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await probe.connect();
    try {
      let acquired = false;
      for (let attemptNumber = 0; !acquired && attemptNumber < 50; attemptNumber++) {
        const result = await probe.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [CLEANUP_LOCK_KEY]);
        acquired = result.rows[0].ok === true;
        if (!acquired) await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect(acquired).toBe(true);
      await probe.query('SELECT pg_advisory_unlock(hashtext($1))', [CLEANUP_LOCK_KEY]);
    } finally {
      await probe.end();
    }

    // And the pool is healthy: the next attempt works normally (the run above
    // recorded the completed cleanup, so it throttles rather than purging).
    expect(await maybeRunRetentionCleanup()).toEqual({ ran: false, reason: 'throttled', purged: 0 });
  });

  it('is concurrency-safe: of two simultaneous due attempts exactly one purges', async () => {
    await makeOneStale();
    const results = await Promise.all([maybeRunRetentionCleanup(), maybeRunRetentionCleanup()]);
    // The loser arrives while the winner holds the try-lock, or just after it recorded;
    // either way it must not purge, and exactly one must have.
    const winners = results.filter(result => result.ran);
    expect(winners).toHaveLength(1);
    expect(winners[0]).toMatchObject({ reason: 'completed', purged: 1 });
    for (const result of results.filter(result => !result.ran)) {
      expect(['busy', 'throttled']).toContain(result.reason);
      expect(result.purged).toBe(0);
    }
    expect(await purgeEvents()).toEqual([{ count: 1 }]);
    expect(Number((await stateRow())[0].last_purged)).toBe(1);
  });

  it('counts a manual CLI run as the latest cleanup, so the scheduler throttles after it', async () => {
    await makeOneStale();
    const { stdout } = await run('./node_modules/.bin/tsx', ['scripts/rr20-cleanup-retention.ts'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: process.env,
    });
    expect(stdout).toContain('purged this run: 1');
    const state = await stateRow();
    expect(state).toHaveLength(1);
    expect(Number(state[0].last_purged)).toBe(1);

    // The in-app check sees the manual run inside its window and refuses to double-run.
    await makeOneStale();
    expect(await maybeRunRetentionCleanup()).toEqual({ ran: false, reason: 'throttled', purged: 0 });
    expect((await intakeRows()).filter(row => row.message === 'stale message').every(row => row.purged_at === null)).toBe(true);
  }, 60000);

  it('never logs private text on any path', async () => {
    const sentinel = 'RR23-LOG-8f3a-stale-message';
    const logged: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(...args.map(arg => String(arg))); });
    }
    await submitIntake({ user: null, peer: '198.51.100.100', kind: 'feedback', reference: '', message: sentinel, contact: '' });
    await pool.query('UPDATE rr9_private_requests SET submitted_at = clock_timestamp() - make_interval(days => $1)', [RETENTION_DAYS + 2]);
    await maybeRunRetentionCleanup();
    expect(await maybeRunRetentionCleanup()).toEqual({ ran: false, reason: 'throttled', purged: 0 });
    expect(logged.join(' ')).not.toContain(sentinel);
    expect(logged.join(' ')).not.toContain('RR23-LOG');
  });

  describe('startRetentionCleanup (the in-app timer)', () => {
    it('attempts immediately, rechecks on the cadence, and stops on the handle', async () => {
      const runner = vi.fn(() => Promise.resolve({ ran: false, reason: 'throttled' as const, purged: 0 }));
      const stop = startRetentionCleanup(runner, 10);
      try {
        // The boot-time attempt fires without waiting for the first interval.
        expect(runner).toHaveBeenCalledTimes(1);
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(runner.mock.calls.length).toBeGreaterThan(1);
      } finally {
        stop();
      }
      const calls = runner.mock.calls.length;
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(runner.mock.calls.length).toBe(calls);
    });

    it('logs a failed attempt for the operator and keeps the server alive', async () => {
      const logged: string[] = [];
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(...args.map(arg => String(arg))); });
      const stop = startRetentionCleanup(() => Promise.reject(new Error('database unreachable')), 10);
      try {
        await new Promise(resolve => setTimeout(resolve, 40));
        // The rejection was handled, not thrown, and the message that reaches the log
        // is the error text, never request content.
        expect(logged.join(' ')).toContain('retention cleanup attempt failed');
        expect(logged.join(' ')).toContain('database unreachable');
      } finally {
        stop();
      }
    });
  });

  afterEach(async () => {
    // Nothing above may leak a purge lock to the next test: the CLI and try-lock tests
    // release what they take, and this asserts the pool is clean.
    const held = await rows('SELECT count(*)::int AS count FROM pg_locks WHERE locktype = \'advisory\'');
    expect(Number(held[0].count)).toBe(0);
  });
});
