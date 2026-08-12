import { Client } from 'pg';
import { connect, migrate, resetSchema } from '@lattice/db';
import { buildServer } from '@lattice/server/app';

/**
 * The API the end-to-end suite runs against.
 *
 * A real Fastify server on a real port over a real Postgres, because the four things this suite
 * exists to prove are all properties of the seams: that a create writes a channel row, that a
 * rename rewrites descendant paths and leaves the old one resolving, that the client index
 * answers a regex without a round trip, and that a change made through the API reaches an open
 * browser over the socket. Every one of those would pass against a mock and mean nothing.
 *
 * Reset and migration happen here rather than in a Playwright `globalSetup` so the ordering is
 * not a question: Playwright waits for the port, and the port does not open until the schema is
 * ready.
 *
 * Its own database, `lattice_web_e2e`. Three suites already share this Postgres and a shared
 * database name turns truncation into a race.
 */

const DEFAULT_URL = 'postgres://postgres:postgres@127.0.0.1:5432/lattice_web_e2e';

async function ensureDatabase(url: string): Promise<void> {
  const parsed = new URL(url);
  const database = parsed.pathname.replace(/^\//, '');
  const admin = new Client({ connectionString: new URL('/postgres', parsed).toString() });
  await admin.connect();
  try {
    const existing = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
    if (existing.rowCount === 0) {
      await admin.query(`CREATE DATABASE ${JSON.stringify(database).replace(/"/g, '"')}`);
    }
  } finally {
    await admin.end();
  }
}

const url = process.env.WEB_E2E_DATABASE_URL ?? DEFAULT_URL;
// `loadConfig` reads the environment; setting it here keeps this script the only place the
// end-to-end database name is written down.
process.env.DATABASE_URL = url;
await ensureDatabase(url);

const { db, pool } = connect({ connectionString: url });
await resetSchema(pool);
await migrate(pool);

const port = Number(process.env.WEB_E2E_API_PORT ?? 4010);
const appOrigin = `http://127.0.0.1:${Number(process.env.WEB_E2E_APP_PORT ?? 4173)}`;

const server = await buildServer({
  db,
  config: {
    databaseUrl: url,
    host: '127.0.0.1',
    port,
    // `token`, not `dev`. Until M2 this suite ran with authentication off, because the browser
    // had no way to hold a credential before somebody typed one. It does now: the fixtures
    // register the first account and sign in through the real form, so every spec here drives
    // the same door a person does and the dev hatch is not part of the tested surface.
    authMode: 'token',
    devPrincipal: 'e2e',
    // Required, and it is the thing that silently breaks the session cookie without it. The app
    // is served from another PORT, which makes it another ORIGIN, and `Access-Control-Allow-
    // Credentials` is only sent for an explicit allowlist — see `apps/server/src/app.ts`.
    corsOrigins: [appOrigin],
    logLevel: 'warn',
  },
});

await server.app.listen({ host: '127.0.0.1', port });
console.log(`e2e api listening on http://127.0.0.1:${port}`);

const shutdown = async (): Promise<void> => {
  await server.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
