import { buildServer } from './app.js';

export { buildServer, type BuildServerOptions, type LatticeServer } from './app.js';
export { loadConfig, type ServerConfig } from './config.js';
export { createAuthenticator, extractBearer } from './auth.js';
/** Re-exported for convenience; the implementation lives in `packages/core/src/tokens.ts`. */
export { hashToken, issueToken, revokeToken, verifyToken } from '@lattice/core';
export { EventBus, type EventEnvelope } from './realtime/bus.js';
export { WebSocketHub } from './realtime/ws.js';
export {
  encodeSearchResult,
  type SearchEngine,
  type SearchProvider,
  type QueryParser,
  type ResultBatch,
  type SearchDoc,
} from './search-seam.js';
export { createSearchEngine } from './search/engine.js';
export {
  buildNodeSnapshot,
  buildNodeDeltaPage,
  buildDeltaEntriesForSeqs,
  chainDeltas,
  type DeltaEntry,
} from './search/corpus.js';
export { buildOpenApiDocument } from './http/openapi.js';
export type { AppDeps } from './deps.js';

/** `node --run start`. Kept at the bottom so importing this module never starts a listener. */
async function main(): Promise<void> {
  const server = await buildServer();
  const shutdown = async (signal: string): Promise<void> => {
    server.app.log.info(`${signal} received, shutting down`);
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await server.app.listen({ host: server.config.host, port: server.config.port });
}

if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
