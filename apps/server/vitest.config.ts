import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    globalSetup: ['./test/global-setup.ts'],
    /**
     * One database, one server per file, truncation between tests: running files in parallel
     * would make that truncation a race. The suite is small enough that the serial cost is not
     * worth the class of flake it would buy.
     */
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
    include: ['test/**/*.test.ts'],
  },
});
