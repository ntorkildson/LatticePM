import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    globalSetup: ['./test/global-setup.ts'],
    /**
     * These are integration tests against one real Postgres database. Running files in parallel
     * against a shared database would make truncation between tests a race, and the alternative
     * — a database per worker — buys speed this suite does not need at its current size.
     */
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
    include: ['test/**/*.test.ts'],
  },
});
