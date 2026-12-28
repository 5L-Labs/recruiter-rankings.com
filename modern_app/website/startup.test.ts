import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dropTestTables } from '../src/test/db-guard';
import pg from 'pg';
import * as cleanupScheduler from './cleanup-scheduler';
import { register } from './instrumentation';
import { INTAKE_LIMIT_MODE_ENV } from './intake-limit-mode';
import { APPROVED_SOURCE_SHA256 } from './synthetic-store';

// RR-7/RR-10 startup guard: the two sign-in paths coexist. Production accepts real Clerk,
// and the demo personas only behind RR20_PREVIEW_DEMO_AUTH plus the declared preview
// origin (RR-23); development accepts either path or both, never neither. Production
// still refuses the demo path on the strength of Clerk keys alone, and always needs
// its database.
//
// RR-33: demo-enabled startup additionally verifies the connected store carries the
// approved synthetic conversion marker (synthetic-store.ts) before the cleanup can
// start. These tests run against the shared disposable test database, so this file
// installs the marker itself and the gate cases below mutate it per check.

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
  // RR-36 production baseline; the RR-36 tests below remove each one.
  process.env.RR20_PEER_TRUST = 'proxy';
  process.env.RR20_SENDER_KEY_SECRET = 'rr36-sender-secret';
}
const LONG_TOKEN = 'rr36-owner-token-long-enough-0001';

function enableClerk() {
  process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_rr7_slice';
  process.env.CLERK_SECRET_KEY = 'sk_test_rr7_slice';
}

// The marker table the gate reads, in the exact shape reviews/convert.sql creates it.
// The gate only reads source_sha256, but the contract row also records the
// conversion counts (CONVERSION-MANIFEST.md), so the fixture carries the real
// recorded values and stays interchangeable with a genuinely converted store.
const MARKER_TABLE = `
  CREATE TABLE rr8_conversion (
    id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    source_sha256 character varying(64) NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
    converted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    legacy_reviews integer NOT NULL,
    kept_reviews integer NOT NULL,
    deduped_reviews integer NOT NULL,
    approved_reviews integer NOT NULL,
    pending_reviews integer NOT NULL,
    metrics_kept integer NOT NULL
  )`;

const MARKER_ROW = [APPROVED_SOURCE_SHA256, 166, 160, 6, 153, 7, 370];

async function installApprovedMarker() {
  // Drop first: convert.test.ts legitimately leaves a converted rr8_conversion
  // behind in the shared test database, and CREATE IF NOT EXISTS would then
  // collide with that table's NOT NULL count columns.
  await dropTestTables(markerClient, { base: false, extra: ['rr8_conversion'] });
  await markerClient.query(MARKER_TABLE);
  await markerClient.query(
    `INSERT INTO rr8_conversion
       (source_sha256, legacy_reviews, kept_reviews, deduped_reviews, approved_reviews, pending_reviews, metrics_kept)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    MARKER_ROW,
  );
}

let markerClient: pg.Client;

beforeAll(async () => {
  markerClient = new pg.Client({ connectionString: REAL_DATABASE_URL });
  await markerClient.connect();
  await installApprovedMarker();
});
afterAll(async () => {
  await dropTestTables(markerClient, { base: false, extra: ['rr8_conversion'] });
  await markerClient.end();
});

beforeEach(clearEnv);
afterEach(() => { clearEnv(); delete process.env.RR20_PEER_TRUST; delete process.env.RR20_SENDER_KEY_SECRET; vi.unstubAllEnvs(); });

describe('startup guard', () => {
  it('does nothing during the production build phase', async () => {
    process.env.NEXT_PHASE = 'phase-production-build';
    try { await expect(register()).resolves.toBeUndefined(); } finally { delete process.env.NEXT_PHASE; }
  });

  it('accepts the complete demo configuration outside production', async () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = LONG_TOKEN;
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
    process.env.RR20_DEMO_MODERATOR_TOKEN = LONG_TOKEN;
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
    process.env.RR20_DEMO_MODERATOR_TOKEN = LONG_TOKEN;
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
    process.env.RR20_DEMO_MODERATOR_TOKEN = LONG_TOKEN;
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
    process.env.RR20_DEMO_MODERATOR_TOKEN = LONG_TOKEN;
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
    process.env.RR20_DEMO_MODERATOR_TOKEN = LONG_TOKEN;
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
    process.env.RR20_DEMO_MODERATOR_TOKEN = LONG_TOKEN;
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
    process.env.RR20_DEMO_MODERATOR_TOKEN = LONG_TOKEN;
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

describe('RR-33 synthetic store gate', () => {
  const enableDemo = () => {
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = LONG_TOKEN;
  };

  // The file-level beforeAll installs the approved marker; every case below
  // mutates it, so restore the approved row (and the table) before each check.
  beforeEach(() => installApprovedMarker());

  afterEach(() => { delete process.env.NEXT_RUNTIME; });

  // The gate only exists in the Node server (the Edge bundle drops its 'pg'
  // import — see instrumentation.ts), so these cases declare the Node runtime
  // exactly like the real one does.
  it('starts the demo path — and both paths at once — against the approved synthetic store', async () => {
    process.env.NEXT_RUNTIME = 'nodejs';
    enableDemo();
    await expect(register()).resolves.toBeUndefined();
    enableClerk();
    await expect(register()).resolves.toBeUndefined();
  });

  it('refuses demo-enabled startup on a conversion marker from a different snapshot', async () => {
    process.env.NEXT_RUNTIME = 'nodejs';
    enableDemo();
    const foreign = 'c'.repeat(64);
    await markerClient.query('UPDATE rr8_conversion SET source_sha256 = $1', [foreign]);
    await expect(register()).rejects.toThrow('requires the approved synthetic store');
  });

  it('refuses demo-enabled startup on an empty marker table', async () => {
    process.env.NEXT_RUNTIME = 'nodejs';
    enableDemo();
    await markerClient.query('DELETE FROM rr8_conversion');
    await expect(register()).rejects.toThrow('rr8_conversion has no row');
  });

  it('refuses demo-enabled startup when the marker table is absent', async () => {
    process.env.NEXT_RUNTIME = 'nodejs';
    enableDemo();
    await markerClient.query('DROP TABLE rr8_conversion');
    await expect(register()).rejects.toThrow('no rr8_conversion table');
  });

  it('refuses demo-enabled startup on an unreachable store — and starts no cleanup (fail closed before the purge)', async () => {
    enableDemo();
    const start = vi.spyOn(cleanupScheduler, 'startRetentionCleanup').mockReturnValue(() => {});
    const vitest = process.env.VITEST;
    delete process.env.VITEST;
    process.env.NEXT_RUNTIME = 'nodejs';
    process.env.DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:1/rr_test';
    try {
      await expect(register()).rejects.toThrow('requires the approved synthetic store');
      expect(start).not.toHaveBeenCalled();
    } finally {
      process.env.DATABASE_URL = REAL_DATABASE_URL;
      if (vitest !== undefined) process.env.VITEST = vitest;
      start.mockRestore();
    }
  });

  it('exempts Clerk-only startup from the marker check, while the demo path refuses the very same store', async () => {
    await markerClient.query('DROP TABLE rr8_conversion');
    process.env.NEXT_RUNTIME = 'nodejs';
    enableClerk();
    await expect(register()).resolves.toBeUndefined();
    // The demo personas still require the marker on the identical store.
    enableDemo();
    await expect(register()).rejects.toThrow('requires the approved synthetic store');
  });
});

describe('RR-36 startup hardening', () => {
  function previewDemo() {
    vi.stubEnv('NODE_ENV', 'production');
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 's';
    process.env.RR20_DEMO_MODERATOR_TOKEN = LONG_TOKEN;
    process.env.RR20_PREVIEW_DEMO_AUTH = 'enabled';
    process.env.RR20_PREVIEW_ORIGIN = 'https://preview.example.com';
  }

  it('refuses production without an explicit RR20_PEER_TRUST, and an unknown value anywhere', async () => {
    previewDemo();
    await expect(register()).resolves.toBeUndefined();
    delete process.env.RR20_PEER_TRUST;
    await expect(register()).rejects.toThrow('Production requires RR20_PEER_TRUST');
    process.env.RR20_PEER_TRUST = 'Proxy';
    await expect(register()).rejects.toThrow("RR20_PEER_TRUST must be 'direct' or 'proxy'");
    vi.stubEnv('NODE_ENV', 'test');
    await expect(register()).rejects.toThrow("RR20_PEER_TRUST must be 'direct' or 'proxy'");
    // Outside production, unset keeps the documented 'direct' default.
    delete process.env.RR20_PEER_TRUST;
    await expect(register()).resolves.toBeUndefined();
  });

  it('refuses a demo production boot without RR20_SENDER_KEY_SECRET or with a short owner token', async () => {
    previewDemo();
    delete process.env.RR20_SENDER_KEY_SECRET;
    await expect(register()).rejects.toThrow('RR20_SENDER_KEY_SECRET');
    process.env.RR20_SENDER_KEY_SECRET = 'rr36-sender-secret';
    process.env.RR20_DEMO_MODERATOR_TOKEN = 'short-token';
    await expect(register()).rejects.toThrow('at least 24 characters');
    process.env.RR20_DEMO_MODERATOR_TOKEN = LONG_TOKEN;
    await expect(register()).resolves.toBeUndefined();
  });
});
