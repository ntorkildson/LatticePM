/**
 * Where the API suite expects Postgres, and under what database name.
 *
 * `API_TEST_DATABASE_URL` wins outright. Otherwise the host and credentials come from
 * `TEST_DATABASE_URL` if it is set — so one environment variable still configures the whole
 * monorepo — but the *database name* is always replaced with this suite's own.
 *
 * That substitution is not tidiness. This suite's global setup runs `DROP DATABASE ... WITH
 * (FORCE)` on whatever it is pointed at, and `pnpm -r test` runs sibling packages concurrently
 * once their dependencies are built. Honouring a shared `TEST_DATABASE_URL` verbatim meant the
 * API suite dropped the core suite's database out from under a running test. Same rule, same
 * wording, as `packages/search/test/helpers/config.ts`.
 */
export const API_TEST_DATABASE = 'lattice_api_test';
const DEFAULT_HOST_URL = 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

export const DEFAULT_TEST_DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:5432/${API_TEST_DATABASE}`;

export function testDatabaseUrl(): string {
  const explicit = process.env.API_TEST_DATABASE_URL;
  if (explicit !== undefined && explicit.length > 0) return explicit;

  const base = new URL(process.env.TEST_DATABASE_URL ?? DEFAULT_HOST_URL);
  base.pathname = `/${API_TEST_DATABASE}`;
  return base.toString();
}
