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
   * `token` requires a bearer token on every request.
   *
   * `dev` is the escape hatch: unauthenticated requests are treated as `devPrincipal`, so a
   * developer can curl the API and a fresh checkout can be driven before any token exists. It
   * logs a warning on every startup because an escape hatch nobody notices is a back door.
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
