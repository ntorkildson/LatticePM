/**
 * Where this suite expects Postgres, and under what database name.
 *
 * `MCP_TEST_DATABASE_URL` wins outright. Otherwise the host and credentials come from
 * `TEST_DATABASE_URL` if it is set — so one environment variable still configures the whole
 * monorepo — but the *database name* is always replaced with this suite's own.
 *
 * All four database-backed suites drop and recreate at startup against the same server, and
 * `pnpm -r test` runs siblings concurrently once their dependencies are built. Honouring a
 * shared `TEST_DATABASE_URL` verbatim meant this suite dropped another's schema mid-run. Same
 * rule, same wording, as `packages/search/test/helpers/config.ts`.
 */
export const MCP_TEST_DATABASE = 'lattice_mcp_test';
const DEFAULT_HOST_URL = 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

export const DEFAULT_TEST_DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:5432/${MCP_TEST_DATABASE}`;

export function testDatabaseUrl(): string {
  const explicit = process.env.MCP_TEST_DATABASE_URL;
  if (explicit !== undefined && explicit.length > 0) return explicit;

  const base = new URL(process.env.TEST_DATABASE_URL ?? DEFAULT_HOST_URL);
  base.pathname = `/${MCP_TEST_DATABASE}`;
  return base.toString();
}
