import { z } from 'zod';
import { nodeRefSchema, pathSchema, queryFlagSchema, uuidSchema } from './primitives.js';
import { grantableActionSchema } from './auth.js';

/**
 * Path-scoped API tokens (§7.5, M3 ask #1).
 *
 * `api_token.scope` has existed since migration 0003 and has been read by nothing. This file is
 * the shape it now carries, and the one property that makes it safe to hand a scoped token to an
 * agent:
 *
 *   **A SCOPE ATTENUATES. IT NEVER WIDENS.**
 *
 * Authority comes from the principal — `principal.role` plus its live `path_grant` rows — exactly
 * as it did in M2. A scope is a second, narrower filter applied to ONE credential, and the final
 * decision is `principal policy AND token scope`. There is no combination of scope values that
 * grants something the principal could not already do; a scoped token held by an admin is a
 * restricted token. That is the whole security argument, and
 * `packages/core/test/token-scope.test.ts` asserts it directly rather than trusting this comment.
 *
 * Because of that, `scope` is NOT a way to give an agent access. The way to give an agent access
 * is the way you give a contractor access: `role = 'contractor'` plus a `path_grant` over the
 * subtree. `kind` and `role` are orthogonal (migration 0004 A3), so an agent is an ordinary
 * principal and the whole grant machinery applies to it unchanged. A token scope is what you add
 * when you want *this particular credential* to reach less than its holder does.
 *
 * ABSENCE MEANS NO ATTENUATION. `{}` — the column default, and what every token minted before M3
 * carries — parses to `null`, and a `null` scope adds no filter at all. That is not a security
 * hole being grandfathered: a token with no scope is exactly as powerful as its principal, which
 * is what a bearer token has always been.
 *
 * TWO FIELDS PER SUBTREE, mirroring `path_grant`'s `(node_id, path)` pair. `nodeId` is what the
 * scope means; `path` is a legible record of what it was scoped to at mint time. Unlike
 * `path_grant`, the path needs no repair when the subtree moves: a token scope is resolved once
 * per request by `verifyToken`, which is already async, so it re-derives the live path from the
 * node id every time. A scope entry whose node no longer exists resolves to nothing and is
 * dropped, which narrows the scope — the only acceptable direction for a filter whose job is to
 * subtract.
 */

/** One scoped subtree, as it is stored and as it comes back out. */
export const tokenScopePathSchema = z.object({
  /** Identity. The scope follows the work when the subtree moves. */
  nodeId: uuidSchema,
  /**
   * The same subtree as an address, as of mint time.
   *
   * Informational: `verifyToken` re-derives the live path from `nodeId` on every use. It is here
   * so that a person auditing `api_token.scope` in psql can read what a token reaches without a
   * join, and so a UI can show a revoked token's scope after the node is gone.
   */
  path: pathSchema,
});
export type TokenScopePath = z.infer<typeof tokenScopePathSchema>;

/**
 * The stored scope.
 *
 * `paths` has a minimum of one, because a scope naming zero subtrees would be a token that can do
 * nothing at all — which is a revoked token, spelled confusingly. `actions` is optional and
 * omitting it means "every verb the principal already has"; supplying it narrows further.
 *
 * `read` is deliberately absent from `GRANTABLE_ACTIONS` and therefore from `actions` — read is
 * not restricted anywhere in this system (see the header of `packages/core/src/authorize.ts`),
 * and a scope that could make a token read-blind would be the first place in the codebase where
 * a principal can see less than its neighbour.
 */
export const tokenScopeSchema = z.object({
  paths: z.array(tokenScopePathSchema).min(1),
  actions: z.array(grantableActionSchema).min(1).optional(),
});
export type TokenScope = z.infer<typeof tokenScopeSchema>;

/**
 * What a caller asks for when minting a token.
 *
 * Subtrees are named by `NodeRef` — a uuid or a path, interchangeably, like everywhere else — and
 * issuance resolves each one to the `(nodeId, path)` pair above. A path that names no node is a
 * validation error at mint time rather than a scope entry that silently matches nothing.
 */
export const issueTokenScopeInputSchema = z.object({
  paths: z.array(nodeRefSchema).min(1),
  actions: z.array(grantableActionSchema).min(1).optional(),
});
export type IssueTokenScopeInput = z.infer<typeof issueTokenScopeInputSchema>;

/**
 * Parse a raw `api_token.scope` value.
 *
 * Returns `null` for `{}` / `null` / a missing `paths` key — every one of which means "no
 * attenuation" — and throws for a value that claims to be a scope and is malformed. The
 * distinction matters: an unparseable scope must never degrade to "unscoped", because that would
 * turn a corrupt row into a privilege escalation. A caller at the door (`verifyToken`) treats the
 * throw as a rejected credential.
 */
export function parseTokenScope(value: unknown): TokenScope | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('api_token.scope must be a JSON object');
  }
  const record = value as Record<string, unknown>;
  if (record.paths === undefined || record.paths === null) return null;
  return tokenScopeSchema.parse(record);
}

/**
 * A token as anything but its holder may see it: everything about the credential except the
 * credential.
 *
 * There is no `tokenHash` and there is no plaintext. `POST /tokens` returns the secret once,
 * alongside one of these; every read path in the API returns one of these alone, which is the
 * same rule `Invite` follows — a shape with no secret field cannot grow a read path that leaks
 * one. `prefix` is the first twelve characters, stored so a person with three tokens can tell
 * which row is the one in their shell history.
 *
 * `scope` is the resolved attenuation or `null`, and `null` is the honest rendering of the `{}`
 * every pre-M3 row carries: no attenuation, exactly as powerful as its principal.
 */
export const apiTokenSchema = z.object({
  id: uuidSchema,
  principalId: uuidSchema,
  name: z.string().min(1),
  /** The leading characters of the plaintext. Not a secret and not enough to be one. */
  prefix: z.string().min(1),
  scope: tokenScopeSchema.nullable(),
  createdAt: z.date(),
  /** Touched at most once a minute per token, so a busy agent is not a write per read. */
  lastUsedAt: z.date().nullable(),
  expiresAt: z.date().nullable(),
  revokedAt: z.date().nullable(),
});
export type ApiToken = z.infer<typeof apiTokenSchema>;

/**
 * Listing.
 *
 * Defaults to your own live tokens, because "which credentials am I carrying" is the question
 * anybody has. `principalId` names somebody else's, which is an `admin` action; `includeRevoked`
 * is a `queryFlagSchema` and never `z.coerce.boolean()`, because `Boolean('false')` is `true` and
 * that is how `includeRevoked=false` once meant its own opposite.
 */
export const listTokensQuerySchema = z.object({
  principalId: uuidSchema.optional(),
  includeRevoked: queryFlagSchema.default(false),
});
export type ListTokensQuery = z.infer<typeof listTokensQuerySchema>;
