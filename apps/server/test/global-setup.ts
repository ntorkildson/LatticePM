import pg from 'pg';
import { createPool, migrate } from '@lattice/db';
import { DEFAULT_TEST_DATABASE_URL } from './helpers/config.js';

/**
 * Drop, create, and migrate the API test database.
 *
 * Same shape as the core suite's setup, pointed at its own database. Doing it from empty on
 * every run means migration 0003 — the token table, the idempotency table, and the NOTIFY
 * trigger this suite depends on — is re-proved to apply cleanly rather than assumed.
 */
export default async function setup(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;
  const target = new URL(url);
  const databaseName = decodeURIComponent(target.pathname.replace(/^\//, ''));
  if (databaseName.length === 0) {
    throw new Error(`TEST_DATABASE_URL has no database name: ${url}`);
  }

  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';

  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  try {
    await admin.connect();
  } catch (error) {
    throw new Error(
      `Cannot reach Postgres at ${adminUrl.host}. See apps/server/test/README.md. ` +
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

  process.env.TEST_DATABASE_URL = url;
  process.env.DATABASE_URL = url;
}
