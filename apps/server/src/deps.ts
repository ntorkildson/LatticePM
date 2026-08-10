import type { Database } from '@lattice/db';
import type { LatticeService } from '@lattice/core';
import type { Authenticator } from './auth.js';
import type { ServerConfig } from './config.js';
import type { QueryParser, SearchProvider } from './search-seam.js';
import type { EventBus } from './realtime/bus.js';

/**
 * Everything a handler is allowed to reach.
 *
 * Handlers receive this rather than importing a module-level singleton, which is what makes a
 * test able to build a server against a scratch database, an alternative authorizer, and a real
 * search provider without touching a global.
 */
export interface AppDeps {
  config: ServerConfig;
  db: Database;
  service: LatticeService;
  authenticator: Authenticator;
  /** Null until `@lattice/search` is mounted. `/search` reports `unavailable` while it is. */
  search: SearchProvider | null;
  /** Null for the same reason: the §6.4 parser ships with the search package. */
  parseQuery: QueryParser | null;
  /** Realtime fanout. Null when the server is built without a listener (some tests). */
  bus: EventBus | null;
}
