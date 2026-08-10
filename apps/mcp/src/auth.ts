import type { Database } from '@lattice/db';
import { ensurePrincipal, verifyToken } from '@lattice/core';
import type { Principal } from '@lattice/schema';
import type { McpConfig } from './config.js';

/**
 * Turning a scoped API token into an agent principal.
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
 * Authentication happens ONCE, at startup, not per tool call. An MCP session is a process the
 * studio started with a credential in its environment, which is a different shape from an HTTP
 * request that carries one; there is no second identity to discover mid-session. What *is*
 * per-call is authorisation: every tool passes this principal to a service method, and every
 * service method calls `authorize()` before it touches a row (`packages/core/src/authorize.ts`).
 * That is the only place a permission decision is made, here as everywhere else.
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

/** Resolve the principal this server acts as, or refuse to start. */
export async function resolvePrincipal(db: Database, config: McpConfig): Promise<Principal> {
  if (config.token === null || config.token === '') {
    if (config.authMode === 'dev') {
      process.stderr.write(
        `[lattice-mcp] LATTICE_AUTH_MODE=dev: acting as '${config.devPrincipal}' with no token. ` +
          `Every write is attributed to that principal in the event log.\n`,
      );
      return ensurePrincipal(db, {
        kind: 'agent',
        handle: config.devPrincipal,
        displayName: `${config.devPrincipal} (dev mode)`,
      });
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
  return verified.principal;
}
