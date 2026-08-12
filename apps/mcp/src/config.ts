/**
 * MCP server configuration, read from the environment once at startup.
 *
 * The shape deliberately echoes `apps/server/src/config.ts`: an operator who has configured one
 * adapter should not have to learn a second vocabulary for the other. `DATABASE_URL`,
 * `LATTICE_AUTH_MODE`, and `LOG_LEVEL` mean exactly what they mean there.
 */

export type McpTransportKind = 'stdio' | 'http';

export interface McpConfig {
  databaseUrl: string;
  /**
   * `token` requires `LATTICE_MCP_TOKEN` and resolves the agent principal from it.
   *
   * `dev` resolves `LATTICE_MCP_PRINCIPAL` by handle instead, creating it if it does not exist.
   * It exists so a fresh checkout can be driven before any token has been minted, and it warns
   * on stderr every time, because an escape hatch nobody notices is a back door.
   */
  authMode: 'token' | 'dev';
  token: string | null;
  /** Handle of the agent principal `dev` mode resolves to. */
  devPrincipal: string;
  transport: McpTransportKind;
  host: string;
  port: number;
  version: string;
  /** Statement timeout for the pool. A runaway subtree query should fail, not hang a session. */
  statementTimeoutMs: number;
}

function readInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) throw new Error(`expected an integer, got '${value}'`);
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const databaseUrl = env.DATABASE_URL ?? env.TEST_DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === '') {
    throw new Error('DATABASE_URL is required');
  }

  const authMode = (env.LATTICE_AUTH_MODE ?? 'token') as McpConfig['authMode'];
  if (authMode !== 'token' && authMode !== 'dev') {
    throw new Error(`LATTICE_AUTH_MODE must be 'token' or 'dev', got '${authMode}'`);
  }
  // The same refusal `apps/server/src/config.ts` makes, for the same reason: a dev escape hatch
  // that survives into production is a back door. `LATTICE_MCP_TOKEN` is untouched — this closes
  // only the no-token path, which is the one that skips authentication entirely.
  if (authMode === 'dev' && env.NODE_ENV === 'production') {
    throw new Error(
      'LATTICE_AUTH_MODE=dev skips authentication and is refused under NODE_ENV=production. Mint a token with `pnpm --filter @lattice/server token` and set LATTICE_MCP_TOKEN.',
    );
  }

  const transport = (env.LATTICE_MCP_TRANSPORT ?? 'stdio') as McpTransportKind;
  if (transport !== 'stdio' && transport !== 'http') {
    throw new Error(`LATTICE_MCP_TRANSPORT must be 'stdio' or 'http', got '${transport}'`);
  }

  return {
    databaseUrl,
    authMode,
    token: env.LATTICE_MCP_TOKEN ?? env.LATTICE_TOKEN ?? null,
    devPrincipal: env.LATTICE_MCP_PRINCIPAL ?? 'mcp-agent',
    transport,
    host: env.HOST ?? '127.0.0.1',
    port: readInt(env.PORT, 4100),
    version: env.LATTICE_VERSION ?? '0.1.0',
    statementTimeoutMs: readInt(env.LATTICE_STATEMENT_TIMEOUT_MS, 30_000),
  };
}
