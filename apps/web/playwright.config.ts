import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end against a real server and a real Postgres.
 *
 * Two servers, started by Playwright and torn down with it: the API (which resets and migrates
 * its own database before opening its port, so ordering is not a question) and a production
 * build of this app served by `vite preview`. A production build rather than the dev server
 * because that is what ships, and because a bundle that only works under HMR is a bundle nobody
 * has tested.
 *
 * `workers: 1`. Every spec drives the same database and the same live socket; running them in
 * parallel would make the fixtures race each other, and this suite's value is in what it proves
 * rather than in how fast it proves it.
 */

const API_PORT = Number(process.env.WEB_E2E_API_PORT ?? 4010);
const APP_PORT = Number(process.env.WEB_E2E_APP_PORT ?? 4173);

export const API_URL = `http://127.0.0.1:${API_PORT}`;
export const APP_URL = `http://127.0.0.1:${APP_PORT}`;

export default defineConfig({
  testDir: './e2e',
  testMatch: /.*\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: {
    // Every page starts pointed at the API by query string, which is also the mechanism a
    // developer uses to aim one build at another server.
    baseURL: APP_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    colorScheme: 'dark',
    viewport: { width: 1440, height: 900 },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'pnpm exec tsx e2e/start-api.ts',
      port: API_PORT,
      reuseExistingServer: false,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 120_000,
    },
    {
      command: `pnpm exec vite build && pnpm exec vite preview --port ${APP_PORT} --strictPort`,
      port: APP_PORT,
      reuseExistingServer: false,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 180_000,
    },
  ],
});
