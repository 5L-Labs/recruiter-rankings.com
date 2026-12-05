import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool, resetDb } from '../src/test/db';
import { authStatus, parseSessionValue, sessionValue, resolveSession, registerDemoUser, demoAccounts, SESSION_COOKIE } from './session';

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr20_demo_profiles, rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches CASCADE');
  await pool.query(await readFile(new URL('../rr8/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
  process.env.RR20_DEMO_AUTH = 'enabled';
  process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
});
beforeEach(async () => { delete process.env.RR20_DEMO_AUTH; delete process.env.RR20_DEMO_AUTH_SECRET; await resetDb(); });
afterAll(async () => { process.env.RR20_DEMO_AUTH = 'enabled'; process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret'; await pool.end(); });

describe('demo sign-in guard', () => {
  it('is off without the explicit setting, and refuses without its secret', () => {
    expect(authStatus()).toEqual({ configured: false, production: false, enabled: false });
    process.env.RR20_DEMO_AUTH = 'enabled';
    expect(authStatus().enabled).toBe(false); // setting present, secret missing
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    expect(authStatus().enabled).toBe(true);
    delete process.env.RR20_DEMO_AUTH_SECRET;
    vi.stubEnv('NODE_ENV', 'production');
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    expect(authStatus().enabled).toBe(false); // never in production
    vi.stubEnv('NODE_ENV', 'test');
  });

  it('registers accounts only while enabled, mapping reviewer to the candidate role', async () => {
    await expect(registerDemoUser('Jordan Reviewer', 'reviewer')).rejects.toThrow('Sign-in is disabled');
    process.env.RR20_DEMO_AUTH = 'enabled';
    // Enabled without its secret still counts as disabled for registration.
    await expect(registerDemoUser('Jordan Reviewer', 'reviewer')).rejects.toThrow('Sign-in is disabled');
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    const reviewerId = await registerDemoUser('Jordan Reviewer', 'reviewer');
    const recruiterId = await registerDemoUser('Alex Rivera', 'recruiter');
    const moderatorId = await registerDemoUser('Sam Moderator', 'moderator');
    await expect(registerDemoUser('   ', 'reviewer')).rejects.toThrow('display name');
    const roles = (await pool.query('SELECT id, role FROM users WHERE id = ANY($1::bigint[]) ORDER BY id', [[reviewerId, recruiterId, moderatorId]])).rows;
    expect(roles.map(row => row.role)).toEqual(['candidate', 'recruiter', 'moderator']);
    const profiles = (await pool.query('SELECT display_name FROM rr20_demo_profiles WHERE user_id = ANY($1::bigint[]) ORDER BY user_id', [[reviewerId, recruiterId, moderatorId]])).rows;
    expect(profiles.map(row => row.display_name)).toEqual(['Jordan Reviewer', 'Alex Rivera', 'Sam Moderator']);
    const accounts = await demoAccounts();
    expect(accounts.map(account => account.displayName)).toEqual(['Jordan Reviewer', 'Sam Moderator', 'Alex Rivera']);
  });
});

describe('demo session cookie', () => {
  beforeEach(() => { process.env.RR20_DEMO_AUTH = 'enabled'; process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret'; });

  it('signs and verifies, and rejects tampering, garbage, and missing secrets', async () => {
    const userId = await registerDemoUser('Jordan Reviewer', 'reviewer');
    expect(parseSessionValue('nonsense')).toBeNull();
    expect(parseSessionValue('123')).toBeNull();
    expect(parseSessionValue('.deadbeef')).toBeNull();
    const value = sessionValue(userId);
    expect(parseSessionValue(value)).toBe(userId);
    expect(parseSessionValue(tampered(value))).toBeNull();
    delete process.env.RR20_DEMO_AUTH_SECRET;
    expect(parseSessionValue(value)).toBeNull();
  });

  function tampered(value: string) { return `${value.slice(0, value.indexOf('.'))}.${'f'.repeat(64)}`; }

  it('resolves sessions from the database, re-reading the role, and ignores unknown users', async () => {
    const reviewerId = await registerDemoUser('Jordan Reviewer', 'reviewer');
    expect(await resolveSession(undefined)).toBeNull();
    expect(await resolveSession('999.abc')).toBeNull();
    const user = await resolveSession(sessionValue(reviewerId));
    expect(user).toEqual({ userId: reviewerId, role: 'candidate', displayName: 'Jordan Reviewer' });
    // A role change in the database is what the session reflects, not the cookie.
    await pool.query("UPDATE users SET role = 'moderator' WHERE id = $1", [reviewerId]);
    expect((await resolveSession(sessionValue(reviewerId)))?.role).toBe('moderator');
    expect(await resolveSession(sessionValue(999999))).toBeNull();
    expect(SESSION_COOKIE).toBe('rr20_demo_session');
  });
});
