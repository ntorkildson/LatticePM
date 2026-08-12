import type { Database } from '@lattice/db';
import { ensurePrincipal, verifyToken, type Caller } from '@lattice/core';
import type { McpConfig } from './config.js';

/**
 * Turning a scoped API token into an agent principal AND the reach of its credential.
 *
 * §8.1: "The MCP server ... authenticates as an agent principal using a scoped API token." It is
 * the same credential the HTTP server takes, issued by the same script, stored in the same
 * `api_token` table, hashed the same way — an operator mints one token type, and revoking it
 * closes both doors at once.
 *
 * That claim used to rest on a copy of `hashToken` in this file, with a comment asking the next
 * person to extract it if a third adapter appeared. It did not wait for a third: two adapters in
 * one tree, both authenticating the same token, is already one implementation too many. Hashing,
 * minting, and verification now live in `packages/core/src/tokens.ts`; what stays here is this
 * adapter's own refusal — a line on stderr and a non-zero exit, rather than a 401.
 *
 * WHAT M3 CHANGED, AND WHY THIS RETURNS A `Caller`. The word "scoped" in §8.1 was decorative
 * until M3: `api_token.scope` existed and nothing read it. It is real now, and
 * `verifyToken` returns the resolved scope beside the principal. `packages/core` only applies
 * that scope when it is handed a `Caller` — a bare `Principal` means "no attenuation", explicitly
 * (`packages/core/src/context.ts`). So this function returns the pair, and `McpDeps` carries the
 * pair, because an MCP server that dropped the scope here would leave every path-scoped agent
 * token unrestricted for the whole session, which is the one failure this feature exists to
 * prevent. Dev mode has no credential and therefore no scope: `null`, meaning the principal's own
 * authority and nothing narrower.
 *
 * Authentication happens ONCE, at startup, not per tool call. An MCP session is a process the
 * studio started with a credential in its environment, which is a different shape from an HTTP
 * request that carries one; there is no second identity to discover mid-session. What *is*
 * per-call is authorisation: every tool passes this caller to a service method, and every service
 * method calls `authorize()` — through an authorizer this scope has already narrowed — before it
 * touches a row (`packages/core/src/authorize.ts`). That is the only place a permission decision
 * is made, here as everywhere else.
 */

export { hashToken } from '@lattice/core';

export class UnauthenticatedError extends Error {
  readonly details: Record<string, unknown>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'UnauthenticatedError';
    this.details = details;
  }
}

/** Resolve the principal this server acts as and its credential's scope, or refuse to start. */
export async function resolveCaller(db: Database, config: McpConfig): Promise<Caller> {
  if (config.token === null || config.token === '') {
    if (config.authMode === 'dev') {
      process.stderr.write(
        `[lattice-mcp] LATTICE_AUTH_MODE=dev: acting as '${config.devPrincipal}' with no token. ` +
          `Every write is attributed to that principal in the event log.\n`,
      );
      const principal = await ensurePrincipal(db, {
        kind: 'agent',
        handle: config.devPrincipal,
        displayName: `${config.devPrincipal} (dev mode)`,
      });
      return { principal, scope: null };
    }
    throw new UnauthenticatedError(
      'LATTICE_MCP_TOKEN is required. Mint one with `pnpm --filter @lattice/server token`, ' +
        'or set LATTICE_AUTH_MODE=dev for a local scratch principal.',
    );
  }

  const verified = await verifyToken(db, config.token);
  if (!verified.ok) {
    // Refused at the door as well as in `authorize`, so a revoked contractor's agent cannot even
    // reach a tool handler. `authorize` is still the seam that decides; this is the door.
    if (verified.reason === 'disabled') {
      throw new UnauthenticatedError(`principal '${verified.principal.handle}' is disabled`, {
        principalId: verified.principal.id,
      });
    }
    throw new UnauthenticatedError('token is unknown, revoked, or expired');
  }
  return { principal: verified.principal, scope: verified.scope };
}
