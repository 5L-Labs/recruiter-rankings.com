import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cleanupScheduler from './cleanup-scheduler';
import { register } from './instrumentation';
import { INTAKE_LIMIT_MODE_ENV } from './intake-limit-mode';

// RR-7/RR-10 startup guard: the two sign-in paths coexist. Production accepts real Clerk,
// and the demo personas only behind RR20_PREVIEW_DEMO_AUTH plus the declared preview
// origin (RR-23); development accepts either path or both, never neither. Production
// still refuses the demo path on the strength of Clerk keys alone, and always needs
// its database.

const REAL_DATABASE_URL = process.env.DATABASE_URL;

function clearEnv() {
  delete process.env.RR20_DEMO_AUTH;
  delete process.env.RR20_DEMO_AUTH_SECRET;
  delete process.env.RR20_DEMO_MODERATOR_TOKEN;
  delete process.env.RR20_PREVIEW_DEMO_AUTH;
  delete process.env.RR20_PREVIEW_ORIGIN;
  delete process.env[INTAKE_LIMIT_MODE_ENV];
  delete process.env.CLERK_PUBLISHABLE_KEY;
  delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  delete process.env.CLERK_SECRET_KEY;
  delete process.env.CLERK_OWNER_USER_ID;
  process.env.DATABASE_URL = REAL_DATABASE_URL;
}

function enableClerk() {
  process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_rr7_slice';
  process.env.CLERK_SECRET_KEY = 'sk_test_rr7_slice';
}

beforeEach(clearEnv);
afterEach(() => { clearEnv(); vi.unstubAllEnvs(); });

describe('startup guard', () => {
  it('does nothing during the production build phase', async () => {
    process.env.NEXT_PHASE = 'phase-production-build';
    try { await expect(register()).resolves.toBeUndefined(); } finally { delete process.env.NEXT_PHASE; }
  });

  it('accepts the complete demo configuration outside production', async () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    await expect(register()).resolves.toBeUndefined();
  });

  it('keeps refusing an incomplete demo configuration', async () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    await expect(register()).rejects.toThrow('RR20_DEMO_MODERATOR_TOKEN');
  });

  it('accepts clerk keys alone outside production, with or without an owner id', async () => {
    enableClerk();
    await expect(register()).resolves.toBeUndefined();
    process.env.CLERK_OWNER_USER_ID = 'user_owner';
    await expect(register()).resolves.toBeUndefined();
  });

  it('accepts both sign-in paths at once (RR-10 coexistence)', async () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    enableClerk();
    await expect(register()).resolves.toBeUndefined();
  });

  it('refuses to start with no sign-in mode at all', async () => {
    await expect(register()).rejects.toThrow('refuses to start without a sign-in mode');
  });

  it('in production: refuses no sign-in mode, and the demo setting without the preview switch — even with Clerk keys present', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    await expect(register()).rejects.toThrow('refuses to start without a sign-in mode');
    enableClerk();
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    await expect(register()).rejects.toThrow('needs the hosted-preview switch');
    delete process.env.RR20_DEMO_AUTH;
    delete process.env.RR20_DEMO_AUTH_SECRET;
    delete process.env.RR20_DEMO_MODERATOR_TOKEN;
    await expect(register()).resolves.toBeUndefined();
  });

  it('in production: runs with keys but no configured owner (moderation stays closed)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    enableClerk();
    await expect(register()).resolves.toBeUndefined();
  });

  it('in production: still requires a database', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    enableClerk();
    delete process.env.DATABASE_URL;
    await expect(register()).rejects.toThrow('Production requires DATABASE_URL');
  });

  it('outside production still requires a database for either sign-in path', async () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    delete process.env.DATABASE_URL;
    await expect(register()).rejects.toThrow('A sign-in mode requires a disposable DATABASE_URL');
    process.env.DATABASE_URL = REAL_DATABASE_URL;
    enableClerk();
    delete process.env.DATABASE_URL;
    await expect(register()).rejects.toThrow('A sign-in mode requires a disposable DATABASE_URL');
  });
});

describe('startup guard: hosted-preview switch (RR-23)', () => {
  function enablePreviewDemo() {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    process.env.RR20_PREVIEW_DEMO_AUTH = 'enabled';
    process.env.RR20_PREVIEW_ORIGIN = 'https://preview.example.com';
  }

  it('starts the demo personas in production with switch, origin and full demo config', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    enablePreviewDemo();
    await expect(register()).resolves.toBeUndefined();
  });

  it('refuses the demo path in production without the switch or without the origin', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    process.env.RR20_PREVIEW_ORIGIN = 'https://preview.example.com';
    await expect(register()).rejects.toThrow('RR20_PREVIEW_DEMO_AUTH=enabled');
    process.env.RR20_PREVIEW_DEMO_AUTH = 'enabled';
    delete process.env.RR20_PREVIEW_ORIGIN;
    await expect(register()).rejects.toThrow('RR20_PREVIEW_ORIGIN');
  });

  it('still requires secret, token and database behind the production preview switch', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    enablePreviewDemo();
    delete process.env.RR20_DEMO_AUTH_SECRET;
    await expect(register()).rejects.toThrow('RR20_DEMO_AUTH_SECRET');
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    delete process.env.RR20_DEMO_MODERATOR_TOKEN;
    await expect(register()).rejects.toThrow('RR20_DEMO_MODERATOR_TOKEN');
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    delete process.env.DATABASE_URL;
    await expect(register()).rejects.toThrow('Production requires DATABASE_URL');
  });

  it('refuses an unknown switch value everywhere', async () => {
    process.env.RR20_PREVIEW_DEMO_AUTH = 'on';
    await expect(register()).rejects.toThrow("RR20_PREVIEW_DEMO_AUTH must be 'enabled' or unset");
    vi.stubEnv('NODE_ENV', 'production');
    await expect(register()).rejects.toThrow("RR20_PREVIEW_DEMO_AUTH must be 'enabled' or unset");
  });

  it('runs both sign-in paths at once in production behind the preview switch (RR-10 coexistence)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    enablePreviewDemo();
    enableClerk();
    await expect(register()).resolves.toBeUndefined();
  });

  it('is inert outside the demo path: clerk mode and the dev demo path run unchanged', async () => {
    enableClerk();
    process.env.RR20_PREVIEW_DEMO_AUTH = 'enabled';
    process.env.RR20_PREVIEW_ORIGIN = 'https://preview.example.com';
    await expect(register()).resolves.toBeUndefined();
    delete process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.CLERK_SECRET_KEY;
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    await expect(register()).resolves.toBeUndefined();
  });
});

describe('startup guard: in-app cleanup and limit mode (RR-23)', () => {
  it('refuses an unknown limit mode everywhere; accepts both real ones, and empty as unset', async () => {
    process.env[INTAKE_LIMIT_MODE_ENV] = 'golive';
    await expect(register()).rejects.toThrow("RR20_INTAKE_LIMIT_MODE must be 'pre-launch' or 'launch' (or unset)");
    vi.stubEnv('NODE_ENV', 'production');
    await expect(register()).rejects.toThrow("RR20_INTAKE_LIMIT_MODE must be 'pre-launch' or 'launch' (or unset)");
    enableClerk();
    process.env[INTAKE_LIMIT_MODE_ENV] = 'pre-launch';
    await expect(register()).resolves.toBeUndefined();
    process.env[INTAKE_LIMIT_MODE_ENV] = 'launch';
    await expect(register()).resolves.toBeUndefined();
    process.env[INTAKE_LIMIT_MODE_ENV] = '';
    await expect(register()).resolves.toBeUndefined();
  });

  it('starts the in-app retention cleanup once configuration checks pass — and never inside tests', async () => {
    enableClerk();
    const start = vi.spyOn(cleanupScheduler, 'startRetentionCleanup').mockReturnValue(() => {});
    try {
      // Under Vitest the runner sets VITEST, exactly like it does for the real startup
      // tests: register() validates without starting a background purge against the
      // shared disposable test database. The scheduler import is dynamic and Node-only
      // (instrumentation.ts), so no branch of register() even loads it here.
      await expect(register()).resolves.toBeUndefined();
      expect(start).not.toHaveBeenCalled();
      // With VITEST absent and the Node runtime declared — the real server's
      // situation, since Next compiles instrumentation for the Edge runtime too —
      // the same configuration starts the throttled cleanup exactly once, after
      // every check has passed.
      const vitest = process.env.VITEST;
      delete process.env.VITEST;
      process.env.NEXT_RUNTIME = 'nodejs';
      try {
        await expect(register()).resolves.toBeUndefined();
        expect(start).toHaveBeenCalledTimes(1);
      } finally {
        if (vitest !== undefined) process.env.VITEST = vitest;
        delete process.env.NEXT_RUNTIME;
      }
    } finally {
      start.mockRestore();
    }
  });
});
