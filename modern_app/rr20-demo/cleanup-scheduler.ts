import pool from '../src/lib/db';
import { applyRetentionCutoff } from './intake';

// RR-23: retention cleanup without any external scheduler. The lazy cutoffs on every
// submission and every owner queue read (intake.ts) only fire when there is traffic,
// so a quiet site could keep stale private text past the promised 30-day window; the
// CLI (scripts/rr20-cleanup-retention.ts) needs something to invoke it. Scheduled
// cleanup is approved in principle, but the owner ruled out Render cron jobs (a paid
// service type), so the web service runs it itself: on boot and then on a slow check
// cadence, it applies the same store function — the single purge implementation — at
// most once per throttle window, and records each completed run in rr9_cleanup_state.
// Everything here deletes private text; nothing reads, prints or logs it.

// The throttle window and the check cadence. A completely quiet site therefore purges
// a request at most RETENTION_DAYS + CLEANUP_INTERVAL_HOURS + one check after
// submission (the window is compared in database time, so app-server clock skew cannot
// widen or narrow it), and any real traffic still purges immediately through the lazy
// paths. At most four purge runs a day, each a single indexed UPDATE.
export const CLEANUP_INTERVAL_HOURS = 6;
export const CLEANUP_CHECK_MINUTES = 60;

// The advisory-lock key for the purge itself (the try-lock in maybeRunRetentionCleanup).
export const CLEANUP_LOCK_KEY = 'rr20-retention-cleanup';

// Record a completed cleanup run. Shared by the in-app scheduler and the CLI, so a
// manual run counts as the latest cleanup and the scheduler's throttle knows the
// window is already served. Timestamps and counts only.
export async function recordRetentionCleanup(purged: number): Promise<void> {
  await pool.query(
    `INSERT INTO rr9_cleanup_state (id, last_completed_at, last_purged)
     VALUES (1, clock_timestamp(), $1)
     ON CONFLICT (id) DO UPDATE SET last_completed_at = clock_timestamp(), last_purged = $1`,
    [purged]
  );
}

export type CleanupAttempt = { ran: boolean; reason: 'completed' | 'throttled' | 'busy'; purged: number };

// Run the retention cleanup if it has not completed within the throttle window.
// Concurrency-safe across instances: a non-blocking advisory try-lock means only one
// runner purges at a time, and a caller that arrives while one is running just skips —
// the running one completes and records, so nothing is lost and nothing runs twice.
export async function maybeRunRetentionCleanup(): Promise<CleanupAttempt> {
  // Session advisory locks live on one connection, so hold a dedicated client for the
  // lock, the throttle check and the state write. The purge itself goes through the
  // store function on the pool and cannot see this lock — by design: it is a single
  // UPDATE that needs no coordination, and keeping it lock-free lets the CLI and the
  // lazy paths stay exactly as they are.
  const client = await pool.connect();
  // If the unlock below fails, the client must not go back to the pool: a session
  // advisory lock dies only with its connection, so a pooled client still holding one
  // would answer 'busy' to every later attempt for the life of the process. The flag
  // turns the release below into a destroy instead, and the lock dies with it.
  let unlockFailed = false;
  try {
    const locked = (await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [CLEANUP_LOCK_KEY])).rows[0].ok;
    if (!locked) return { ran: false, reason: 'busy', purged: 0 };
    try {
      const state = await client.query(
        `SELECT (last_completed_at IS NULL OR
                 last_completed_at < clock_timestamp() - make_interval(hours => $1)) AS due
         FROM rr9_cleanup_state WHERE id = 1`,
        [CLEANUP_INTERVAL_HOURS]
      );
      // No state row at all (a fresh database) counts as due, exactly like a row that
      // has never completed a run.
      if (state.rowCount && !state.rows[0].due) return { ran: false, reason: 'throttled', purged: 0 };
      const purged = await applyRetentionCutoff();
      await recordRetentionCleanup(purged);
      return { ran: true, reason: 'completed', purged };
    } finally {
      // Best effort: this must not mask the purge result above, but a failure is also
      // not free to be forgotten — a connection that still holds the lock must never be
      // reused, so the flag makes the release below destroy it.
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [CLEANUP_LOCK_KEY])
        .catch(() => { unlockFailed = true; });
    }
  } finally {
    client.release(unlockFailed);
  }
}

// Start the in-app scheduler: one attempt as soon as the server is up, then one check
// per cadence for the life of the process. A failed attempt is logged (pg errors carry
// SQL and constraint names, never row values, so no private text can reach a log) and
// simply retried on the next check; a boot-time database hiccup must not take the
// server down, because every lazy path still honors the cutoff. The timer is unref'd so
// shutdown is never held open by it. Returns a stop handle (used by tests).
export function startRetentionCleanup(
  runner: () => Promise<CleanupAttempt> = maybeRunRetentionCleanup,
  checkMs: number = CLEANUP_CHECK_MINUTES * 60_000
): () => void {
  const attempt = () =>
    runner().catch(error => {
      console.error(`retention cleanup attempt failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  void attempt();
  const timer = setInterval(attempt, checkMs);
  timer.unref();
  return () => clearInterval(timer);
}
