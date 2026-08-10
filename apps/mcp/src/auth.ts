import { createHash, timingSafeEqual } from 'node:crypto';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { apiToken, type Database } from '@lattice/db';
import { ensurePrincipal, getPrincipal } from '@lattice/core';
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
 * Authentication happens ONCE, at startup, not per tool call. An MCP session is a process the
 * studio started with a credential in its environment, which is a different shape from an HTTP
 * request that carries one; there is no second identity to discover mid-session. What *is*
 * per-call is authorisation: every tool passes this principal to a service method, and every
 * service method calls `authorize()` before it touches a row (`packages/core/src/authorize.ts`).
 * That is the only place a permission decision is made, here as everywhere else.
 *
 * NOTE FOR THE NEXT PERSON: `hashToken` must stay byte-compatible with
 * `apps/server/src/auth.ts`. It is duplicated rather than imported because an MCP adapter that
 * depends on the HTTP adapter is exactly the loop §7.1 forbids. If a third adapter needs it —
 * the CLI is the obvious candidate — extract it into a `packages/auth` instead of copying it
 * again.
 */

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export class UnauthenticatedError extends Error {
  readonly details: Record<string, unknown>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'UnauthenticatedError';
    this.details = details;
  }
}

function hashesMatch(presentedHash: string, storedHash: string): boolean {
  const a = Buffer.from(presentedHash, 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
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

  const presentedHash = hashToken(config.token);
  const [row] = await db
    .select({ id: apiToken.id, principalId: apiToken.principalId, tokenHash: apiToken.tokenHash })
    .from(apiToken)
    .where(
      and(
        eq(apiToken.tokenHash, presentedHash),
        isNull(apiToken.revokedAt),
        or(isNull(apiToken.expiresAt), gt(apiToken.expiresAt, sql`now()`)),
      ),
    )
    .limit(1);

  if (!row || !hashesMatch(presentedHash, row.tokenHash)) {
    throw new UnauthenticatedError('token is unknown, revoked, or expired');
  }

  await db
    .update(apiToken)
    .set({ lastUsedAt: sql`now()` })
    .where(eq(apiToken.id, row.id));

  const principal = await getPrincipal(db, row.principalId);
  // Refused here as well as in `authorize`, so a revoked contractor's agent cannot even reach a
  // tool handler. `authorize` is still the seam that decides; this is the door.
  if (principal.disabledAt !== null) {
    throw new UnauthenticatedError(`principal '${principal.handle}' is disabled`, {
      principalId: principal.id,
    });
  }
  return principal;
}
