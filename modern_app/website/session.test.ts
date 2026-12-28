import { readFile } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool, resetDb } from '../src/test/db';
import { dropTestTables } from '../src/test/db-guard';
import { authStatus, parseSessionValue, sessionValue, resolveSession, registerDemoUser, SIGNUP_LIMIT, OWNER_ATTEMPT_LIMIT, demoAccounts, ownerSignIn, isOwnerModerator, ownerModeratorId, SESSION_COOKIE } from './session';

beforeAll(async () => {
  await dropTestTables(pool, { demo: true, rr9: true });
  await pool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./rr9-schema.sql', import.meta.url), 'utf8'));
  process.env.RR20_DEMO_AUTH = 'enabled';
  process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
});
beforeEach(async () => { delete process.env.RR20_DEMO_AUTH; delete process.env.RR20_DEMO_AUTH_SECRET; delete process.env.RR20_DEMO_MODERATOR_TOKEN; delete process.env.RR20_PREVIEW_DEMO_AUTH; delete process.env.RR20_PREVIEW_ORIGIN; await resetDb(); await pool.query('DELETE FROM rr9_intake_events'); });
// The guard tests stub NODE_ENV and set the hosted-preview switch; clear both after
// every test so no later test (or file sharing this process) starts from a leftover
// production or preview-switch configuration.
afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env.RR20_PREVIEW_DEMO_AUTH;
  delete process.env.RR20_PREVIEW_ORIGIN;
  delete process.env.RR20_DEMO_AUTH;
  delete process.env.RR20_DEMO_AUTH_SECRET;
  delete process.env.RR20_DEMO_MODERATOR_TOKEN;
});
afterAll(async () => { process.env.RR20_DEMO_AUTH = 'enabled'; process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret'; delete process.env.RR20_DEMO_MODERATOR_TOKEN; await pool.end(); });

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
    expect(authStatus().enabled).toBe(false); // never in production by default
    vi.stubEnv('NODE_ENV', 'test');
  });

  it('turns on in production only behind the hosted-preview switch and a declared origin', () => {
    vi.stubEnv('NODE_ENV', 'production');
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    expect(authStatus().enabled).toBe(false); // origin alone is not the switch
    process.env.RR20_PREVIEW_ORIGIN = 'https://preview.example.com';
    expect(authStatus().enabled).toBe(false); // switch missing
    process.env.RR20_PREVIEW_DEMO_AUTH = 'on';
    expect(authStatus().enabled).toBe(false); // unknown values read as off
    process.env.RR20_PREVIEW_DEMO_AUTH = 'enabled';
    expect(authStatus().enabled).toBe(true); // switch plus origin
    delete process.env.RR20_PREVIEW_ORIGIN;
    expect(authStatus().enabled).toBe(false); // origin back off
    vi.stubEnv('NODE_ENV', 'test');
    expect(authStatus().enabled).toBe(true); // outside production the switch is not needed
  });

  it('registers accounts only while enabled, mapping reviewer to the candidate role', async () => {
    await expect(registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7')).rejects.toThrow('Sign-in is disabled');
    process.env.RR20_DEMO_AUTH = 'enabled';
    // Enabled without its secret still counts as disabled for registration.
    await expect(registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7')).rejects.toThrow('Sign-in is disabled');
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    const reviewerId = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    const recruiterId = await registerDemoUser('Alex Rivera', 'recruiter', '198.51.100.7');
    await expect(registerDemoUser('   ', 'reviewer', '198.51.100.7')).rejects.toThrow('display name');
    const roles = (await pool.query('SELECT id, role FROM users WHERE id = ANY($1::bigint[]) ORDER BY id', [[reviewerId, recruiterId]])).rows;
    expect(roles.map(row => row.role)).toEqual(['candidate', 'recruiter']);
    const profiles = (await pool.query('SELECT display_name FROM rr20_demo_profiles WHERE user_id = ANY($1::bigint[]) ORDER BY user_id', [[reviewerId, recruiterId]])).rows;
    expect(profiles.map(row => row.display_name)).toEqual(['Jordan Reviewer', 'Alex Rivera']);
  });

  it('rate limits sign-up per sender (RR-33), atomically, and refusals mint nothing', async () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    const demoUsers = async () => Number((await pool.query(`SELECT count(*) FROM users WHERE clerk_user_id LIKE 'demo-user_%'`)).rows[0].count);
    // A concurrent burst from one sender: exactly SIGNUP_LIMIT succeed, never more.
    const burst = await Promise.allSettled(Array.from({ length: SIGNUP_LIMIT + 3 }, (_, i) => registerDemoUser(`Burst ${i}`, 'reviewer', '203.0.113.9')));
    expect(burst.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(SIGNUP_LIMIT);
    await expect(registerDemoUser('One more', 'recruiter', '203.0.113.9')).rejects.toThrow('Too many new accounts');
    expect(await demoUsers()).toBe(SIGNUP_LIMIT);
    // Another sender has its own bucket.
    await registerDemoUser('Other sender', 'reviewer', '203.0.113.10');
    expect(await demoUsers()).toBe(SIGNUP_LIMIT + 1);
    // The window rolls: once the sender's rows age out, sign-up works again.
    await pool.query(`UPDATE rr9_intake_events SET created_at = clock_timestamp() - interval '25 hours' WHERE bucket LIKE 'signup:%'`);
    await registerDemoUser('After the window', 'reviewer', '203.0.113.9');
    expect(await demoUsers()).toBe(SIGNUP_LIMIT + 2);
  });

  it('never registers a moderator, and the account picker lists only seeded fixture personas', async () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    // A forged client value claims the moderator role; the runtime guard refuses it.
    await expect(registerDemoUser('Sam Moderator', 'moderator' as unknown as 'reviewer', '198.51.100.7')).rejects.toThrow('reviewer or recruiter only');
    // A form-registered reviewer is a real account, but it is nobody's fixture persona (RR-10).
    const reviewerId = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    // A moderator identity can only exist seeded through SQL, never through this surface.
    await seedModerator('Sam Moderator');
    const fixtureId = await seedFixturePersona('Seed Reviewer 7', 'candidate');
    const accounts = await demoAccounts();
    expect(accounts.map(account => account.userId)).toEqual([fixtureId]);
    expect(accounts.map(account => account.displayName)).toEqual(['Seed Reviewer 7']);
    expect(accounts.find(account => account.userId === reviewerId)).toBeUndefined();
    // The picker is a demo surface: with the demo path off it lists nothing, even fixtures.
    delete process.env.RR20_DEMO_AUTH;
    expect(await demoAccounts()).toEqual([]);
    process.env.RR20_DEMO_AUTH = 'enabled';
    vi.stubEnv('NODE_ENV', 'production');
    expect(await demoAccounts()).toEqual([]); // production refuses the demo path without the switch
    process.env.RR20_PREVIEW_DEMO_AUTH = 'enabled';
    process.env.RR20_PREVIEW_ORIGIN = 'https://preview.example.com';
    expect((await demoAccounts()).map(account => account.userId)).toEqual([fixtureId]);
    vi.stubEnv('NODE_ENV', 'test');
  });
});

describe('owner moderation (RR-22)', () => {
  beforeEach(() => { process.env.RR20_DEMO_AUTH = 'enabled'; process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret'; process.env.RR20_DEMO_MODERATOR_TOKEN = 'owner-token-1'; });

  it('rejects a wrong, empty, or unset owner token, and a missing marker', async () => {
    await seedModerator('Sam Moderator');
    await expect(ownerSignIn('owner-token-1!', '198.51.100.7')).rejects.toThrow('not the owner token');
    await expect(ownerSignIn('', '198.51.100.7')).rejects.toThrow('not the owner token');
    delete process.env.RR20_DEMO_MODERATOR_TOKEN;
    await expect(ownerSignIn('owner-token-1', '198.51.100.7')).rejects.toThrow('not the owner token');
    process.env.RR20_DEMO_MODERATOR_TOKEN = 'owner-token-1';
    await pool.query('DELETE FROM rr20_demo_owner_moderator');
    await expect(ownerSignIn('owner-token-1', '198.51.100.7')).rejects.toThrow('No owner moderator is configured');
  });

  it('locks a sender out after OWNER_ATTEMPT_LIMIT wrong tokens, the right one included (RR-36)', async () => {
    const moderatorId = await seedModerator('Sam Moderator');
    for (let i = 0; i < OWNER_ATTEMPT_LIMIT; i += 1)
      await expect(ownerSignIn(`guess-${i}`, '203.0.113.44')).rejects.toThrow('not the owner token');
    await expect(ownerSignIn('owner-token-1', '203.0.113.44')).rejects.toThrow('Too many owner sign-in attempts');
    // A parallel burst from a fresh sender gets exactly OWNER_ATTEMPT_LIMIT compares.
    const burst = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => ownerSignIn(`burst-${i}`, '203.0.113.46')));
    const reasons = burst.map(o => (o.status === 'rejected' ? String((o.reason as Error).message) : 'ok'));
    expect(reasons.filter(r => r.includes('not the owner token'))).toHaveLength(OWNER_ATTEMPT_LIMIT);
    expect(reasons.filter(r => r.includes('Too many owner sign-in attempts'))).toHaveLength(20 - OWNER_ATTEMPT_LIMIT);
    // Another sender is unaffected, and the window rolls.
    await expect(ownerSignIn('owner-token-1', '203.0.113.45')).resolves.toBe(moderatorId);
    await pool.query(`UPDATE rr9_intake_events SET created_at = clock_timestamp() - interval '61 minutes' WHERE bucket LIKE 'owner-fail:%'`);
    await expect(ownerSignIn('owner-token-1', '203.0.113.44')).resolves.toBe(moderatorId);
  });

  it('signs the owner in server-side from the token, never from a client-supplied identity', async () => {
    const moderatorId = await seedModerator('Sam Moderator');
    expect(await ownerModeratorId()).toBe(moderatorId);
    const signedIn = await ownerSignIn('owner-token-1', '198.51.100.7');
    expect(signedIn).toBe(moderatorId);
  });

  it('authorizes only the marker row: a moderator role alone is not enough', async () => {
    const moderatorId = await seedModerator('Sam Moderator');
    const session = await resolveSession(sessionValue(moderatorId));
    expect(session?.role).toBe('moderator');
    expect(await isOwnerModerator(session!)).toBe(true);
    // Strip the marker: the same database role must lose moderation.
    await pool.query('DELETE FROM rr20_demo_owner_moderator');
    expect(await isOwnerModerator(session!)).toBe(false);
    // A plain reviewer with a forged moderator cookie is not the owner either:
    // the session resolves the role from the database, and there is no marker.
    const reviewerId = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    const reviewer = await resolveSession(sessionValue(reviewerId));
    expect(await ownerModeratorId()).toBeNull();
    expect(await isOwnerModerator(reviewer!)).toBe(false);
  });

  it('refuses the owner path in production or without the demo setting, and allows it behind the preview switch', async () => {
    await seedModerator('Sam Moderator');
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    delete process.env.RR20_DEMO_AUTH;
    await expect(ownerSignIn('owner-token-1', '198.51.100.7')).rejects.toThrow('Sign-in is disabled');
    process.env.RR20_DEMO_AUTH = 'enabled';
    vi.stubEnv('NODE_ENV', 'production');
    await expect(ownerSignIn('owner-token-1', '198.51.100.7')).rejects.toThrow('Sign-in is disabled');
    // RR-23: the hosted-preview switch plus the declared origin reopens the owner path.
    process.env.RR20_PREVIEW_DEMO_AUTH = 'enabled';
    process.env.RR20_PREVIEW_ORIGIN = 'https://preview.example.com';
    vi.stubEnv('RR20_SENDER_KEY_SECRET', 'rr36-sender-secret'); // required in production (RR-36 boot check)
    const moderatorId = await ownerModeratorId();
    await expect(ownerSignIn('owner-token-1', '198.51.100.7')).resolves.toBe(moderatorId);
    vi.stubEnv('NODE_ENV', 'test');
  });

  it('structurally allows at most one owner marker, so the owner can never be ambiguous', async () => {
    const moderatorId = await seedModerator('Sam Moderator');
    const reviewerId = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    expect(await ownerModeratorId()).toBe(moderatorId);
    // A second marker for a different owner is refused by the database itself
    // (the singleton boolean primary key), not by provisioner convention.
    await expect(pool.query('INSERT INTO rr20_demo_owner_moderator (user_id) VALUES ($1)', [reviewerId]))
      .rejects.toMatchObject({ code: '23505' });
    expect(await ownerModeratorId()).toBe(moderatorId);
  });
});

// A fixture persona as the provisioner seeds it (fixture=true): the only kind of account
// the sign-in picker ever offers.
async function seedFixturePersona(displayName: string, role: 'candidate' | 'recruiter'): Promise<number> {
  const user = await pool.query(
    `INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
     VALUES ($1, $2, $3, now(), now()) RETURNING id::int`,
    [`test-fixture-${displayName}`, `fixture-hmac-${displayName}`, role]);
  const id = user.rows[0].id;
  await pool.query('INSERT INTO rr20_demo_profiles (user_id, display_name, fixture) VALUES ($1, $2, true)', [id, displayName]);
  return id;
}

// A moderator identity exists only seeded (the provisioner does this from the approved
// dump); tests reach for SQL because the public surface can never create one.
async function seedModerator(displayName: string): Promise<number> {
  const user = await pool.query(
    `INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
     VALUES ($1, $2, 'moderator', now(), now()) RETURNING id::int`,
    [`test-moderator-${displayName}`, `mod-hmac-${displayName}`]);
  const id = user.rows[0].id;
  await pool.query('INSERT INTO rr20_demo_profiles (user_id, display_name) VALUES ($1, $2)', [id, displayName]);
  await pool.query('INSERT INTO rr20_demo_owner_moderator (user_id) VALUES ($1)', [id]);
  return id;
}

describe('demo session cookie', () => {
  beforeEach(() => { process.env.RR20_DEMO_AUTH = 'enabled'; process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret'; });

  it('signs and verifies, and rejects tampering, garbage, and missing secrets', async () => {
    const userId = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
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
    const reviewerId = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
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
