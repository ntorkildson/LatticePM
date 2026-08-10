import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

/**
 * Migration runner.
 *
 * Migrations are hand-written plain SQL applied in filename order, each inside its own
 * transaction, recorded in `lattice_migration` with a checksum. The doc calls for "plain SQL
 * files we can read and edit" (§10) and this schema needs things a schema differ will not
 * produce faithfully: an ltree column with a GIST index, a three-column foreign key, a
 * generated tsvector column, and two triggers. Generating that from TypeScript declarations and
 * then hand-patching the output is worse than writing it once.
 *
 * The checksum is a guard rail, not version control: editing an applied migration is an error
 * that shows up on the next deploy rather than silently diverging environments.
 */

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

const LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS lattice_migration (
  name       text PRIMARY KEY,
  checksum   text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

export interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

export interface MigrateResult {
  applied: string[];
  alreadyApplied: string[];
}

export async function loadMigrations(dir: string = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const entries = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  return Promise.all(
    entries.map(async (name) => {
      const sql = await readFile(join(dir, name), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    }),
  );
}

/**
 * Apply every migration that has not been applied yet.
 *
 * Takes a Pool rather than a Database because migrations are raw DDL; routing them through the
 * typed query layer would only add a translation step that has nothing to translate.
 */
export async function migrate(
  pool: pg.Pool,
  options: { dir?: string; onApply?: (name: string) => void } = {},
): Promise<MigrateResult> {
  const migrations = await loadMigrations(options.dir);
  const client = await pool.connect();
  const applied: string[] = [];
  const alreadyApplied: string[] = [];

  try {
    await client.query(LEDGER_DDL);
    const { rows } = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM lattice_migration',
    );
    const ledger = new Map(rows.map((r) => [r.name, r.checksum]));

    for (const migration of migrations) {
      const recorded = ledger.get(migration.name);
      if (recorded !== undefined) {
        if (recorded !== migration.checksum) {
          throw new Error(
            `Migration ${migration.name} has already been applied but its contents changed. ` +
              `Applied migrations are immutable; add a new migration instead.`,
          );
        }
        alreadyApplied.push(migration.name);
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query('INSERT INTO lattice_migration (name, checksum) VALUES ($1, $2)', [
          migration.name,
          migration.checksum,
        ]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${migration.name} failed: ${(error as Error).message}`, {
          cause: error,
        });
      }
      applied.push(migration.name);
      options.onApply?.(migration.name);
    }
  } finally {
    client.release();
  }

  return { applied, alreadyApplied };
}

/**
 * Drop everything Lattice owns and re-apply from empty.
 *
 * Used by the test harness and by `pnpm db:reset`. Dropping the schema rather than truncating
 * is what makes "migrations run clean from empty" a claim the test suite actually checks on
 * every run instead of a claim someone verified once.
 */
export async function resetSchema(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    client.release();
  }
}
