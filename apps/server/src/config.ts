/**
 * Server configuration, read from the environment once at startup.
 *
 * Everything here has a default that is safe in development and wrong in production, and the
 * ones that are dangerous say so out loud when they are used. There is no config file: a
 * twelve-factor process with five settings does not need one.
 */
export interface ServerConfig {
  databaseUrl: string;
  host: string;
  port: number;
  /**
   * `token` requires a credential on every request — a bearer `api_token` or a session cookie.
   *
   * `dev` is the escape hatch: an unauthenticated request is treated as `devPrincipal`, which
   * under the M2 role policy is created as an ADMIN so the local loop can apply templates and
   * edit the registry. It logs a warning on every startup, and `loadConfig` REFUSES TO START in
   * this mode when `NODE_ENV=production` — an escape hatch nobody notices is a back door, and one
   * that can be enabled in production by a stray environment variable is a back door with a
   * doorbell.
   */
  authMode: 'token' | 'dev';
  /** Handle of the principal `dev` mode resolves to. Created on boot if it does not exist. */
  devPrincipal: string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  version: string;
  /** Statement timeout for the request pool. A runaway subtree query should fail, not hang. */
  statementTimeoutMs: number;
  /**
   * Browser origins allowed to call this API, or `null` for all of them.
   *
   * `null` is the default and is safe *because this API has no ambient credentials*: the token is
   * one a client deliberately attaches, there are no cookies, so a permissive policy gives a
   * hostile page nothing it did not already have. Narrow it with a comma-separated
   * `LATTICE_CORS_ORIGINS`, and flip the default the day session cookies appear.
   */
  corsOrigins: string[] | null;
}

function readInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) throw new Error(`expected an integer, got '${value}'`);
  return parsed;
}

function readList(value: string | undefined): string[] | null {
  if (value === undefined || value.trim() === '') return null;
  const entries = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  return entries.length === 0 ? null : entries;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const databaseUrl = env.DATABASE_URL ?? env.TEST_DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === '') {
    throw new Error('DATABASE_URL is required');
  }

  const authMode = (env.LATTICE_AUTH_MODE ?? 'token') as ServerConfig['authMode'];
  if (authMode !== 'token' && authMode !== 'dev') {
    throw new Error(`LATTICE_AUTH_MODE must be 'token' or 'dev', got '${authMode}'`);
  }
  // Loud, at startup, and fatal. A server that ran anyway with a warning in a log nobody reads is
  // how an escape hatch reaches production, and this one grants an admin principal to anybody who
  // can reach the port.
  if (authMode === 'dev' && env.NODE_ENV === 'production') {
    throw new Error(
      'LATTICE_AUTH_MODE=dev grants an admin principal to every unauthenticated request and is refused under NODE_ENV=production. Unset it, and sign in: the first POST /auth/register on an unclaimed instance creates an admin without an invite.',
    );
  }

  return {
    databaseUrl,
    host: env.HOST ?? '127.0.0.1',
    port: readInt(env.PORT, 4000),
    authMode,
    devPrincipal: env.LATTICE_DEV_PRINCIPAL ?? 'dev',
    logLevel: (env.LOG_LEVEL ?? 'info') as ServerConfig['logLevel'],
    version: env.LATTICE_VERSION ?? '0.1.0',
    statementTimeoutMs: readInt(env.LATTICE_STATEMENT_TIMEOUT_MS, 30_000),
    corsOrigins: readList(env.LATTICE_CORS_ORIGINS),
  };
}
