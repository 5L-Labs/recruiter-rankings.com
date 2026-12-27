import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    // Unit/integration tests live in *.test.ts files; the Playwright browser
    // journey lives in *.spec.ts files and runs under its own runner (see
    // playwright.config.ts and scripts/journey-db.sh). Pinning the pattern
    // keeps `npm test` from ever sweeping the journey into the vitest run.
    include: ['**/*.test.ts'],
    // Test files share one database and truncate it, so they must not run concurrently.
    fileParallelism: false,
    env: {
      DATABASE_URL:
        process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rr_test',
    },
  },
});
