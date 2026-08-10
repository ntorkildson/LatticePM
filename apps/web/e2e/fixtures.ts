import { test as base, type Page } from '@playwright/test';
import { Client } from 'pg';
import { LatticeClient } from '@lattice/sdk';
import { API_URL } from '../playwright.config.js';

/**
 * What every spec gets.
 *
 * `api` is the real typed SDK talking to the real server, used for setup and for the one thing
 * the browser cannot assert on its own: whether a row exists. `db` is a direct connection, for
 * the same reason — "the node has a channel row" is a claim about Postgres, and asking the API
 * whether it did its job would be asking the defendant.
 *
 * Truncation between tests covers the node graph only. Workflows, node kinds, and principals are
 * seeded by migration `0002` and by the server on demand; wiping them would leave `createNode`
 * with no kind to resolve a workflow from, which is a fixture bug that looks like a product bug.
 */

const GRAPH_TABLES = [
  'node_facet',
  'path_alias',
  'edge',
  'message',
  'lens',
  'channel',
  'node',
  'event',
  'idempotency_key',
];

const DEFAULT_DB_URL = 'postgres://postgres:postgres@127.0.0.1:5432/lattice_web_e2e';

export interface Fixtures {
  api: LatticeClient;
  db: Client;
  /** Open the app, pointed at the test API and already past the sign-in gate. */
  open: (path?: string) => Promise<void>;
  page: Page;
}

export const test = base.extend<Fixtures>({
  // Playwright reads the destructured names to build its fixture dependency graph, so the empty
  // pattern is the documented way to say "this one depends on nothing". It is syntax, not a typo.
  // eslint-disable-next-line no-empty-pattern
  db: async ({}, use) => {
    const client = new Client({
      connectionString: process.env.WEB_E2E_DATABASE_URL ?? DEFAULT_DB_URL,
    });
    await client.connect();
    // `event` is not restarted: the identity column is the cursor every client resumes from, and
    // resetting it mid-run would make a live subscription see the past as the future.
    await client.query(`TRUNCATE ${GRAPH_TABLES.join(', ')} CASCADE`);
    await use(client);
    await client.end();
  },

  api: async ({ db: _db }, use) => {
    await use(new LatticeClient({ baseUrl: API_URL }));
  },

  open: async ({ page }, use) => {
    await use(async (path = '/') => {
      // The credential and the API address are seeded before any script runs, so the app never
      // renders the sign-in gate and never has to be clicked through.
      await page.addInitScript(
        ([apiUrl]) => {
          window.localStorage.setItem('lattice.apiUrl', apiUrl!);
          window.localStorage.setItem('lattice.devMode', 'true');
          window.localStorage.removeItem('lattice.tree.expanded');
          // A sentinel that survives soft navigation and dies on reload, so a test can prove a
          // change arrived over the socket rather than through a refresh.
          (window as unknown as { __latticeLoadId: number }).__latticeLoadId = Date.now();
        },
        [API_URL],
      );
      await page.goto(`/#${path}`);
      await page.getByTestId('connection-badge').waitFor();
    });
  },
});

export const expect = test.expect;

/** The page's load sentinel. Unchanged across an update means nothing reloaded. */
export async function loadId(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __latticeLoadId: number }).__latticeLoadId);
}

/** Wait until the client-side search index has finished its first snapshot. */
export async function indexReady(page: Page): Promise<void> {
  await expect(page.getByTestId('connection-badge')).toHaveAttribute('data-index-phase', 'live');
}
