/**
 * Where the API suite expects Postgres.
 *
 * A different database name from the core suite on purpose: the two run against the same server,
 * each drops and recreates its own database at startup, and sharing a name would mean whichever
 * started second deleted the other's schema mid-run.
 */
export const DEFAULT_TEST_DATABASE_URL =
  'postgres://postgres:postgres@127.0.0.1:5432/lattice_api_test';

export function testDatabaseUrl(): string {
  return process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;
}
