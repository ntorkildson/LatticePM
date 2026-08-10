import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    globalSetup: ['./test/global-setup.ts'],
    /**
     * The parser, ranking, and local-provider suites are pure and would parallelise happily.
     * The Postgres suite shares one database with itself. Serial files keep the two honest
     * without a database-per-worker arrangement this suite is far too small to need.
     */
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
    include: ['test/**/*.test.ts'],
  },
});
