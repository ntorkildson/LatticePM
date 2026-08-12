import { sql } from 'drizzle-orm';
import { connect, loadMigrations, type Database, type Pool } from '@lattice/db';
import type { Principal } from '@lattice/schema';
import { LatticeService } from '../../src/service.js';
import { ensurePrincipal } from '../../src/principals.js';
import { testDatabaseUrl } from './config.js';

export interface Harness {
  db: Database;
  /**
   * The raw connection pool.
   *
   * Several tests assert that Postgres itself rejects a write — a state outside a node's
   * workflow, a `blocks` cycle inserted behind the service's back. Drizzle wraps driver errors
   * and replaces the message with the failed SQL, so those assertions have to go through the
   * driver to see what the database actually said.
   */
  pool: Pool;
  service: LatticeService;
  /** A human principal, recreated by `reset()`. */
  nate: Principal;
  /** An agent principal, for asserting agents travel the same paths humans do. */
  agent: Principal;
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

/**
 * Every table the registry migration does not own. TRUNCATE ... CASCADE sorts out the graph, so
 * the order is irrelevant; what matters is that the registry tables are truncated too and then
 * rebuilt from the migration, rather than patched back into shape by hand.
 *
 * Tests edit workflows — that is the point of D2 — and a test that recategorises `in_review`
 * must not leave that change visible to the next one.
 */
const ALL_TABLES = [
  'node',
  'channel',
  'edge',
  'path_alias',
  'event',
  'node_facet',
  'facet_value',
  'facet_key',
  'message',
  'lens',
  'principal',
  'node_kind',
  'workflow_transition',
  'workflow_state',
  'workflow',
];

let registrySeedSql: string | undefined;

async function loadRegistrySeed(): Promise<string> {
  if (registrySeedSql !== undefined) return registrySeedSql;
  const migrations = await loadMigrations();
  const seed = migrations.find((m) => m.name === '0002_core_registry.sql');
  if (!seed)
    throw new Error('0002_core_registry.sql not found; the test harness needs it to reset');
  registrySeedSql = seed.sql;
  return registrySeedSql;
}

export async function createHarness(): Promise<Harness> {
  const { db, pool, close } = connect({ connectionString: testDatabaseUrl() });
  const service = new LatticeService({ db });
  const seed = await loadRegistrySeed();

  const harness: Harness = {
    db,
    pool,
    service,
    // Replaced by reset(), which every suite calls in beforeEach before touching them.
    nate: undefined as unknown as Principal,
    agent: undefined as unknown as Principal,
    async reset() {
      await db.execute(sql.raw(`TRUNCATE ${ALL_TABLES.join(', ')} RESTART IDENTITY CASCADE`));
      await pool.query(seed);

      harness.nate = await ensurePrincipal(db, {
        kind: 'human',
        handle: 'nate',
        displayName: 'Nate',
        // The studio's owner, and an admin: most suites edit the registry, which is an `admin`
        // action under the M2 role policy. Tests that need a member or a contractor make one.
        role: 'admin',
      });
      harness.agent = await ensurePrincipal(db, {
        kind: 'agent',
        handle: 'inv-pm',
        displayName: 'Inventory PM',
      });
    },
    close,
  };

  return harness;
}

/** Register a facet key and its values. Nothing is seeded by migration, per D1. */
export async function registerFacet(
  db: Database,
  key: string,
  values: string[],
  options: { multi?: boolean; inheritable?: boolean } = {},
): Promise<void> {
  await db.execute(sql`
    INSERT INTO facet_key (key, multi, inheritable)
    VALUES (${key}, ${options.multi ?? true}, ${options.inheritable ?? true})
    ON CONFLICT (key) DO NOTHING
  `);
  for (const value of values) {
    await db.execute(sql`
      INSERT INTO facet_value (key, value) VALUES (${key}, ${value})
      ON CONFLICT (key, value) DO NOTHING
    `);
  }
}

/** Every node path in the database, sorted. Used to assert whole-tree invariants after a move. */
export async function allPaths(db: Database): Promise<string[]> {
  const result = await db.execute<{ path: string }>(
    sql`SELECT path::text AS path FROM node ORDER BY path`,
  );
  return result.rows.map((r) => r.path);
}

/**
 * Assert the structural invariant the doc names as the top risk for this workstream: every
 * node's stored path is its parent's path plus its own slug, every node with a parent has one
 * that exists, and every node has a channel.
 *
 * A partial path rewrite corrupts the tree silently — nothing else notices, because every query
 * still returns rows. This is the check that notices.
 */
export async function assertTreeConsistent(db: Database): Promise<void> {
  const orphans = await db.execute<{ id: string; path: string }>(sql`
    SELECT n.id, n.path::text AS path
      FROM node n
     WHERE n.parent_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM node p WHERE p.id = n.parent_id)
  `);
  if (orphans.rows.length > 0) {
    throw new Error(`nodes with a missing parent: ${JSON.stringify(orphans.rows)}`);
  }

  const mismatched = await db.execute<{ path: string; expected: string }>(sql`
    SELECT n.path::text AS path, (p.path::text || '.' || n.slug) AS expected
      FROM node n
      JOIN node p ON p.id = n.parent_id
     WHERE n.path::text <> (p.path::text || '.' || n.slug)
  `);
  if (mismatched.rows.length > 0) {
    throw new Error(
      `nodes whose path disagrees with their parent chain: ${JSON.stringify(mismatched.rows)}`,
    );
  }

  const badRoots = await db.execute<{ path: string; slug: string }>(sql`
    SELECT n.path::text AS path, n.slug
      FROM node n
     WHERE n.parent_id IS NULL AND n.path::text <> n.slug
  `);
  if (badRoots.rows.length > 0) {
    throw new Error(`root nodes whose path is not their slug: ${JSON.stringify(badRoots.rows)}`);
  }

  const channelless = await db.execute<{ path: string }>(sql`
    SELECT n.path::text AS path
      FROM node n
     WHERE NOT EXISTS (SELECT 1 FROM channel c WHERE c.id = n.id)
  `);
  if (channelless.rows.length > 0) {
    throw new Error(`nodes without a channel: ${JSON.stringify(channelless.rows)}`);
  }
}
