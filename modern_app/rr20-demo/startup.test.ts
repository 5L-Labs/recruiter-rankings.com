import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cleanupScheduler from './cleanup-scheduler';
import { register } from './instrumentation';
import { INTAKE_LIMIT_MODE_ENV } from './intake';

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
  it('does nothing during the production build phase', () => {
    process.env.NEXT_PHASE = 'phase-production-build';
    try { expect(register()).toBeUndefined(); } finally { delete process.env.NEXT_PHASE; }
  });

  it('accepts the complete demo configuration outside production', () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    expect(register()).toBeUndefined();
  });

  it('keeps refusing an incomplete demo configuration', () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    expect(() => register()).toThrow('RR20_DEMO_MODERATOR_TOKEN');
  });

  it('accepts clerk keys alone outside production, with or without an owner id', () => {
    enableClerk();
    expect(register()).toBeUndefined();
    process.env.CLERK_OWNER_USER_ID = 'user_owner';
    expect(register()).toBeUndefined();
  });

  it('accepts both sign-in paths at once (RR-10 coexistence)', () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    enableClerk();
    expect(register()).toBeUndefined();
  });

  it('refuses to start with no sign-in mode at all', () => {
    expect(() => register()).toThrow('refuses to start without a sign-in mode');
  });

  it('in production: refuses no sign-in mode, and the demo setting without the preview switch — even with Clerk keys present', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => register()).toThrow('refuses to start without a sign-in mode');
    enableClerk();
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    expect(() => register()).toThrow('needs the hosted-preview switch');
    delete process.env.RR20_DEMO_AUTH;
    delete process.env.RR20_DEMO_AUTH_SECRET;
    delete process.env.RR20_DEMO_MODERATOR_TOKEN;
    expect(register()).toBeUndefined();
  });

  it('in production: runs with keys but no configured owner (moderation stays closed)', () => {
    vi.stubEnv('NODE_ENV', 'production');
    enableClerk();
    expect(register()).toBeUndefined();
  });

  it('in production: still requires a database', () => {
    vi.stubEnv('NODE_ENV', 'production');
    enableClerk();
    delete process.env.DATABASE_URL;
    expect(() => register()).toThrow('Production requires DATABASE_URL');
  });

  it('outside production still requires a database for either sign-in path', () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    delete process.env.DATABASE_URL;
    expect(() => register()).toThrow('A sign-in mode requires a disposable DATABASE_URL');
    process.env.DATABASE_URL = REAL_DATABASE_URL;
    enableClerk();
    delete process.env.DATABASE_URL;
    expect(() => register()).toThrow('A sign-in mode requires a disposable DATABASE_URL');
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

  it('starts the demo personas in production with switch, origin and full demo config', () => {
    vi.stubEnv('NODE_ENV', 'production');
    enablePreviewDemo();
    expect(register()).toBeUndefined();
  });

  it('refuses the demo path in production without the switch or without the origin', () => {
    vi.stubEnv('NODE_ENV', 'production');
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    process.env.RR20_PREVIEW_ORIGIN = 'https://preview.example.com';
    expect(() => register()).toThrow('RR20_PREVIEW_DEMO_AUTH=enabled');
    process.env.RR20_PREVIEW_DEMO_AUTH = 'enabled';
    delete process.env.RR20_PREVIEW_ORIGIN;
    expect(() => register()).toThrow('RR20_PREVIEW_ORIGIN');
  });

  it('still requires secret, token and database behind the production preview switch', () => {
    vi.stubEnv('NODE_ENV', 'production');
    enablePreviewDemo();
    delete process.env.RR20_DEMO_AUTH_SECRET;
    expect(() => register()).toThrow('RR20_DEMO_AUTH_SECRET');
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    delete process.env.RR20_DEMO_MODERATOR_TOKEN;
    expect(() => register()).toThrow('RR20_DEMO_MODERATOR_TOKEN');
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    delete process.env.DATABASE_URL;
    expect(() => register()).toThrow('Production requires DATABASE_URL');
  });

  it('refuses an unknown switch value everywhere', () => {
    process.env.RR20_PREVIEW_DEMO_AUTH = 'on';
    expect(() => register()).toThrow("RR20_PREVIEW_DEMO_AUTH must be 'enabled' or unset");
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => register()).toThrow("RR20_PREVIEW_DEMO_AUTH must be 'enabled' or unset");
  });

  it('runs both sign-in paths at once in production behind the preview switch (RR-10 coexistence)', () => {
    vi.stubEnv('NODE_ENV', 'production');
    enablePreviewDemo();
    enableClerk();
    expect(register()).toBeUndefined();
  });

  it('is inert outside the demo path: clerk mode and the dev demo path run unchanged', () => {
    enableClerk();
    process.env.RR20_PREVIEW_DEMO_AUTH = 'enabled';
    process.env.RR20_PREVIEW_ORIGIN = 'https://preview.example.com';
    expect(register()).toBeUndefined();
    delete process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.CLERK_SECRET_KEY;
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    expect(register()).toBeUndefined();
  });
});

describe('startup guard: in-app cleanup and limit mode (RR-23)', () => {
  it('refuses an unknown limit mode everywhere; accepts both real ones, and empty as unset', () => {
    process.env[INTAKE_LIMIT_MODE_ENV] = 'golive';
    expect(() => register()).toThrow("RR20_INTAKE_LIMIT_MODE must be 'pre-launch' or 'launch' (or unset)");
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => register()).toThrow("RR20_INTAKE_LIMIT_MODE must be 'pre-launch' or 'launch' (or unset)");
    enableClerk();
    process.env[INTAKE_LIMIT_MODE_ENV] = 'pre-launch';
    expect(register()).toBeUndefined();
    process.env[INTAKE_LIMIT_MODE_ENV] = 'launch';
    expect(register()).toBeUndefined();
    process.env[INTAKE_LIMIT_MODE_ENV] = '';
    expect(register()).toBeUndefined();
  });

  it('starts the in-app retention cleanup once configuration checks pass — and never inside tests', () => {
    enableClerk();
    const start = vi.spyOn(cleanupScheduler, 'startRetentionCleanup').mockReturnValue(() => {});
    try {
      // Under Vitest the runner sets VITEST, exactly like it does for the real startup
      // tests: register() validates without starting a background purge against the
      // shared disposable test database.
      expect(register()).toBeUndefined();
      expect(start).not.toHaveBeenCalled();
      // With VITEST absent — the real server's situation — the same configuration
      // starts the throttled cleanup exactly once, after every check has passed.
      const vitest = process.env.VITEST;
      delete process.env.VITEST;
      try {
        expect(register()).toBeUndefined();
        expect(start).toHaveBeenCalledTimes(1);
      } finally {
        if (vitest !== undefined) process.env.VITEST = vitest;
      }
    } finally {
      start.mockRestore();
    }
  });
});
