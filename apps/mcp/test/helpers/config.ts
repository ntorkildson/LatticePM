/**
 * Where this suite expects Postgres.
 *
 * Its own database name, for the same reason the core and API suites have theirs: all three drop
 * and recreate at startup against the same server, and a shared name means whichever starts
 * second deletes the other's schema mid-run.
 */
export const DEFAULT_TEST_DATABASE_URL =
  'postgres://postgres:postgres@127.0.0.1:5432/lattice_mcp_test';

export function testDatabaseUrl(): string {
  return process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;
}
