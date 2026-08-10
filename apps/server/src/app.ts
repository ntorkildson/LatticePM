import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { connect, type Database, type Pool } from '@lattice/db';
import { LatticeService, type Authorizer } from '@lattice/core';
import { parseQuery } from '@lattice/search';
import { createAuthenticator } from './auth.js';
import { loadConfig, type ServerConfig } from './config.js';
import type { AppDeps } from './deps.js';
import { toHttpError } from './errors.js';
import { buildOpenApiDocument } from './http/openapi.js';
import { Router, type RegisteredRoute } from './http/route.js';
import { EventBus } from './realtime/bus.js';
import { registerWebSocket, type WebSocketHub } from './realtime/ws.js';
import { registerEdgeRoutes } from './routes/edges.js';
import { registerEventRoutes } from './routes/events.js';
import { registerNodeRoutes } from './routes/nodes.js';
import { registerPrincipalRoutes } from './routes/principals.js';
import { registerSearchRoutes } from './routes/search.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerWorkflowRoutes } from './routes/workflows.js';
import { renderDocsPage } from './docs.js';
import { createSearchEngine } from './search/engine.js';
import type { QueryParser, SearchEngine } from './search-seam.js';

/**
 * Assemble the server.
 *
 * Everything is an argument. A test builds one of these against a scratch database with the
 * realtime listener on and search off; production builds one from the environment. There is no
 * module-level connection, no singleton service, and nothing that reads `process.env` below this
 * function — which is what makes running two servers in one process (as the WebSocket tests do)
 * a normal thing rather than a trick.
 */

export interface BuildServerOptions {
  config?: Partial<ServerConfig>;
  /** Bring your own database handle; otherwise one is opened from `config.databaseUrl`. */
  db?: Database;
  /**
   * The search engine.
   *
   * Omitted, one is built over this server's connection pool — `SearchService` across
   * `PgMessageProvider`, from `@lattice/search`. Pass your own to compose it differently; pass
   * `null` to run without search, which makes `/search` answer `unavailable: true` instead of
   * quietly returning nothing. `/search/snapshot` and `/search/deltas` are unaffected either
   * way: the node corpus is read from the database, not from a provider.
   */
  search?: SearchEngine | null;
  /** Defaults to `parseQuery` from `@lattice/search`, in lockstep with `search`. */
  parseQuery?: QueryParser | null;
  /** Start the `LISTEN/NOTIFY` bus. On by default; off makes `/ws` replay-only. */
  realtime?: boolean;
  /** Swap the permission policy. The seam lives in `packages/core`; this only injects it. */
  authorizer?: Authorizer;
}

export interface LatticeServer {
  app: FastifyInstance;
  deps: AppDeps;
  hub: WebSocketHub;
  routes: readonly RegisteredRoute[];
  config: ServerConfig;
  openApiDocument: () => Record<string, unknown>;
  close: () => Promise<void>;
}

export async function buildServer(options: BuildServerOptions = {}): Promise<LatticeServer> {
  const config: ServerConfig = { ...loadConfig(), ...options.config };

  let ownedPool: Pool | null = null;
  let db: Database;
  if (options.db === undefined) {
    const opened = connect({
      connectionString: config.databaseUrl,
      statementTimeoutMs: config.statementTimeoutMs,
    });
    ownedPool = opened.pool;
    db = opened.db;
  } else {
    db = options.db;
  }

  /**
   * The driver pool behind `db`, whoever opened it.
   *
   * `PgMessageProvider` takes a plain `{ query(text, params) }` rather than a Drizzle handle —
   * that is how `@lattice/search` stays free of a driver dependency — so the pool has to be
   * reachable even when the caller supplied only a `Database`. Drizzle exposes it as `$client`,
   * and closing it stays the responsibility of whoever opened it.
   */
  const pool: Pool = ownedPool ?? db.$client;

  const app = Fastify({
    logger: { level: config.logLevel },
    // A move of a large subtree and a template application are both legitimately big bodies.
    bodyLimit: 4 * 1024 * 1024,
  });

  /**
   * CORS.
   *
   * The web client is a separate origin — a static bundle on one host talking to this API on
   * another — so without this nothing in a browser can reach a single endpoint. The default is
   * every origin, and that is a considered choice rather than a shrug: authentication here is a
   * bearer token the client holds deliberately, there are no cookies and no ambient credentials,
   * so a permissive CORS policy grants a hostile page exactly what it already had, which is the
   * ability to make an unauthenticated request and be refused.
   *
   * Set `LATTICE_CORS_ORIGINS` to a comma-separated allowlist to narrow it. If this API ever
   * grows cookie or session auth, that default has to flip, because then the browser *would* be
   * attaching credentials the user did not choose to send.
   */
  await app.register(cors, {
    origin: config.corsOrigins === null ? true : config.corsOrigins,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['authorization', 'content-type', 'idempotency-key', 'accept'],
    exposedHeaders: ['location', 'lattice-node-id', 'idempotency-replay'],
    maxAge: 600,
  });

  await app.register(websocket);

  const service = new LatticeService({
    db,
    ...(options.authorizer === undefined ? {} : { authorizer: options.authorizer }),
  });

  const bus =
    options.realtime === false
      ? null
      : new EventBus({
          connectionString: config.databaseUrl,
          onError: (error) => app.log.error({ err: error }, 'event bus error'),
        });

  const deps: AppDeps = {
    config,
    db,
    service,
    authenticator: createAuthenticator(db, config),
    search: options.search === undefined ? createSearchEngine(pool) : options.search,
    parseQuery: options.parseQuery === undefined ? parseQuery : options.parseQuery,
    bus,
  };

  if (config.authMode === 'dev') {
    app.log.warn(
      `LATTICE_AUTH_MODE=dev: unauthenticated requests run as '${config.devPrincipal}'. Never do this outside development.`,
    );
  }

  const router = new Router(app, deps);
  registerSystemRoutes(router);
  registerNodeRoutes(router);
  registerPrincipalRoutes(router);
  registerWorkflowRoutes(router);
  registerEdgeRoutes(router);
  registerEventRoutes(router);
  registerSearchRoutes(router);

  const openApiDocument = (): Record<string, unknown> =>
    buildOpenApiDocument(router.routes, { version: config.version });

  // The spec and the docs page are not registered through the Router: one returns a document
  // that describes the routes (and so cannot be one of them without describing itself), and the
  // other returns HTML, which the JSON response validation would reject.
  app.get('/openapi.json', async (_request, reply) => {
    await reply.header('content-type', 'application/json; charset=utf-8').send(openApiDocument());
  });

  app.get('/docs', async (_request, reply) => {
    await reply
      .header('content-type', 'text/html; charset=utf-8')
      .send(renderDocsPage(openApiDocument()));
  });

  const hub = registerWebSocket(app, deps);

  app.setNotFoundHandler(async (request, reply) => {
    await reply.status(404).send({
      error: {
        code: 'not_found',
        message: `no route for ${request.method} ${request.url}`,
        details: { method: request.method, url: request.url },
      },
    });
  });

  app.setErrorHandler(async (error, request, reply) => {
    const mapped = toHttpError(error);
    if (mapped.status >= 500) request.log.error({ err: error }, 'unhandled error');
    await reply.status(mapped.status).send(mapped.body);
  });

  if (bus !== null) await bus.start();

  return {
    app,
    deps,
    hub,
    routes: router.routes,
    config,
    openApiDocument,
    close: async () => {
      hub.close();
      if (bus !== null) await bus.stop();
      await app.close();
      if (ownedPool !== null) await ownedPool.end();
    },
  };
}
