import { defineConfig } from '@playwright/test';

// The permanent browser journey (RR-33 Tests 3A item 5): one Chromium run
// against a real `next start` server and the disposable journey database that
// scripts/journey-db.sh provisions (snapshot + migrations + deterministic
// fixture). Nothing here is mocked — the journey exercises the real UI, the
// real store, the fake-but-guarded demo sign-in and the owner moderation path.
//
// Local run: npm run test:journey (provisions the database, builds, runs).
// CI: the modern-app.yml journey job runs the same steps.
const PORT = Number(process.env.JOURNEY_PORT ?? 31832);
const BASE_URL = process.env.JOURNEY_BASE_URL ?? `http://localhost:${PORT}`;
// The journey database is the fixed rr20_journey_test name on the cluster the
// standard libpq variables name — the same ones scripts/journey-db.sh honors —
// so CI can point the whole stack at its postgres service through environment
// alone. User and password are URL-encoded so a credential containing a URL
// reserved character cannot split the connection URL apart.
const JOURNEY_DATABASE_URL = `postgres://${encodeURIComponent(process.env.PGUSER ?? 'postgres')}:${encodeURIComponent(process.env.PGPASSWORD ?? 'postgres')}@${process.env.PGHOST ?? 'localhost'}:${process.env.PGPORT ?? '5432'}/rr20_journey_test`;

export default defineConfig({
  testDir: './website/e2e',
  // One browser journey against one server and one database: no parallelism.
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  // The demo owner token and session secret are journey fixtures, not secrets:
  // they are valid only against a database this stack provisioned as
  // disposable, and the app refuses demo sign-in outright in production
  // without the hosted-preview switch.
  use: { baseURL: BASE_URL },
  reporter: 'list',
  webServer: {
    command: 'npx next start website',
    url: BASE_URL,
    timeout: 120_000,
    // Always a fresh server in CI; locally a leftover server on the port makes
    // the run fail loudly instead of silently testing something stale.
    reuseExistingServer: false,
    env: {
      PORT: String(PORT),
      DATABASE_URL: JOURNEY_DATABASE_URL,
      RR20_DEMO_AUTH: 'enabled',
      RR20_DEMO_AUTH_SECRET: 'rr-journey-demo-secret',
      RR20_DEMO_MODERATOR_TOKEN: 'rr-journey-owner-token-0123456789',
      // RR-36: a production boot needs these explicitly. The journey server is reached
      // directly on localhost, so direct is the honest trust mode.
      RR20_PEER_TRUST: 'direct',
      RR20_SENDER_KEY_SECRET: 'rr-journey-sender-secret',
      RR20_PREVIEW_DEMO_AUTH: 'enabled',
      RR20_PREVIEW_ORIGIN: BASE_URL,
    },
  },
});
