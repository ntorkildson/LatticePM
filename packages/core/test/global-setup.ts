import pg from 'pg';
import { createPool } from '@lattice/db';
import { migrate } from '@lattice/db';
import { DEFAULT_TEST_DATABASE_URL } from './helpers/config.js';

/**
 * Create the test database from scratch and migrate it.
 *
 * Dropping and recreating on every run is what makes "migrations apply cleanly to an empty
 * Postgres" (workstream 1's done-condition) a claim this suite re-checks continuously, rather
 * than one somebody verified once and then broke in a later migration.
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
      `Cannot reach Postgres at ${adminUrl.host}. Start one with \`docker compose up -d\` and set ` +
        `TEST_DATABASE_URL, or see packages/core/test/README.md. Original error: ${(error as Error).message}`,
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
}
