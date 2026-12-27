import { readFile } from 'node:fs/promises';
import { createClerkClient } from '@clerk/backend';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { pool, resetDb } from '../src/test/db';
import { dropTestTables } from '../src/test/db-guard';
import { SESSION_COOKIE, sessionValue, type SessionUser } from './session';
import { appAuthStatus, resolveAppSession, isAppOwnerModerator } from './app-auth';
import { clerkAuth, resolveClerkSession, isClerkOwner, registerClerkUser } from './clerk';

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
      // The Backend API resource shape: providers arrive in strategy form
      // ("oauth_linkedin_oidc", like "oauth_google") with a verification status
      // that Clerk can also report as absent.
      externalAccounts: [{ provider: 'oauth_linkedin_oidc', verification: { status: 'verified' } }] as {
        provider: string;
        verification: { status: string } | null;
      }[],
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
  await dropTestTables(pool, { demo: true, rr9: true });
  await pool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./rr9-schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  clearAuthEnv();
  await resetDb();
  await pool.query('DELETE FROM rr9_intake_events');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
afterAll(async () => { await pool.end(); });

function clearAuthEnv() {
  delete process.env.RR20_DEMO_AUTH;
  delete process.env.RR20_DEMO_AUTH_SECRET;
  delete process.env.RR20_DEMO_MODERATOR_TOKEN;
  delete process.env.RR20_PREVIEW_DEMO_AUTH;
  delete process.env.RR20_PREVIEW_ORIGIN;
  delete process.env.CLERK_PUBLISHABLE_KEY;
  delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  delete process.env.CLERK_SECRET_KEY;
  delete process.env.CLERK_OWNER_USER_ID;
  clerk.sessionUserId = null;
  clerk.sessionError = null;
  clerk.getUserError = null;
  clerk.user = { firstName: 'Jordan', lastName: 'Reviewer', username: null, externalAccounts: [{ provider: 'oauth_linkedin_oidc', verification: { status: 'verified' } }] };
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

// Both sign-in paths live at once (RR-10 coexistence). Each single-path helper clears the
// other path's variables, so coexistence cases set the pair together.
function enableBoth() {
  enableClerk();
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

describe('auth capabilities', () => {
  it('reports each sign-in path independently, and both at once (RR-10 coexistence)', () => {
    expect(appAuthStatus()).toEqual({ demo: false, clerk: false, signInAvailable: false, publishableKey: null });
    enableDemo();
    expect(appAuthStatus()).toEqual({ demo: true, clerk: false, signInAvailable: true, publishableKey: null });
    enableBoth();
    expect(appAuthStatus()).toEqual({ demo: true, clerk: true, signInAvailable: true, publishableKey: 'pk_test_rr7_slice' });
    clearAuthEnv();
    enableClerk();
    expect(appAuthStatus()).toEqual({ demo: false, clerk: true, signInAvailable: true, publishableKey: 'pk_test_rr7_slice' });
  });

  it('accepts either publishable key name, and never activates on a partial configuration', () => {
    clearAuthEnv();
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = 'pk_test_rr7_slice';
    expect(appAuthStatus().clerk).toBe(false);
        process.env.CLERK_SECRET_KEY = 'sk_test_rr7_slice';
    expect(appAuthStatus().clerk).toBe(true);
    expect(appAuthStatus().publishableKey).toBe('pk_test_rr7_slice');
  });

  it('never offers the demo path in production without the preview switch, even with every demo variable set', () => {
    enableBoth();
    vi.stubEnv('NODE_ENV', 'production');
    expect(appAuthStatus()).toMatchObject({ demo: false, clerk: true }); // demo disabled by production
    // RR-23: only the hosted-preview switch plus the declared origin reopen the demo path.
    process.env.RR20_PREVIEW_DEMO_AUTH = 'enabled';
    process.env.RR20_PREVIEW_ORIGIN = 'https://preview.example.com';
    expect(appAuthStatus().demo).toBe(true);
    clearAuthEnv();
    vi.stubEnv('NODE_ENV', 'production');
    expect(appAuthStatus()).toEqual({ demo: false, clerk: false, signInAvailable: false, publishableKey: null });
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

  it('refuses loudly when the owner account row already exists under another role, instead of silently keeping the owner out', async () => {
    // The owner registered as a reviewer before CLERK_OWNER_USER_ID named them. The lazy
    // mapping must never silently promote that row, nor quietly leave the owner locked
    // out of the owner gate: it fails with an actionable error and a human decides.
    enableClerk('user_owner');
    await seedClerkUser('user_owner', 'candidate', 'Stray Reviewer');
    clerk.sessionUserId = 'user_owner';
    await expect(resolveClerkSession()).rejects.toThrow('instead of moderator');
    // The failed mapping changed nothing: same role, no Owner Moderator profile.
    const { rows } = await pool.query("SELECT role FROM users WHERE clerk_user_id = 'user_owner'");
    expect(rows[0].role).toBe('candidate');
    expect((await pool.query("SELECT count(*)::int AS n FROM rr20_demo_profiles WHERE display_name = 'Owner Moderator'")).rows[0].n).toBe(0);
    // The documented recovery — correcting the row's role by hand — restores owner access.
    await pool.query("UPDATE users SET role = 'moderator' WHERE clerk_user_id = 'user_owner'");
    const owner = await resolveClerkSession();
    expect(owner!.role).toBe('moderator');
    expect(await isAppOwnerModerator(owner!)).toBe(true);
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
    clerk.user = { firstName: 'Riley', lastName: null, username: null, externalAccounts: [{ provider: 'oauth_linkedin', verification: { status: 'verified' } }] };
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

  it('refuses without a session, without the Clerk configuration, or with a forged moderator role', async () => {
    enableClerk();
    clerk.sessionUserId = null;
    await expect(registerClerkUser('reviewer')).rejects.toThrow('Sign in with Clerk first');
    clerk.sessionUserId = 'user_jordan';
    await expect(registerClerkUser('moderator' as unknown as 'reviewer')).rejects.toThrow('reviewer or recruiter only');
    // Coexistence (RR-10): the demo path being live does not close Clerk registration.
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    await expect(registerClerkUser('reviewer')).resolves.toBeGreaterThan(0);
    // Without the Clerk configuration the Clerk registration is refused outright, demo or not.
    delete process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.CLERK_SECRET_KEY;
    await expect(registerClerkUser('recruiter')).rejects.toThrow('Clerk sign-in is not configured');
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
    // A verified connection to some other provider is not a LinkedIn connection.
    clerk.user = { firstName: 'Jordan', lastName: 'Reviewer', username: null, externalAccounts: [{ provider: 'oauth_google', verification: { status: 'verified' } }] };
    await expect(registerClerkUser('recruiter')).rejects.toThrow('LinkedIn connection');
    // A LinkedIn connection that Clerk does not report as verified does not qualify.
    clerk.user = { firstName: 'Jordan', lastName: 'Reviewer', username: null, externalAccounts: [{ provider: 'oauth_linkedin_oidc', verification: { status: 'unverified' } }, { provider: 'oauth_linkedin', verification: null }] };
    await expect(registerClerkUser('reviewer')).rejects.toThrow('LinkedIn connection');
    expect((await pool.query("SELECT count(*)::int AS n FROM users WHERE clerk_user_id = 'user_jordan'")).rows[0].n).toBe(0);
  });

  it('accepts every LinkedIn provider shape Clerk reports: both strategies, both spellings', async () => {
    enableClerk();
    clerk.sessionUserId = 'user_jordan';
    for (const provider of ['oauth_linkedin_oidc', 'oauth_linkedin', 'linkedin_oidc', 'linkedin']) {
      clerk.user = { firstName: 'Jordan', lastName: 'Reviewer', username: null, externalAccounts: [{ provider, verification: { status: 'verified' } }] };
      await expect(registerClerkUser('reviewer'), `provider "${provider}" should qualify`).resolves.toBeGreaterThan(0);
      // Idempotent registration keeps the row; the loop reuses the session.
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM users WHERE clerk_user_id = 'user_jordan'")).rows[0].n).toBe(1);
  });

  it('decides LinkedIn eligibility from real Backend API payloads parsed by the actual SDK', async () => {
    // The fixtures below are the Backend API's user shape — snake_case JSON, strategy-form
    // providers, verification status objects — run through @clerk/backend's own
    // createClerkClient + User.fromJSON with only its HTTP layer stubbed, not hand-shaped
    // SDK objects. This pins the eligibility check to what production code actually
    // receives from Clerk: verified LinkedIn succeeds; unverified, unrelated or absent
    // connections all refuse. It proves the SDK parse, not a live Clerk sign-in.
    const bapiUser = (id: string, externalAccounts: unknown[]) => ({
      object: 'user',
      id,
      first_name: 'Jordan',
      last_name: 'Reviewer',
      username: null,
      primary_email_address_id: 'ema_fixture',
      external_accounts: externalAccounts,
    });
    const account = (provider: string, status: string) => ({
      object: 'external_account',
      id: `exta_${provider}_${status}`,
      provider,
      provider_user_id: 'li_fixture_123',
      approved_scopes: 'openid profile email',
      email_address: 'jordan@example.test',
      verification: { object: 'external_account_verification', status, strategy: provider },
    });
    const requests: string[] = [];
    const viaRealSdk = async (payload: ReturnType<typeof bapiUser>) => {
      vi.stubGlobal('fetch', (async (input: RequestInfo | URL) => {
        requests.push(String(input));
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch);
      const client = createClerkClient({ secretKey: 'sk_test_fixture_shape' });
      return client.users.getUser(payload.id);
    };
    enableClerk();

    // Both LinkedIn variants Clerk reports, parsed by the real SDK, register.
    for (const provider of ['oauth_linkedin_oidc', 'oauth_linkedin']) {
      const sdkUser = await viaRealSdk(bapiUser(`user_sdk_${provider}`, [account(provider, 'verified')]));
      expect(sdkUser.externalAccounts[0].provider).toBe(provider); // passthrough: the SDK does not rename providers
      expect(sdkUser.externalAccounts[0].verification?.status).toBe('verified');
      clerk.sessionUserId = sdkUser.id;
      clerk.user = sdkUser as unknown as typeof clerk.user;
      await expect(registerClerkUser('reviewer'), `verified "${provider}" should qualify`).resolves.toBeGreaterThan(0);
      expect((await resolveClerkSession())!.displayName).toBe('Jordan Reviewer');
    }
    // An unverified LinkedIn connection, a verified connection to some other provider,
    // and no connection at all all refuse — each parsed by the same real SDK first.
    clerk.user = (await viaRealSdk(bapiUser('user_sdk_unverified', [account('oauth_linkedin_oidc', 'unverified')]))) as unknown as typeof clerk.user;
    clerk.sessionUserId = 'user_sdk_unverified';
    await expect(registerClerkUser('reviewer')).rejects.toThrow('LinkedIn connection');
    clerk.user = (await viaRealSdk(bapiUser('user_sdk_google', [account('oauth_google', 'verified')]))) as unknown as typeof clerk.user;
    clerk.sessionUserId = 'user_sdk_google';
    await expect(registerClerkUser('recruiter')).rejects.toThrow('LinkedIn connection');
    clerk.user = (await viaRealSdk(bapiUser('user_sdk_none', []))) as unknown as typeof clerk.user;
    clerk.sessionUserId = 'user_sdk_none';
    await expect(registerClerkUser('reviewer')).rejects.toThrow('LinkedIn connection');

    // Only the two verified-LinkedIn registrations produced accounts.
    expect((await pool.query("SELECT count(*)::int AS n FROM users WHERE clerk_user_id LIKE 'user_sdk_%'")).rows[0].n).toBe(2);
    // Every decision above came off Clerk's real Backend API request path.
    expect(requests.length).toBeGreaterThanOrEqual(5);
    expect(requests.every(url => url.includes('clerk.com') && url.includes('/users/'))).toBe(true);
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
  it('without the demo switch even a validly minted demo cookie is inert', async () => {
    enableClerk();
    // Mint a *valid* demo cookie (the secret alone does not enable the demo path).
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    const seeded = await seedClerkUser('user_jordan', 'candidate', 'Jordan Reviewer');
    jar.set(SESSION_COOKIE, sessionValue(seeded.userId));
    clerk.sessionUserId = null;
    expect(await resolveAppSession()).toBeNull();
    // The same Clerk session resolves through the clerk branch instead.
    clerk.sessionUserId = 'user_jordan';
    expect(await resolveAppSession()).toEqual(seeded);
  });

  it('coexistence: without a Clerk session the demo cookie is the fallback; with one, Clerk wins', async () => {
    enableClerk();
    // Both sign-in paths live at once: the fake demo cookie plus real Clerk sessions.
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    const { registerDemoUser } = await import('./session');
    const demoId = await registerDemoUser('Demo Persona', 'reviewer', '198.51.100.7');
    const seeded = await seedClerkUser('user_jordan', 'candidate', 'Jordan Reviewer');
    jar.set(SESSION_COOKIE, sessionValue(demoId));
    clerk.sessionUserId = null;
    expect(await resolveAppSession()).toEqual({ userId: demoId, role: 'candidate', displayName: 'Demo Persona' });
    clerk.sessionUserId = 'user_jordan';
    expect(await resolveAppSession()).toEqual(seeded);
    clerk.sessionUserId = null;
    expect(await resolveAppSession()).toEqual({ userId: demoId, role: 'candidate', displayName: 'Demo Persona' });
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
    const reviewerId = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    jar.set(SESSION_COOKIE, sessionValue(reviewerId));
    const user = await resolveAppSession();
    expect(user).toEqual({ userId: reviewerId, role: 'candidate', displayName: 'Jordan Reviewer' });
  });
});
