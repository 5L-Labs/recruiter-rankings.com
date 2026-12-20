import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool, resetDb } from '../src/test/db';
import { RETENTION_DAYS, submitIntake } from './intake';

// RR-23: the retention cutoff must also run as a command with no traffic at all, so a
// quiet site still honors the promised deletion window. These tests execute the real
// CLI (npm run cleanup entry point) against the disposable test database, with the app
// never serving a single request.

const run = promisify(execFile);

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr9_intake_events, rr9_request_events, rr9_private_requests, rr9_cleanup_state CASCADE');
  await pool.query('DROP TABLE IF EXISTS rr20_demo_owner_moderator, rr20_demo_profiles, rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches, rr8_replies, rr8_reply_decisions, rr8_reply_tokens CASCADE');
  await pool.query(await readFile(new URL('../rr8/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./rr9-schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await resetDb();
  await pool.query('DELETE FROM rr9_intake_events');
});
afterAll(() => pool.end());

async function runCleanup(env: NodeJS.ProcessEnv = process.env): Promise<{ stdout: string }> {
  return run('./node_modules/.bin/tsx', ['scripts/rr20-cleanup-retention.ts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env,
  });
}

describe('RR-23 no-traffic retention cleanup command', () => {
  it('purges stale private text on its own, with the app serving no requests', async () => {
    await submitIntake({ user: null, peer: '198.51.100.100', kind: 'feedback', reference: '', message: 'stale message', contact: 'old@example.net' });
    await submitIntake({ user: null, peer: '198.51.100.100', kind: 'feedback', reference: '', message: 'fresh message', contact: '' });
    await pool.query(`UPDATE rr9_private_requests SET submitted_at = clock_timestamp() - make_interval(days => $1) WHERE message = 'stale message'`, [RETENTION_DAYS + 2]);

    const { stdout } = await runCleanup();
    // Counts and booleans only; the command never prints private text.
    expect(stdout).toContain('purged this run: 1');
    expect(stdout).toContain('stale private text remaining: 0');

    const stored = (await pool.query('SELECT * FROM rr9_private_requests ORDER BY id')).rows;
    expect(stored[0]).toMatchObject({ message: null, contact: null, purge_reason: 'retention_cutoff' });
    expect(stored[1]).toMatchObject({ message: 'fresh message', purged_at: null });
    const events = (await pool.query('SELECT action FROM rr9_request_events ORDER BY id')).rows;
    expect(events.map(event => event.action)).toEqual(['received', 'received', 'purged']);

    // A second run is a no-op: safe to schedule repeatedly.
    const again = await runCleanup();
    expect(again.stdout).toContain('purged this run: 0');
  }, 60000);

  it('refuses to run without DATABASE_URL instead of guessing a database', async () => {
    const env = { ...process.env } as NodeJS.ProcessEnv;
    delete env.DATABASE_URL;
    await expect(runCleanup(env)).rejects.toThrow(/DATABASE_URL/);
  }, 60000);
});
