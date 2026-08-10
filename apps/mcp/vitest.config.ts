import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    globalSetup: ['./test/global-setup.ts'],
    /**
     * One database, one MCP server per file, truncation between tests. Same reasoning as the
     * other two suites: parallel files against a shared database turn truncation into a race,
     * and this suite is far too small for that trade to pay.
     */
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
    include: ['test/**/*.test.ts'],
  },
});
