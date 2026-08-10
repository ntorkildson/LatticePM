/**
 * Where the test suite expects to find Postgres.
 *
 * The default targets a Postgres listening on the standard port with the `postgres` superuser,
 * which is what a plain `apt install postgresql-16` gives you and what CI containers usually
 * provide. `docker compose up -d` in this repo publishes on 5433 instead, so that path needs
 * TEST_DATABASE_URL set — see packages/core/test/README.md.
 */
export const DEFAULT_TEST_DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:5432/lattice_test';

export function testDatabaseUrl(): string {
  return process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;
}
