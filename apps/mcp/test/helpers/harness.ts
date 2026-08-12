import { sql } from 'drizzle-orm';
import { connect, loadMigrations, type Database, type Pool } from '@lattice/db';
import {
  ensurePrincipal,
  issueToken,
  LatticeService,
  type Actor,
  type Caller,
} from '@lattice/core';
import type { IssueTokenScopeInput, Principal } from '@lattice/schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/server.js';
import { resolveCaller } from '../../src/auth.js';
import { loadConfig, type McpConfig } from '../../src/config.js';
import { testDatabaseUrl } from './config.js';

/**
 * A real MCP client talking to a real MCP server over a real transport, against a real Postgres.
 *
 * Nothing is mocked and no handler is called directly. The things this suite exists to prove —
 * that a brief arrives complete in one call, that a depth limit does not make a rollup lie, that
 * an unauthorised principal is refused — are properties of the seam between the MCP SDK,
 * `packages/core`, and the database. A fake at any of those seams would test the fake.
 *
 * `InMemoryTransport` rather than stdio: it is the same `Client`/`Server` protocol machinery,
 * the same JSON-RPC framing and the same schema validation, without a child process to reap.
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

export interface McpHarness {
  db: Database;
  pool: Pool;
  service: LatticeService;
  config: McpConfig;
  /** An agent principal, which is what an MCP server authenticates as (§8.1). */
  agent: Principal;
  /** A human, for assignment and for authorship comparisons. */
  nate: Principal;
  /** Truncate, re-seed the registry, and recreate the principals. */
  reset: () => Promise<void>;
  /**
   * A connected MCP client acting as `actor`. Closed by `close()`.
   *
   * Takes an `Actor`, so a suite can pass a bare `Principal` for the unattenuated case or a
   * `Caller` carrying a token scope. That mirrors `createMcpServer`, which is the seam a scoped
   * deployment actually goes through.
   */
  connectAs: (actor: Actor) => Promise<Client>;
  /**
   * Mint a scoped API token for `principal` and resolve it exactly as `main()` does.
   *
   * Through `resolveCaller`, never by hand-building `{ principal, scope }`: the point of a scope
   * test is that the scope survives the whole path from `api_token.scope` to `authorize`, and a
   * hand-built caller would skip the two steps most likely to drop it.
   */
  callerForScopedToken: (principal: Principal, scope: IssueTokenScopeInput) => Promise<Caller>;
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

export async function createMcpHarness(): Promise<McpHarness> {
  const connectionString = testDatabaseUrl();
  const { db, pool, close: closeDb } = connect({ connectionString });
  const seed = await loadRegistrySeed();
  const config = loadConfig({
    DATABASE_URL: connectionString,
    LATTICE_AUTH_MODE: 'dev',
    LATTICE_VERSION: 'test',
  });

  const clients: Client[] = [];

  const harness: McpHarness = {
    db,
    pool,
    service: new LatticeService({ db }),
    config,
    agent: undefined as unknown as Principal,
    nate: undefined as unknown as Principal,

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

    async connectAs(actor: Actor) {
      const { server } = createMcpServer({ db, caller: actor, config });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test-agent', version: 'test' });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      clients.push(client);
      return client;
    },

    async callerForScopedToken(principal: Principal, scope: IssueTokenScopeInput) {
      const issued = await issueToken(db, { principalId: principal.id, name: 'scoped', scope });
      return resolveCaller(db, { ...config, authMode: 'token', token: issued.token });
    },

    async close() {
      for (const client of clients) await client.close();
      await closeDb();
    },
  };

  return harness;
}

/**
 * The text of a tool result, which is where every tool in this server puts its answer.
 *
 * `callTool` is typed as a union covering the pre-`content` protocol revision, so the narrowing
 * happens here once rather than in every assertion.
 */
export function resultText(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content;
  return (content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

/** The text of a tool result, parsed as JSON. */
export function resultJson<T = Record<string, unknown>>(result: unknown): T {
  return JSON.parse(resultText(result)) as T;
}
