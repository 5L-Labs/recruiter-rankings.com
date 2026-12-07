import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { pool, resetDb } from '../src/test/db';
import { SESSION_COOKIE, sessionValue, type SessionUser } from './session';
import { appAuthStatus, resolveAppSession, isAppOwnerModerator } from './app-auth';
import { authMode, clerkAuth, resolveClerkSession, isClerkOwner, registerClerkUser } from './clerk';

// RR-7 suite: real Clerk sign-in behind a mocked SDK. The store, the users table and the
// owner mapping are real; Clerk's auth() and clerkClient() are fakes we control per test.
// Every case below is a fail-closed contract: no session, provider failure, missing
// LinkedIn, wrong owner or missing configuration must deny — never degrade to access.

const { clerk, jar } = vi.hoisted(() => ({
  clerk: {
    sessionUserId: null as string | null,
    sessionError: null as Error | null,
    user: {
      firstName: 'Jordan' as string | null,
      lastName: 'Reviewer' as string | null,
      username: null as string | null,
      externalAccounts: [{ provider: 'linkedin_oidc' }],
    },
    getUserError: null as Error | null,
  },
  jar: new Map<string, string>(),
}));

vi.mock('@clerk/nextjs/server', () => ({
  auth: async () => {
    if (clerk.sessionError) throw clerk.sessionError;
    return { userId: clerk.sessionUserId, sessionId: clerk.sessionUserId ? 'sess_active' : null };
  },
  clerkClient: async () => ({
    users: {
      getUser: async () => {
        if (clerk.getUserError) throw clerk.getUserError;
        return clerk.user;
      },
    },
  }),
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value); },
    delete: (name: string) => { jar.delete(name); },
  }),
}));

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr20_demo_owner_moderator, rr20_demo_profiles, rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches CASCADE');
  await pool.query(await readFile(new URL('../rr8/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  clearAuthEnv();
  await resetDb();
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => { await pool.end(); });

function clearAuthEnv() {
  delete process.env.RR20_DEMO_AUTH;
  delete process.env.RR20_DEMO_AUTH_SECRET;
  delete process.env.RR20_DEMO_MODERATOR_TOKEN;
  delete process.env.CLERK_PUBLISHABLE_KEY;
  delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  delete process.env.CLERK_SECRET_KEY;
  delete process.env.CLERK_OWNER_USER_ID;
  clerk.sessionUserId = null;
  clerk.sessionError = null;
  clerk.getUserError = null;
  clerk.user = { firstName: 'Jordan', lastName: 'Reviewer', username: null, externalAccounts: [{ provider: 'linkedin_oidc' }] };
  jar.clear();
}

// Real sign-in mode: Clerk keys present, the demo setting off.
function enableClerk(ownerId?: string) {
  clearAuthEnv();
  process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_rr7_slice';
  process.env.CLERK_SECRET_KEY = 'sk_test_rr7_slice';
  if (ownerId) process.env.CLERK_OWNER_USER_ID = ownerId;
}

function enableDemo() {
  clearAuthEnv();
  process.env.RR20_DEMO_AUTH = 'enabled';
  process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
  process.env.RR20_DEMO_MODERATOR_TOKEN = 'owner-token-1';
}

async function seedClerkUser(clerkId: string, role: 'candidate' | 'recruiter' | 'moderator', displayName: string): Promise<SessionUser> {
  const { rows } = await pool.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
    VALUES ($1, $2, $3, now(), now()) RETURNING id::int AS id`, [clerkId, `hmac-${clerkId}`, role]);
  await pool.query('INSERT INTO rr20_demo_profiles (user_id, display_name) VALUES ($1, $2)', [rows[0].id, displayName]);
  return { userId: rows[0].id, role, displayName, clerkUserId: clerkId };
}

describe('auth mode', () => {
  it('is off without configuration, demo with the explicit setting, clerk with keys', () => {
    expect(authMode()).toBe('off');
    expect(appAuthStatus()).toEqual({ mode: 'off', signInAvailable: false, publishableKey: null });
    enableDemo();
    expect(authMode()).toBe('demo');
    enableClerk();
    expect(authMode()).toBe('clerk');
    expect(appAuthStatus()).toEqual({ mode: 'clerk', signInAvailable: true, publishableKey: 'pk_test_rr7_slice' });
  });

  it('accepts either publishable key name, and never activates on a partial configuration', () => {
    clearAuthEnv();
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = 'pk_test_rr7_slice';
    expect(authMode()).toBe('off');
    process.env.CLERK_SECRET_KEY = 'sk_test_rr7_slice';
    expect(authMode()).toBe('clerk');
    expect(appAuthStatus().publishableKey).toBe('pk_test_rr7_slice');
  });

  it('never offers the demo mode in production, even with every demo variable set', () => {
    enableDemo();
    enableClerk();
    vi.stubEnv('NODE_ENV', 'production');
    expect(authMode()).toBe('clerk'); // demo disabled by production; real sign-in active
    clearAuthEnv();
    vi.stubEnv('NODE_ENV', 'production');
    expect(authMode()).toBe('off');
  });
});

describe('clerk session resolution', () => {
  it('fails closed: no session, an SDK error, or an unregistered Clerk user all resolve to null', async () => {
    enableClerk();
    clerk.sessionUserId = null;
    expect(await resolveClerkSession()).toBeNull();
    clerk.sessionUserId = 'user_someone';
    clerk.sessionError = new Error('clerk middleware blew up');
    expect(await resolveClerkSession()).toBeNull();
    expect(await clerkAuth()).toEqual({ userId: null, sessionId: null });
    clerk.sessionError = null;
    // Signed in with Clerk, but no account row and no owner match: still signed out.
    expect(await resolveClerkSession()).toBeNull();
  });

  it('resolves a registered Clerk session from the database row, re-reading the role', async () => {
    enableClerk();
    const seeded = await seedClerkUser('user_jordan', 'candidate', 'Jordan Reviewer');
    clerk.sessionUserId = 'user_jordan';
    expect(await resolveClerkSession()).toEqual(seeded);
    // The role always comes from the database, never from Clerk claims.
    await pool.query("UPDATE users SET role = 'recruiter' WHERE clerk_user_id = 'user_jordan'");
    expect((await resolveClerkSession())?.role).toBe('recruiter');
  });

  it('maps the one configured owner to the moderator identity, idempotently', async () => {
    enableClerk('user_owner');
    clerk.sessionUserId = 'user_owner';
    const first = await resolveClerkSession();
    const second = await resolveClerkSession();
    expect(first).not.toBeNull();
    expect(second).toEqual(first);
    expect(first!.role).toBe('moderator');
    expect(first!.displayName).toBe('Owner Moderator');
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM users WHERE clerk_user_id = 'user_owner' AND role = 'moderator'");
    expect(rows[0].n).toBe(1);
  });

  it('ignores a Clerk user who merely matches no configured owner', async () => {
    enableClerk('user_owner');
    clerk.sessionUserId = 'user_impostor';
    expect(await resolveClerkSession()).toBeNull();
    expect((await pool.query("SELECT count(*)::int AS n FROM users WHERE clerk_user_id = 'user_impostor'")).rows[0].n).toBe(0);
  });
});

describe('owner gate under real sign-in', () => {
  it('authorizes only the configured owner, and only while the row still holds the moderator role', async () => {
    enableClerk('user_owner');
    clerk.sessionUserId = 'user_owner';
    const owner = (await resolveClerkSession())!;
    expect(await isAppOwnerModerator(owner)).toBe(true);
    expect(isClerkOwner(owner)).toBe(true);
    // A database role change takes moderation away from the configured owner, too.
    await pool.query("UPDATE users SET role = 'candidate' WHERE clerk_user_id = 'user_owner'");
    expect(isClerkOwner({ ...owner, role: 'candidate' })).toBe(false);
    expect(await isAppOwnerModerator({ ...owner, role: 'candidate' })).toBe(false);
    // A different registered Clerk user is not the owner.
    const reviewer = await seedClerkUser('user_jordan', 'candidate', 'Jordan Reviewer');
    expect(isClerkOwner(reviewer)).toBe(false);
    expect(await isAppOwnerModerator(reviewer)).toBe(false);
  });

  it('denies everyone when no owner is configured (fail closed)', async () => {
    enableClerk();
    clerk.sessionUserId = 'user_owner';
    const owner = await resolveClerkSession();
    expect(owner).toBeNull(); // without CLERK_OWNER_USER_ID there is no owner mapping at all
    const moderatorRow = await seedClerkUser('user_mod', 'moderator', 'Stray Moderator');
    expect(isClerkOwner(moderatorRow)).toBe(false);
    expect(await isAppOwnerModerator(moderatorRow)).toBe(false);
  });
});

describe('registration under real sign-in', () => {
  it('registers a reviewer and a recruiter, both requiring a LinkedIn connection', async () => {
    enableClerk();
    clerk.sessionUserId = 'user_jordan';
    const reviewerId = await registerClerkUser('reviewer');
    const reviewer = (await resolveClerkSession())!;
    expect(reviewer).toEqual({ userId: reviewerId, role: 'candidate', displayName: 'Jordan Reviewer', clerkUserId: 'user_jordan' });
    clerk.sessionUserId = 'user_riley';
    clerk.user = { firstName: 'Riley', lastName: null, username: null, externalAccounts: [{ provider: 'linkedin' }] };
    const recruiterId = await registerClerkUser('recruiter');
    expect((await resolveClerkSession())!).toEqual({ userId: recruiterId, role: 'recruiter', displayName: 'Riley', clerkUserId: 'user_riley' });
    // A second registration of the same Clerk session is idempotent — and never
    // re-roles an existing account, whichever role the form offers.
    expect(await registerClerkUser('reviewer')).toBe(recruiterId);
    expect((await resolveClerkSession())!.role).toBe('recruiter');
    clerk.sessionUserId = 'user_jordan';
    expect(await registerClerkUser('recruiter')).toBe(reviewerId);
    expect((await resolveClerkSession())!.role).toBe('candidate');
  });

  it('refuses without a session, outside clerk mode, or with a forged moderator role', async () => {
    enableClerk();
    clerk.sessionUserId = null;
    await expect(registerClerkUser('reviewer')).rejects.toThrow('Sign in with Clerk first');
    clerk.sessionUserId = 'user_jordan';
    await expect(registerClerkUser('moderator' as unknown as 'reviewer')).rejects.toThrow('reviewer or recruiter only');
    enableDemo();
    await expect(registerClerkUser('reviewer')).rejects.toThrow('not active in this mode');
  });

  it('refuses the configured owner: registration can never touch or create the owner identity', async () => {
    enableClerk('user_owner');
    clerk.sessionUserId = 'user_owner';
    await expect(registerClerkUser('reviewer')).rejects.toThrow('needs no registration');
    expect((await pool.query("SELECT count(*)::int AS n FROM users WHERE clerk_user_id = 'user_owner'")).rows[0].n).toBe(0);
    // The owner's moderator row still appears through the session mapping.
    expect((await resolveClerkSession())!.role).toBe('moderator');
  });

  it('refuses without a LinkedIn connection on the Clerk account', async () => {
    enableClerk();
    clerk.sessionUserId = 'user_jordan';
    clerk.user = { firstName: 'Jordan', lastName: 'Reviewer', username: null, externalAccounts: [] };
    await expect(registerClerkUser('reviewer')).rejects.toThrow('LinkedIn connection');
    clerk.user = { firstName: 'Jordan', lastName: 'Reviewer', username: null, externalAccounts: [{ provider: 'google' }] };
    await expect(registerClerkUser('recruiter')).rejects.toThrow('LinkedIn connection');
    expect((await pool.query("SELECT count(*)::int AS n FROM users WHERE clerk_user_id = 'user_jordan'")).rows[0].n).toBe(0);
  });

  it('refuses when the Clerk API itself fails, instead of skipping the eligibility check', async () => {
    enableClerk();
    clerk.sessionUserId = 'user_jordan';
    clerk.getUserError = new Error('503 from Clerk');
    await expect(registerClerkUser('reviewer')).rejects.toThrow('Could not verify your LinkedIn connection');
    expect((await pool.query("SELECT count(*)::int AS n FROM users WHERE clerk_user_id = 'user_jordan'")).rows[0].n).toBe(0);
  });
});

describe('the session seam across modes', () => {
  it('in clerk mode a demo cookie is never consulted', async () => {
    enableClerk();
    // Mint a *valid* demo cookie (the secret alone does not enable the demo mode).
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    const seeded = await seedClerkUser('user_jordan', 'candidate', 'Jordan Reviewer');
    jar.set(SESSION_COOKIE, sessionValue(seeded.userId));
    clerk.sessionUserId = null;
    expect(await resolveAppSession()).toBeNull();
    // The same Clerk session resolves through the clerk branch instead.
    clerk.sessionUserId = 'user_jordan';
    expect(await resolveAppSession()).toEqual(seeded);
  });

  it('in production a demo cookie and demo env can never produce a session', async () => {
    enableDemo();
    const seeded = await seedClerkUser('user_jordan', 'candidate', 'Jordan Reviewer');
    // Mint the demo cookie while the demo secret is set; it must stay inert whatever happens next.
    const demoCookie = sessionValue(seeded.userId);
    jar.set(SESSION_COOKIE, demoCookie);
    vi.stubEnv('NODE_ENV', 'production');
    expect(await resolveAppSession()).toBeNull();
    // Keys present in production: the clerk branch takes over, the cookie stays inert.
    enableClerk();
    jar.set(SESSION_COOKIE, demoCookie);
    clerk.sessionUserId = null;
    expect(await resolveAppSession()).toBeNull();
  });

  it('in demo mode the cookie path is unchanged', async () => {
    enableDemo();
    const { registerDemoUser } = await import('./session');
    const reviewerId = await registerDemoUser('Jordan Reviewer', 'reviewer');
    jar.set(SESSION_COOKIE, sessionValue(reviewerId));
    const user = await resolveAppSession();
    expect(user).toEqual({ userId: reviewerId, role: 'candidate', displayName: 'Jordan Reviewer' });
  });
});
