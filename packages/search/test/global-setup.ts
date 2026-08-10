import pg from 'pg';
import { createPool, migrate } from '@lattice/db';
import { searchTestDatabaseUrl } from './helpers/config.js';

/**
 * Drop, create, and migrate the search module's own test database.
 *
 * Its own, deliberately. Several workstreams run their suites against the same Postgres at the
 * same time, and a shared database with truncation between tests turns that into a race that
 * fails somewhere else entirely.
 */
export default async function setup(): Promise<void> {
  const url = searchTestDatabaseUrl();
  const target = new URL(url);
  const databaseName = decodeURIComponent(target.pathname.replace(/^\//, ''));
  if (databaseName.length === 0) {
    throw new Error(`SEARCH_TEST_DATABASE_URL has no database name: ${url}`);
  }

  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';

  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  try {
    await admin.connect();
  } catch (error) {
    throw new Error(
      `Cannot reach Postgres at ${adminUrl.host}. Start one and set SEARCH_TEST_DATABASE_URL. ` +
        `Original error: ${(error as Error).message}`,
      { cause: error },
    );
  }

  try {
    const quoted = `"${databaseName.replace(/"/g, '""')}"`;
    await admin.query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${quoted}`);
  } finally {
    await admin.end();
  }

  const pool = createPool({ connectionString: url });
  try {
    const result = await migrate(pool);
    if (result.applied.length === 0) {
      throw new Error('no migrations were applied to the freshly created test database');
    }
  } finally {
    await pool.end();
  }

  process.env.SEARCH_TEST_DATABASE_URL = url;
}
