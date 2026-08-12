import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { apiToken, node as nodeTable, type Executor } from '@lattice/db';
import { getPrincipal } from './principals.js';
import { resolveNodeRef } from './nodes.js';
import { ValidationError } from './errors.js';
import { issueTokenScopeInputSchema, parseTokenScope } from '@lattice/schema';
import type { IssueTokenScopeInput, Principal, TokenScope } from '@lattice/schema';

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
  /** The resolved scope, or null for an unscoped token. No secret; safe to display and store. */
  scope: TokenScope | null;
}

export interface IssueTokenInput {
  principalId: string;
  name: string;
  expiresAt?: Date;
  /**
   * Narrow this credential to a set of subtrees, and optionally to a set of verbs.
   *
   * Subtrees are named by `NodeRef` and are resolved to `(nodeId, path)` pairs here, so a path
   * that names no node is a `ValidationError` at mint time rather than a scope entry that
   * silently matches nothing. Omit for an unscoped token, which is what every token minted
   * before M3 is.
   */
  scope?: IssueTokenScopeInput;
}

/**
 * Resolve a requested scope into the stored form.
 *
 * NOTHING HERE CHECKS THE ISSUER'S OWN AUTHORITY, and that is correct rather than an oversight.
 * A scope only ever attenuates (see `tokenScopeSchema`), so minting a token scoped to a subtree
 * the issuer cannot write to produces a *less* capable credential, not a more capable one: its
 * holder still has to pass their own principal's policy for every action. There is therefore
 * nothing to escalate by scoping widely, and refusing it would mean an admin could not pre-scope
 * a token for a subtree somebody else owns — a real thing to want, with no security content.
 *
 * What IS enforced: every named subtree has to exist. A scope pointing at nothing would be a
 * token that can do nothing, which is a revoked token spelled as a live one.
 */
export async function resolveTokenScope(
  exec: Executor,
  input: IssueTokenScopeInput,
): Promise<TokenScope> {
  const parsed = issueTokenScopeInputSchema.parse(input);
  const paths: TokenScope['paths'] = [];
  const seen = new Set<string>();

  for (const ref of parsed.paths) {
    const target = (await resolveNodeRef(exec, ref)).node;
    if (seen.has(target.id)) continue;
    seen.add(target.id);
    paths.push({ nodeId: target.id, path: target.path });
  }

  if (paths.length === 0) {
    throw new ValidationError('a token scope must name at least one subtree', { scope: parsed });
  }

  return parsed.actions === undefined ? { paths } : { paths, actions: parsed.actions };
}

export async function issueToken(exec: Executor, input: IssueTokenInput): Promise<IssuedToken> {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const scope = input.scope === undefined ? undefined : await resolveTokenScope(exec, input.scope);
  const [row] = await exec
    .insert(apiToken)
    .values({
      principalId: input.principalId,
      name: input.name,
      tokenHash: hashToken(token),
      prefix: token.slice(0, PREFIX_DISPLAY_LENGTH),
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
      ...(scope === undefined ? {} : { scope }),
    })
    .returning({ id: apiToken.id, prefix: apiToken.prefix });
  if (!row) throw new Error('api token insert returned no row');

  return {
    token,
    id: row.id,
    principalId: input.principalId,
    prefix: row.prefix,
    scope: scope ?? null,
  };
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
  /**
   * `scope` is the token's attenuation, already resolved against the tree as it is right now, and
   * `null` when the token is unscoped. A transport turns this into a `Caller`:
   *
   *     const caller: Caller = { principal: result.principal, scope: result.scope };
   *
   * and passes that where it used to pass the principal. Passing the bare principal still works
   * and still means "no attenuation" — which is exactly what it would be dropping, so a transport
   * that authenticates with tokens must pass the `Caller`.
   */
  | { ok: true; principal: Principal; scope: TokenScope | null }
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
    .select({
      id: apiToken.id,
      principalId: apiToken.principalId,
      tokenHash: apiToken.tokenHash,
      scope: apiToken.scope,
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

  let scope: TokenScope | null;
  try {
    scope = await liveScope(exec, row.scope);
  } catch {
    // A scope that will not parse is a corrupt credential, and the only safe reading of it is
    // "no". Degrading to `null` here would turn a malformed row into an unscoped token — a
    // corruption that widens access, which is the one outcome this whole feature exists to make
    // impossible. The rejection is `unknown` for the reason the type's comment gives: a failure
    // that distinguishes its causes tells the presenter which tokens exist.
    return { ok: false, reason: 'unknown' };
  }

  return { ok: true, principal, scope };
}

/**
 * Turn a stored scope into the one that applies right now.
 *
 * The stored `path` is a mint-time record; the live path is whatever the node is at today. This
 * re-derives every entry from its `nodeId`, which is why a subtree move needs no repair pass over
 * `api_token` the way `path_grant` needs `repairGrantPaths` — a token's scope is materialised
 * once per authentication, in an async function that is already querying, rather than once per
 * `authorize()` call in a synchronous one.
 *
 * An entry whose node no longer exists is DROPPED, which narrows the scope; if that empties it,
 * the token is scoped to nothing and every non-read action is refused. Failing closed is the only
 * acceptable direction for a filter whose entire job is to subtract.
 */
async function liveScope(
  exec: Executor,
  stored: Record<string, unknown>,
): Promise<TokenScope | null> {
  const scope = parseTokenScope(stored);
  if (scope === null) return null;

  const ids = scope.paths.map((entry) => entry.nodeId);
  const rows = await exec
    .select({ id: nodeTable.id, path: nodeTable.path })
    .from(nodeTable)
    .where(inArray(nodeTable.id, ids));
  const live = new Map(rows.map((r) => [r.id, r.path]));

  const paths = scope.paths.flatMap((entry) => {
    const path = live.get(entry.nodeId);
    return path === undefined ? [] : [{ nodeId: entry.nodeId, path }];
  });

  // `tokenScopeSchema` requires at least one path, so an emptied scope cannot be expressed in
  // that type. It is spelled here as a scope over a path nothing can be at or below, which is the
  // honest reading of "every subtree this token named has been deleted".
  if (paths.length === 0) {
    return scope.actions === undefined
      ? { paths: [{ nodeId: ids[0]!, path: DELETED_SCOPE_PATH }] }
      : { paths: [{ nodeId: ids[0]!, path: DELETED_SCOPE_PATH }], actions: scope.actions };
  }

  return scope.actions === undefined ? { paths } : { paths, actions: scope.actions };
}

/**
 * The path a scope collapses to when every node it named is gone.
 *
 * Not a valid slug — `node.slug` may not contain a space — so no node's path can ever be at or
 * below it, and the containment check in `scopedAuthorizer` refuses everything without needing a
 * special case.
 */
const DELETED_SCOPE_PATH = '<deleted scope>';
