import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { register } from './instrumentation';

// RR-7 startup guard: exactly one sign-in mode per environment. Production runs real
// Clerk only and refuses the demo path outright; development accepts the demo path (as
// before) or Clerk, never both, never neither. RR-23 hosted preview: production may run
// the demo personas only behind RR20_PREVIEW_DEMO_AUTH plus the declared preview origin.

const REAL_DATABASE_URL = process.env.DATABASE_URL;

function clearEnv() {
  delete process.env.RR20_DEMO_AUTH;
  delete process.env.RR20_DEMO_AUTH_SECRET;
  delete process.env.RR20_DEMO_MODERATOR_TOKEN;
  delete process.env.RR20_PREVIEW_DEMO_AUTH;
  delete process.env.RR20_PREVIEW_ORIGIN;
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

  it('refuses an ambiguous configuration: demo and clerk at once', () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    enableClerk();
    expect(() => register()).toThrow('both configured');
  });

  it('refuses to start with no sign-in mode at all', () => {
    expect(() => register()).toThrow('refuses to start without a sign-in mode');
  });

  it('in production: requires the clerk keys and refuses the demo setting without the preview switch', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => register()).toThrow('Production requires real Clerk sign-in');
    process.env.RR20_DEMO_AUTH = 'enabled';
    expect(() => register()).toThrow('needs the hosted-preview switch');
    delete process.env.RR20_DEMO_AUTH;
    enableClerk();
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

  it('refuses an unknown switch value everywhere, and still refuses demo plus clerk in production', () => {
    process.env.RR20_PREVIEW_DEMO_AUTH = 'on';
    expect(() => register()).toThrow("RR20_PREVIEW_DEMO_AUTH must be 'enabled' or unset");
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => register()).toThrow("RR20_PREVIEW_DEMO_AUTH must be 'enabled' or unset");
    process.env.RR20_PREVIEW_DEMO_AUTH = 'enabled';
    process.env.RR20_PREVIEW_ORIGIN = 'https://preview.example.com';
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 't';
    enableClerk();
    expect(() => register()).toThrow('both configured');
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
