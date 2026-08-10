import type { Database } from '@lattice/db';
import type { LatticeService } from '@lattice/core';
import type { Principal } from '@lattice/schema';
import type { McpConfig } from './config.js';
import type { QueryParser, SearchProvider } from './search/seam.js';

/**
 * Everything a tool handler is allowed to reach.
 *
 * Handlers receive this rather than importing a module-level singleton, which is what lets a test
 * build a server against a scratch database, a disabled principal, or a different search provider
 * without touching a global — and what makes "the principal is known at every call site" a
 * type-level fact rather than a convention.
 *
 * There is no `db` escape hatch for reads that belong in `packages/core`. It is here because
 * resource handlers need principal lookup for display names, and because the transport owns the
 * pool's lifecycle. A tool that reaches for `db` to compute something is a tool whose computation
 * is in the wrong package (§7.1).
 */
export interface McpDeps {
  config: McpConfig;
  db: Database;
  service: LatticeService;
  /** The agent principal this server acts as. Passed to every service call. */
  principal: Principal;
  /** Null when no provider is mounted; `search` then reports that rather than returning nothing. */
  search: SearchProvider | null;
  /** Null for the same reason: the §6.4 parser ships with `@lattice/search`. */
  parseQuery: QueryParser | null;
}
