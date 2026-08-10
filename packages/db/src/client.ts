import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

const { Pool, types } = pg;

/**
 * Return `bigint` columns as JavaScript `BigInt` rather than as strings.
 *
 * `event.seq` is the cursor every client resumes from (§7.4). Left alone, node-postgres hands
 * back `"42"` for INT8 to avoid precision loss, and a cursor that is sometimes a string and
 * sometimes a number is exactly the kind of thing that produces an off-by-one in a replay path
 * six months from now.
 */
types.setTypeParser(types.builtins.INT8, (value) => BigInt(value));

/**
 * A Drizzle handle, including the pool underneath it.
 *
 * `$client` is on the value `drizzle()` returns but not on `NodePgDatabase`, so naming only the
 * latter understated what a `Database` is and left callers that need the raw driver — the search
 * module's `SqlExecutor` is one, deliberately, so that package can stay free of a driver
 * dependency — with no way to reach it except a second connection.
 */
export type Database = NodePgDatabase<typeof schema> & { $client: pg.Pool };

/**
 * The handle a transaction callback receives.
 *
 * Derived from `Database` rather than assembled from Drizzle's generic parameters so that a
 * Drizzle upgrade cannot quietly change what `Executor` means in `packages/core`.
 */
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Anything a query can run against.
 *
 * Every domain operation takes one of these rather than reaching for a module-level connection.
 * That is what lets `createNode` insert a node, its channel, and its event as one unit, and what
 * lets a caller compose several operations into a single transaction later without any of them
 * needing to know.
 */
export type Executor = Database | Transaction;

export interface CreatePoolOptions {
  connectionString: string;
  max?: number;
  /** Statement timeout in milliseconds. Guards against a runaway recursive path query. */
  statementTimeoutMs?: number;
}

export function createPool(options: CreatePoolOptions): pg.Pool {
  return new Pool({
    connectionString: options.connectionString,
    max: options.max ?? 10,
    statement_timeout: options.statementTimeoutMs ?? 30_000,
  });
}

export function createDatabase(pool: pg.Pool): Database {
  return drizzle(pool, { schema });
}

/** Convenience for scripts and tests: pool plus database plus a close handle. */
export function connect(options: CreatePoolOptions): {
  pool: pg.Pool;
  db: Database;
  close: () => Promise<void>;
} {
  const pool = createPool(options);
  return { pool, db: createDatabase(pool), close: () => pool.end() };
}

export { schema };
export type { Pool } from 'pg';
