import type { Database } from '@lattice/db';
import type { LatticeService } from '@lattice/core';
import type { Authenticator } from './auth.js';
import type { ServerConfig } from './config.js';
import type { QueryParser, SearchEngine } from './search-seam.js';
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
  /**
   * The search module, or null for a server built without one.
   *
   * Null is a real configuration, not a leftover: the WebSocket suites build servers with
   * `search: null` because they have no use for it, and `/search` answers `unavailable: true`
   * rather than pretending to have found nothing.
   */
  search: SearchEngine | null;
  /** Null in lockstep with `search`: the §6.4 parser ships with the search package. */
  parseQuery: QueryParser | null;
  /** Realtime fanout. Null when the server is built without a listener (some tests). */
  bus: EventBus | null;
}
