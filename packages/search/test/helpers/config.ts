/**
 * Where this suite expects Postgres, and under what database name.
 *
 * `SEARCH_TEST_DATABASE_URL` wins outright. Otherwise the host and credentials come from
 * `TEST_DATABASE_URL` if it is set — so one environment variable still configures the whole
 * monorepo — but the *database name* is always replaced with this package's own. Two suites
 * dropping and recreating the same database concurrently is the failure this avoids.
 */
export const SEARCH_TEST_DATABASE = 'lattice_search_test';
const DEFAULT_HOST_URL = 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

export function searchTestDatabaseUrl(): string {
  const explicit = process.env.SEARCH_TEST_DATABASE_URL;
  if (explicit !== undefined && explicit.length > 0) return explicit;

  const base = new URL(process.env.TEST_DATABASE_URL ?? DEFAULT_HOST_URL);
  base.pathname = `/${SEARCH_TEST_DATABASE}`;
  return base.toString();
}
