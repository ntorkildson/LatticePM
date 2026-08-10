import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    /**
     * Everything in this package is pure or in-memory. There is no database, no network, and
     * no shared fixture, so files run in parallel and the suite stays fast enough to run on
     * every save.
     */
    include: ['test/**/*.test.ts'],
  },
});
