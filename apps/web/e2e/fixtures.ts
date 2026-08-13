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
 *
 * AUTHENTICATION IS REAL, AND THAT CHANGED IN M2. This suite used to run against a server in
 * `LATTICE_AUTH_MODE=dev` with `lattice.devMode` seeded into `localStorage`, because before M2
 * there was no credential a browser could hold. There is now, so the server runs in `token` mode
 * and both halves of the harness go through the real door: `account` registers the instance's
 * first admin (or notices somebody already did), `api` signs the SDK in, and `open` fills in the
 * sign-in form. The dev hatch still exists in the product and is tested by `apps/web/test`; it is
 * no longer what holds this suite up.
 *
 * ACCOUNTS SURVIVE TRUNCATION ON PURPOSE. `principal` is not in `GRAPH_TABLES`, so the admin
 * registered by the first spec is reused by the rest, and `account` costs one `/auth/status`
 * after that. The one spec that needs an unclaimed instance — first-run registration — resets
 * that state itself with `resetAccounts`, and re-registers on its way through, so it can run in
 * any order.
 */

const GRAPH_TABLES = [
  'node_facet',
  'path_alias',
  'edge',
  // `message` cascades into `message_reference` and `channel_read`, but naming them is cheaper
  // than the afternoon spent finding out that it did not.
  'message_reference',
  'channel_read',
  'message',
  'lens',
  'channel',
  'node',
  'event',
  'idempotency_key',
];

const DEFAULT_DB_URL = 'postgres://postgres:postgres@127.0.0.1:5432/lattice_web_e2e';

/** The instance's admin. One account, reused by every spec; see the header. */
export const ACCOUNT = {
  handle: 'nate',
  displayName: 'Nate',
  password: 'correct-horse-battery-staple',
} as const;

export interface Fixtures {
  api: LatticeClient;
  db: Client;
  /** The signed-in admin's credentials, guaranteed to exist by the time a spec body runs. */
  account: typeof ACCOUNT;
  /** Open the app, pointed at the test API and signed in through the real form. */
  open: (path?: string) => Promise<void>;
  page: Page;
}

/**
 * Make sure the instance has its admin, without caring whether this is the first spec.
 *
 * `cookies: false` so this probe cannot leave a session lying around in the client that performs
 * it; the `api` fixture signs in deliberately, on its own client.
 */
async function ensureAdmin(): Promise<void> {
  const probe = new LatticeClient({ baseUrl: API_URL, cookies: false });
  const status = await probe.auth.status();
  if (status.instanceClaimed) return;
  await probe.auth.register({
    handle: ACCOUNT.handle,
    displayName: ACCOUNT.displayName,
    password: ACCOUNT.password,
  });
}

/**
 * Return the instance to "nobody has ever registered here".
 *
 * Only the first-run spec calls this. `principal` cascades into `instance_claim`,
 * `principal_credential`, `session`, `invite`, and `path_grant`, which is the whole of the auth
 * state, and into `event` and `api_token`, which the graph truncation clears anyway.
 */
export async function resetAccounts(db: Client): Promise<void> {
  await db.query('TRUNCATE principal CASCADE');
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

  // Depends on `db` so the graph is truncated before the account is settled, which keeps the
  // ordering of "wipe, then set up" the same as it was before authentication existed.
  account: async ({ db: _db }, use) => {
    await ensureAdmin();
    await use(ACCOUNT);
  },

  api: async ({ account }, use) => {
    const client = new LatticeClient({ baseUrl: API_URL });
    await client.auth.login({ handle: account.handle, password: account.password });
    await use(client);
  },

  open: async ({ page, account }, use) => {
    await use(async (path = '/') => {
      // The API address is seeded before any script runs. The credential is not: it is an
      // httpOnly cookie this code cannot write, which is the point of it, so the form below is
      // the only way in.
      await page.addInitScript(
        ([apiUrl]) => {
          window.localStorage.setItem('lattice.apiUrl', apiUrl!);
          window.localStorage.removeItem('lattice.devMode');
          window.localStorage.removeItem('lattice.tree.expanded');
          // A sentinel that survives soft navigation and dies on reload, so a test can prove a
          // change arrived over the socket rather than through a refresh.
          (window as unknown as { __latticeLoadId: number }).__latticeLoadId = Date.now();
        },
        [API_URL],
      );
      await page.goto(`/#${path}`);
      await signIn(page, account);
      await page.getByTestId('connection-badge').waitFor();
    });
  },
});

/**
 * Get past the gate, if the gate is there.
 *
 * Conditional because the session cookie outlives a navigation within one browser context, so a
 * second `open()` in the same spec finds the app already signed in. Waiting for *either* outcome
 * first is what keeps this from racing the `checking` state, which renders before the app knows
 * which of the two it is.
 */
async function signIn(page: Page, account: typeof ACCOUNT): Promise<void> {
  await page.waitForSelector('[data-testid="sign-in"], [data-testid="connection-badge"]');
  if (!(await page.getByTestId('sign-in').isVisible())) return;

  await page.getByTestId('tab-signin').click();
  await page.getByTestId('handle-input').fill(account.handle);
  await page.getByTestId('password-input').fill(account.password);
  await page.getByTestId('auth-submit').click();
}

export const expect = test.expect;

/**
 * Make sure a facet key exists, carrying the values a spec is about to use.
 *
 * The REGISTRY survives truncation, deliberately and for the reason in this file's header:
 * `facet_key` is not in `GRAPH_TABLES` because wiping the vocabulary would leave `createNode`
 * with no kind to resolve a workflow from. So the first spec to run creates the key and every
 * later one finds it already there — including one that needs a value the first did not register,
 * which is precisely the cross-spec failure this helper exists to prevent. `node_facet` IS
 * truncated, so the tags themselves are per-spec and every resolved set is rebuilt by the trigger
 * from scratch.
 */
export async function ensureFacetKey(
  api: LatticeClient,
  key: string,
  values: readonly string[],
): Promise<void> {
  const vocabulary = await api.facets.vocabulary();
  const existing = vocabulary.find((entry) => entry.key === key);
  if (existing === undefined) {
    await api.facets.createKey({ key, multi: true, inheritable: true, values: [...values] });
    return;
  }
  const missing = values.filter((value) => !existing.values.some((row) => row.value === value));
  if (missing.length > 0) await api.facets.addValues(key, { values: [...missing] });
}

/** The page's load sentinel. Unchanged across an update means nothing reloaded. */
export async function loadId(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __latticeLoadId: number }).__latticeLoadId);
}

/** Wait until the client-side search index has finished its first snapshot. */
export async function indexReady(page: Page): Promise<void> {
  await expect(page.getByTestId('connection-badge')).toHaveAttribute('data-index-phase', 'live');
}
