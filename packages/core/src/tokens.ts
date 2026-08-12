import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { apiToken, type Executor } from '@lattice/db';
import { getPrincipal } from './principals.js';
import type { Principal } from '@lattice/schema';

/**
 * Scoped API tokens: minting, revoking, and turning one back into a principal.
 *
 * This used to live in `apps/server/src/auth.ts`, copied verbatim into `apps/mcp/src/auth.ts`
 * with a comment asking the next person not to copy it a third time. Two adapters in one tree is
 * the trigger that comment named: the token is one credential — §8.1 is explicit that the MCP
 * server "authenticates as an agent principal using a scoped API token", the same token the HTTP
 * server takes, from the same table, issued by the same script — and two implementations of the
 * *same* credential is a security bug waiting for one of them to be improved alone.
 *
 * It lives in `packages/core` rather than a new `packages/auth` because the `api_token` table is
 * already reachable from here, `getPrincipal` is already here, and everything below is a pure
 * function of a string and an `Executor`. Nothing here is transport: a bearer header, a
 * `?token=` query parameter, and `LATTICE_MCP_TOKEN` in an environment are three adapter
 * concerns that all reduce to the same opaque string before they reach this file, and each
 * adapter keeps its own error type and its own message. §13's boundary is untouched — no
 * request object, no framework, no socket.
 *
 * What is still NOT decided here: what the principal may then do. That is `authorize()`, and it
 * is called on every service method regardless of how the principal was established. This file
 * is the door; `authorize` is the decision.
 */

const TOKEN_PREFIX = 'lat_';
const PREFIX_DISPLAY_LENGTH = 12;

/**
 * The one hash.
 *
 * Only the digest is stored (§7.5); the plaintext is returned once, at issue time, and no query
 * can recover it. Every caller must produce byte-identical output or a token minted through one
 * adapter stops working through the other — which is precisely why there is now only one of
 * these functions.
 */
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

export interface IssueTokenInput {
  principalId: string;
  name: string;
  expiresAt?: Date;
  scope?: Record<string, unknown>;
}

export async function issueToken(exec: Executor, input: IssueTokenInput): Promise<IssuedToken> {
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

/**
 * Why a token did not resolve to a usable principal.
 *
 * `unknown` covers unknown, revoked, and expired deliberately: an authentication failure that
 * distinguishes them tells an attacker which tokens once existed.
 */
export type TokenRejection = 'unknown' | 'disabled';

export type TokenVerification =
  | { ok: true; principal: Principal }
  | { ok: false; reason: 'unknown' }
  | { ok: false; reason: 'disabled'; principal: Principal };

/**
 * Constant-time comparison of a presented secret's hash against the stored one.
 *
 * The lookup is already by hash — an indexed equality on a 256-bit digest — so this adds little,
 * but "little" is not "nothing" and the cost is a memcmp.
 *
 * Exported because `session` and `invite` are the same kind of secret stored the same way, and
 * three private copies of a comparison this small are three places for one of them to drift into
 * `===` during a refactor. `hashToken` is shared for exactly the same reason.
 */
export function hashesMatch(presentedHash: string, storedHash: string): boolean {
  const a = Buffer.from(presentedHash, 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Resolve a presented token to the principal it belongs to.
 *
 * Returns a result rather than throwing, because "unauthenticated" is a transport word: the HTTP
 * adapter owes a 401 with its own envelope and the MCP adapter owes a line on stderr and a
 * non-zero exit. Both get the same facts and phrase their own refusal.
 *
 * `last_used_at` is touched at most once a minute per token, so a busy agent does not turn every
 * read into a write. Nothing depends on it being exact.
 */
export async function verifyToken(exec: Executor, token: string): Promise<TokenVerification> {
  const presentedHash = hashToken(token);
  const [row] = await exec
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

  if (!row || !hashesMatch(presentedHash, row.tokenHash)) return { ok: false, reason: 'unknown' };

  await exec
    .update(apiToken)
    .set({ lastUsedAt: sql`now()` })
    .where(
      and(
        eq(apiToken.id, row.id),
        or(isNull(apiToken.lastUsedAt), sql`${apiToken.lastUsedAt} < now() - interval '1 minute'`),
      ),
    );

  const principal = await getPrincipal(exec, row.principalId);
  // A disabled principal is refused at the door as well as by `authorize`, so a revoked
  // contractor's agent cannot even reach a handler. `authorize` is still the seam that decides.
  if (principal.disabledAt !== null) return { ok: false, reason: 'disabled', principal };
  return { ok: true, principal };
}
