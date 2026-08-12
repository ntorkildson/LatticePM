import { eq } from 'drizzle-orm';
import { principal, type Database } from '@lattice/db';
import { ensurePrincipal, verifyToken } from '@lattice/core';
import type { Principal, PrincipalKind } from '@lattice/schema';
import { UnauthenticatedError } from './errors.js';
import type { ServerConfig } from './config.js';

/**
 * Bearer tokens.
 *
 * What is left in this file is the part that is genuinely HTTP: pulling a credential out of an
 * `Authorization` header, and turning a refusal into this adapter's `UnauthenticatedError`.
 * Minting, hashing, and verifying moved to `packages/core/src/tokens.ts` when `apps/mcp` landed
 * and needed the same three things — one credential, one implementation, and no way for the two
 * adapters to disagree about which tokens are valid.
 *
 * This file still never decides what a principal may *do*. That is `authorize()` in
 * `packages/core/src/authorize.ts`, called by every service method regardless of adapter.
 */

/** `Authorization: Bearer <token>`, or `?token=` for browser WebSockets, which cannot set headers. */
export function extractBearer(authorization: string | undefined): string | null {
  if (authorization === undefined) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match?.[1]?.trim() ?? null;
}

export interface Authenticator {
  /** Resolve a principal from a credential, or throw `UnauthenticatedError`. */
  authenticate(credential: string | null): Promise<Principal>;
}

export function createAuthenticator(db: Database, config: ServerConfig): Authenticator {
  return {
    async authenticate(credential: string | null): Promise<Principal> {
      if (credential === null || credential === '') {
        if (config.authMode === 'dev') {
          return devPrincipal(db, config.devPrincipal);
        }
        throw new UnauthenticatedError(
          'missing bearer token: send `Authorization: Bearer <token>`',
        );
      }

      const verified = await verifyToken(db, credential);
      if (!verified.ok) {
        if (verified.reason === 'disabled') {
          throw new UnauthenticatedError(`principal '${verified.principal.handle}' is disabled`, {
            principalId: verified.principal.id,
          });
        }
        throw new UnauthenticatedError('token is unknown, revoked, or expired');
      }
      return verified.principal;
    },
  };
}

/**
 * The dev-mode principal, created on demand.
 *
 * Only reachable when `LATTICE_AUTH_MODE=dev`. It is an ordinary principal with an ordinary
 * handle, so anything it writes is attributed to it and is visible as such in the event log —
 * a dev-mode write is not anonymous.
 */
async function devPrincipal(db: Database, handle: string): Promise<Principal> {
  const [existing] = await db.select().from(principal).where(eq(principal.handle, handle)).limit(1);
  if (existing) {
    return {
      id: existing.id,
      kind: existing.kind,
      handle: existing.handle,
      displayName: existing.displayName,
      role: existing.role,
      createdAt: existing.createdAt,
      disabledAt: existing.disabledAt,
    };
  }
  return ensurePrincipal(db, {
    kind: 'human' satisfies PrincipalKind,
    handle,
    displayName: `${handle} (dev mode)`,
  });
}
