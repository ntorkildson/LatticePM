import type { Database } from '@lattice/db';
import type { Caller, LatticeService } from '@lattice/core';
import type { Principal } from '@lattice/schema';
import type { McpConfig } from './config.js';
import type { QueryParser, SearchEngine } from './search/seam.js';

/**
 * Everything a tool handler is allowed to reach.
 *
 * Handlers receive this rather than importing a module-level singleton, which is what lets a test
 * build a server against a scratch database, a disabled principal, or a different search provider
 * without touching a global — and what makes "the caller is known at every call site" a
 * type-level fact rather than a convention.
 *
 * There is no `db` escape hatch for reads that belong in `packages/core`. It is here because
 * resource handlers need principal lookup for display names, and because the transport owns the
 * pool's lifecycle. A tool that reaches for `db` to compute something is a tool whose computation
 * is in the wrong package (§7.1).
 *
 * WHY THIS CARRIES A `Caller` AND NOT A `Principal` (M3 ask #1). `verifyToken` now returns the
 * presented token's path SCOPE alongside its principal, and `packages/core` reads that scope only
 * when it is handed a `Caller`: a bare `Principal` passed to a service method means, explicitly
 * and by design, "no attenuation" (`packages/core/src/context.ts`). This server authenticates
 * ONCE at startup, so a server that kept holding the bare principal would leave every path-scoped
 * agent token silently unrestricted over MCP — which is precisely the deployment scoped tokens
 * exist for. The scope is therefore carried here, and `caller` is what every service call takes.
 *
 * `principal` is deliberately NOT a `Principal`. The narrowing is load-bearing rather than
 * decorative: `Actor = Principal | Caller`, so a full `Principal` on this object would be
 * assignable to every service method and the attenuation could be dropped by autocomplete.
 * `PrincipalIdentity` omits fields `Principal` requires, so `service.getNode(deps.principal, …)`
 * does not compile. Use it to render a handle; use `caller` to make a call.
 */
export interface McpDeps {
  config: McpConfig;
  db: Database;
  service: LatticeService;
  /** The principal this server acts as, plus the scope of the token it presented. */
  caller: Caller;
  /** Identity for display and comparison only. Not an `Actor`; it will not typecheck as one. */
  principal: PrincipalIdentity;
  /** Null when no engine is mounted; `search` then reports that rather than returning nothing. */
  search: SearchEngine | null;
  /** Null for the same reason. Both come from `@lattice/search`, and move in lockstep. */
  parseQuery: QueryParser | null;
}

/**
 * Who this server is, for rendering.
 *
 * Everything a tool needs to say "I am `inv-pm`", or to compare a message's author id against
 * itself, and nothing a service method would accept. See the note above.
 */
export type PrincipalIdentity = Pick<
  Principal,
  'id' | 'kind' | 'handle' | 'displayName' | 'role' | 'disabledAt'
>;
