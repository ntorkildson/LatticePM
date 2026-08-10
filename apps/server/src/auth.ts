import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, isNull, or, sql, gt } from 'drizzle-orm';
import { apiToken, principal, type Database, type Executor } from '@lattice/db';
import { ensurePrincipal, getPrincipal } from '@lattice/core';
import type { Principal, PrincipalKind } from '@lattice/schema';
import { UnauthenticatedError } from './errors.js';
import type { ServerConfig } from './config.js';

/**
 * Bearer tokens.
 *
 * This is an adapter concern and it lives here rather than in `packages/core` on purpose: a
 * bearer token is an HTTP credential, and core takes a `Principal`. What core owns is what a
 * principal is *allowed* to do — `authorize()` in `packages/core/src/authorize.ts` — and this
 * file never makes that decision. Its whole job is to turn a header into a principal, or to
 * refuse.
 *
 * Only the hash is stored (§7.5). The plaintext is returned once, at issue time, and there is no
 * endpoint that can read it back.
 */

const TOKEN_PREFIX = 'lat_';
const PREFIX_DISPLAY_LENGTH = 12;

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export interface IssuedToken {
  /** Shown once. Nothing can recover it afterwards. */
  token: string;
  id: string;
  principalId: string;
  prefix: string;
}

export async function issueToken(
  exec: Executor,
  input: { principalId: string; name: string; expiresAt?: Date; scope?: Record<string, unknown> },
): Promise<IssuedToken> {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const [row] = await exec
    .insert(apiToken)
    .values({
      principalId: input.principalId,
      name: input.name,
      tokenHash: hashToken(token),
      prefix: token.slice(0, PREFIX_DISPLAY_LENGTH),
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    })
    .returning({ id: apiToken.id, prefix: apiToken.prefix });
  if (!row) throw new Error('api token insert returned no row');

  return { token, id: row.id, principalId: input.principalId, prefix: row.prefix };
}

export async function revokeToken(exec: Executor, id: string): Promise<boolean> {
  const revoked = await exec
    .update(apiToken)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(apiToken.id, id), isNull(apiToken.revokedAt)))
    .returning({ id: apiToken.id });
  return revoked.length > 0;
}

/** `Authorization: Bearer <token>`, or `?token=` for browser WebSockets, which cannot set headers. */
export function extractBearer(authorization: string | undefined): string | null {
  if (authorization === undefined) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match?.[1]?.trim() ?? null;
}

/**
 * Constant-time comparison of the presented token against the stored hash.
 *
 * The lookup is already by hash — an indexed equality on a 256-bit digest — so this adds little,
 * but "little" is not "nothing" and the cost is a memcmp.
 */
function hashesMatch(presentedHash: string, storedHash: string): boolean {
  const a = Buffer.from(presentedHash, 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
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

      const presentedHash = hashToken(credential);
      const [row] = await db
        .select({
          id: apiToken.id,
          principalId: apiToken.principalId,
          tokenHash: apiToken.tokenHash,
        })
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

      // Cheap enough to do inline, rate-limited so a busy agent does not turn every read into a
      // write. Nothing depends on this being exact.
      await db
        .update(apiToken)
        .set({ lastUsedAt: sql`now()` })
        .where(
          and(
            eq(apiToken.id, row.id),
            or(
              isNull(apiToken.lastUsedAt),
              sql`${apiToken.lastUsedAt} < now() - interval '1 minute'`,
            ),
          ),
        );

      const resolved = await getPrincipal(db, row.principalId);
      // A disabled principal is refused here as well as in `authorize`, so a revoked contractor
      // cannot even reach a handler. `authorize` is still the seam that decides; this is the
      // door.
      if (resolved.disabledAt !== null) {
        throw new UnauthenticatedError(`principal '${resolved.handle}' is disabled`, {
          principalId: resolved.id,
        });
      }
      return resolved;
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
