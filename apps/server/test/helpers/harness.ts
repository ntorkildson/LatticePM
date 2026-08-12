import { sql } from 'drizzle-orm';
import { connect, loadMigrations, type Database, type Pool } from '@lattice/db';
import { ensurePrincipal } from '@lattice/core';
import type { Principal } from '@lattice/schema';
import { LatticeClient } from '@lattice/sdk';
import { buildServer, type LatticeServer } from '../../src/app.js';
import { issueToken } from '@lattice/core';
import type { BuildServerOptions } from '../../src/app.js';
import { testDatabaseUrl } from './config.js';

/**
 * A real server on a real port against a real Postgres.
 *
 * There is no injected transport and no mocked service. The things this suite is here to prove —
 * a `308` on an alias, a `NOTIFY` arriving over a WebSocket, an idempotent replay that does not
 * write twice — are all properties of the seams between Fastify, `packages/core`, and Postgres,
 * and a fake at any of those seams would test the fake.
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
  'api_token',
  'idempotency_key',
  'principal',
  'node_kind',
  'workflow_transition',
  'workflow_state',
  'workflow',
];

export interface ApiHarness {
  server: LatticeServer;
  db: Database;
  pool: Pool;
  baseUrl: string;
  /** Authenticated as `nate`. */
  client: LatticeClient;
  /** No credential at all. Every request through this one should be refused. */
  anonymous: LatticeClient;
  nate: Principal;
  agent: Principal;
  token: string;
  agentToken: string;
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

let registrySeedSql: string | undefined;

async function loadRegistrySeed(): Promise<string> {
  if (registrySeedSql !== undefined) return registrySeedSql;
  const migrations = await loadMigrations();
  const seed = migrations.find((m) => m.name === '0002_core_registry.sql');
  if (!seed) throw new Error('0002_core_registry.sql not found');
  registrySeedSql = seed.sql;
  return registrySeedSql;
}

export async function createApiHarness(options: BuildServerOptions = {}): Promise<ApiHarness> {
  const connectionString = testDatabaseUrl();
  const { db, pool, close: closeDb } = connect({ connectionString });
  const seed = await loadRegistrySeed();

  const server = await buildServer({
    db,
    ...options,
    config: {
      databaseUrl: connectionString,
      logLevel: 'silent',
      authMode: 'token',
      version: 'test',
      ...options.config,
    },
  });

  // Port 0: the OS picks a free one, so suites can run in parallel with each other and with a
  // development server on 4000.
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const address = server.app.server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('server did not bind a TCP port');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const harness: ApiHarness = {
    server,
    db,
    pool,
    baseUrl,
    client: new LatticeClient({ baseUrl }),
    anonymous: new LatticeClient({ baseUrl }),
    nate: undefined as unknown as Principal,
    agent: undefined as unknown as Principal,
    token: '',
    agentToken: '',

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

      const issued = await issueToken(db, { principalId: harness.nate.id, name: 'test' });
      const agentIssued = await issueToken(db, {
        principalId: harness.agent.id,
        name: 'test-agent',
      });
      harness.token = issued.token;
      harness.agentToken = agentIssued.token;
      harness.client.setToken(issued.token);
    },

    async close() {
      await server.close();
      await closeDb();
    },
  };

  return harness;
}

/** Register a facet key and its values directly, the way a template or an admin would. */
export async function registerFacet(db: Database, key: string, values: string[]): Promise<void> {
  await db.execute(sql`
    INSERT INTO facet_key (key, multi, inheritable) VALUES (${key}, true, true)
    ON CONFLICT (key) DO NOTHING
  `);
  for (const value of values) {
    await db.execute(sql`
      INSERT INTO facet_value (key, value) VALUES (${key}, ${value})
      ON CONFLICT (key, value) DO NOTHING
    `);
  }
}

/** Count rows, for the assertions that care that a write did *not* happen twice. */
export async function countRows(db: Database, table: string): Promise<number> {
  const result = await db.execute<{ count: string | number }>(
    sql.raw(`SELECT count(*) AS count FROM ${table}`),
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** A tiny fetch wrapper for the assertions that are about HTTP itself, not about the SDK. */
export async function raw(
  harness: ApiHarness,
  method: string,
  path: string,
  init: { body?: unknown; token?: string | null; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Headers; body: unknown }> {
  const headers: Record<string, string> = { accept: 'application/json', ...init.headers };
  const token = init.token === undefined ? harness.token : init.token;
  if (token !== null && token !== '') headers['authorization'] = `Bearer ${token}`;
  if (init.body !== undefined) headers['content-type'] = 'application/json';

  const response = await fetch(`${harness.baseUrl}${path}`, {
    method,
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    redirect: 'manual',
  });

  const text = await response.text();
  let body: unknown = undefined;
  if (text !== '') {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status, headers: response.headers, body };
}
