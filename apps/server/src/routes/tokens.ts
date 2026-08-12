import { z } from 'zod';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { apiToken, type ApiTokenRow, type Executor } from '@lattice/db';
import {
  ForbiddenError,
  NotFoundError,
  ValidationError,
  appendEvent,
  authorize,
  getPrincipal,
  issueToken,
  revokeToken,
  type Caller,
  type OperationContext,
} from '@lattice/core';
import {
  apiTokenListWireSchema,
  encodeApiToken,
  issueTokenRequestSchema,
  issuedTokenWireSchema,
  listTokensQuerySchema,
  parseTokenScope,
  revokedTokenWireSchema,
  uuidSchema,
  type ApiToken,
} from '@lattice/schema';
import type { Router } from '../http/route.js';

/**
 * API tokens: mint, list, revoke.
 *
 * `api_token` has existed since migration 0003 and, until M3, the only way to get a row in it
 * was `apps/server/scripts/issue-token.ts` — a shell command on the box. That was defensible
 * while a token was just "a principal in a header"; it stopped being defensible the moment a
 * token could carry a SCOPE, because the scope is the thing a person decides ("this agent may
 * write under Game.Audio and nowhere else") and a decision that can only be expressed by SSH-ing
 * to production is a decision nobody makes.
 *
 * WHERE THE AUTHORIZATION LIVES, AND WHY IT IS NOT WHERE IT SHOULD BE.
 *
 * The standing rule at the top of `packages/core/src/authorize.ts` is that no route handler
 * decides whether an action is allowed. These three handlers call `authorize()` directly, which
 * bends that rule, and the reason is ownership rather than design: `LatticeService` has no
 * `issueToken` / `listTokens` / `revokeToken` methods, and this milestone's split put
 * `packages/core` in another pair of hands. The bending is deliberately as small as it can be —
 * the DECISION is still made by `authorize()` and `rolePolicy`/`scopedAuthorizer` in
 * `packages/core`, through an `OperationContext` built by `LatticeService.context()`, so this
 * file names an `Action` and never interprets a role. **The follow-up is to lift these three
 * operations into `LatticeService` verbatim**, at which point this file becomes the four-line
 * handlers every other route module has.
 *
 * THE FOUR RULES MINTING FOLLOWS.
 *
 *   1. A SCOPED CREDENTIAL MAY NOT MINT ANYTHING. This is the one rule that is not obvious and
 *      it is the one that matters. A path scope attenuates a credential; minting produces a new
 *      credential. Without this rule, a token scoped to `Game.Audio` mints itself an UNSCOPED
 *      token for the same principal and the attenuation is gone — no privilege was escalated in
 *      any single call, and the outcome is nonetheless a credential reaching further than the
 *      one presented. Refusing outright is the honest answer while there is no scope-containment
 *      check; the alternative (require the new scope to be contained in the presenting one) is a
 *      real feature and belongs in `packages/core` next to `scopedAuthorizer`, not here.
 *
 *   2. MINTING FOR SOMEBODY ELSE IS `admin`. Handing a credential to another principal is
 *      handing out their authority, which is the same act as `POST /invites` and `POST /grants`
 *      and takes the same verb, over `null` — the whole tree — because the token is not about a
 *      subtree.
 *
 *   3. MINTING FOR YOURSELF IS NOT. It produces nothing you do not already have: the token
 *      carries your principal's authority and no more, which is what your session already
 *      carries. A member who cannot mint their own token is a member who shares their password
 *      with a script.
 *
 *   4. SCOPING A TOKEN TO A SUBTREE YOU DO NOT CONTROL IS ALLOWED, and `resolveTokenScope` in
 *      `packages/core/src/tokens.ts` says why in more detail: a scope only ever subtracts, so a
 *      token scoped to a subtree the issuer cannot write to is a LESS capable credential, not a
 *      more capable one — its holder still has to pass their own principal's policy for every
 *      action. There is nothing to escalate by scoping widely, and refusing it would stop an
 *      admin pre-scoping a token for a subtree somebody else owns, which is a real thing to want
 *      with no security content. `packages/core/test/token-scope.test.ts` asserts the property
 *      the argument rests on.
 *
 * READING and REVOKING are narrower questions. Your own tokens are yours to see and to kill;
 * somebody else's are `admin`. A scoped credential may do both, because listing is a read (which
 * no scope narrows, by design) and revoking only ever subtracts.
 */

const idParams = z.object({ id: uuidSchema });

/**
 * Row to domain object.
 *
 * `parseTokenScope` is the same function `verifyToken` uses, and it THROWS on a scope that
 * claims to be one and is malformed rather than degrading it to `null`. That is right here too:
 * `null` renders as "unscoped, exactly as powerful as its principal", which is the opposite of
 * what a corrupt row means — `verifyToken` refuses such a token outright. A hand-written UPDATE
 * is the only way to produce one (migration 0006 added a CHECK for the coarser mistakes), and a
 * loud 500 naming the table is a better outcome than a listing that lies about a credential.
 */
function toApiToken(row: ApiTokenRow): ApiToken {
  return {
    id: row.id,
    principalId: row.principalId,
    name: row.name,
    prefix: row.prefix,
    scope: parseTokenScope(row.scope),
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
  };
}

async function loadToken(exec: Executor, id: string): Promise<ApiTokenRow> {
  const [row] = await exec.select().from(apiToken).where(eq(apiToken.id, id)).limit(1);
  if (!row) throw new NotFoundError(`api token ${id} not found`, { id });
  return row;
}

/** Rule 1. Stated once, called from the one route that mints. */
function assertUnscopedCredential(caller: Caller): void {
  if (caller.scope === null) return;
  throw new ForbiddenError(
    'this credential is path-scoped and may not mint tokens: the new token would not inherit the scope, so minting one would be a way to shed it. Use a session, or an unscoped token.',
    {
      action: 'issueToken',
      principalId: caller.principal.id,
      scope: caller.scope.paths.map((entry) => entry.path),
    },
  );
}

/** Rules 2 and 3: acting on somebody else's credentials is `admin`; on your own it is not. */
function assertMayActFor(ctx: OperationContext, subjectId: string): void {
  if (subjectId === ctx.principal.id) return;
  authorize(ctx, 'admin', null);
}

export function registerTokenRoutes(router: Router): void {
  router.add(
    {
      method: 'POST',
      url: '/tokens',
      operationId: 'issueToken',
      summary: 'Mint an API token',
      description:
        'Returns the plaintext token once; only its sha256 is stored and no read path can recover it. `principalId` defaults to the caller — minting for somebody else is an `admin` action. `scope` narrows this one credential to a set of subtrees, and optionally to a set of verbs; it never widens, so a scoped token held by an admin is a restricted token. `read` is deliberately not a scopable verb: reading is open to every authenticated principal in this system. A path-scoped credential may not mint at all — see the note in the source. Deliberately NOT idempotent.',
      tags: ['tokens'],
      body: issueTokenRequestSchema,
      responses: [
        {
          status: 201,
          schema: issuedTokenWireSchema,
          description: 'The token record, and the secret, shown once.',
        },
      ],
      errors: [400, 401, 403, 404],
      /**
       * NOT IDEMPOTENT, AND IT HAS TO STAY THAT WAY.
       *
       * `Idempotency-Key` works by storing the serialised response so a retry can replay it, and
       * this response body carries a secret. Turning this flag on would write the plaintext
       * token into `idempotency_key.response_body` — in the clear, in the same database, for
       * that table's full 24-hour retention, and in every backup of it — for a value the
       * `api_token` table deliberately keeps only as a sha256 hash. `POST /invites` shipped
       * exactly that bug in M2; `apps/server/test/tokens.test.ts` asserts against the
       * `idempotency_key` table directly so it cannot ship twice.
       *
       * The cost of not having it is that a retried mint produces a second token: a row the
       * owner can see in `GET /tokens` and revoke. That is a far smaller problem than a secret
       * at rest, and `idempotent: true` looks like an unambiguous improvement to the next
       * reader, which is why this comment is longer than the flag.
       */
      idempotent: false,
    },
    async ({ body, caller, deps }) => {
      assertUnscopedCredential(caller);

      const ctx = await deps.service.context(caller);
      const principalId = body.principalId ?? caller.principal.id;
      assertMayActFor(ctx, principalId);

      // Resolves the id, and 404s on one that names nobody — better than the foreign key's 500.
      const subject = await getPrincipal(deps.db, principalId);

      const expiresAt = body.expiresAt === undefined ? undefined : new Date(body.expiresAt);
      if (expiresAt !== undefined && expiresAt.getTime() <= Date.now()) {
        throw new ValidationError(
          'expiresAt must be in the future; this token would be born dead',
          {
            expiresAt: body.expiresAt,
          },
        );
      }

      const issued = await issueToken(deps.db, {
        principalId: subject.id,
        name: body.name,
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(body.scope === undefined ? {} : { scope: body.scope }),
      });

      // The audit line. No plaintext and no hash — a `prefix`, who it is for, and what it was
      // narrowed to, which is what somebody reviewing the log a month later needs.
      await appendEvent(deps.db, {
        actorId: caller.principal.id,
        nodeId: null,
        kind: 'token.issued',
        payload: {
          token_id: issued.id,
          principal_id: subject.id,
          name: body.name,
          prefix: issued.prefix,
          expires_at: expiresAt === undefined ? null : expiresAt.toISOString(),
          scope_paths: issued.scope === null ? null : issued.scope.paths.map((e) => e.path),
          scope_actions: issued.scope?.actions ?? null,
        },
      });

      return {
        status: 201,
        body: {
          apiToken: encodeApiToken(toApiToken(await loadToken(deps.db, issued.id))),
          token: issued.token,
        },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/tokens',
      operationId: 'listTokens',
      summary: 'List API tokens',
      description:
        "Your own live tokens by default. `principalId` names somebody else's, which is an `admin` action; `includeRevoked` adds the dead ones. Never with their secrets — `apiTokenSchema` has no plaintext field, so there is no read path that could grow one. `scope` is the resolved attenuation, or `null` for a token that is exactly as powerful as its principal.",
      tags: ['tokens'],
      query: listTokensQuerySchema,
      responses: [
        {
          status: 200,
          schema: apiTokenListWireSchema,
          description: 'Matching tokens, newest first.',
        },
      ],
      errors: [400, 401, 403],
    },
    async ({ query, caller, deps }) => {
      const ctx = await deps.service.context(caller);
      const principalId = query.principalId ?? caller.principal.id;
      assertMayActFor(ctx, principalId);

      const rows = await deps.db
        .select()
        .from(apiToken)
        .where(
          query.includeRevoked
            ? eq(apiToken.principalId, principalId)
            : and(eq(apiToken.principalId, principalId), isNull(apiToken.revokedAt)),
        )
        .orderBy(desc(apiToken.createdAt));

      return { body: { tokens: rows.map((row) => encodeApiToken(toApiToken(row))) } };
    },
  );

  router.add(
    {
      method: 'DELETE',
      url: '/tokens/:id',
      operationId: 'revokeToken',
      summary: 'Revoke an API token',
      description:
        'Takes effect immediately: `verifyToken` filters on `revoked_at` at the door, so the next request on that token is a `401`. Your own tokens are yours to revoke; somebody else\'s is an `admin` action. Revoking an already-revoked token answers `{ "revoked": false }` rather than an error — the credential is dead either way, and a `404` here would only tell a caller which ids once existed.',
      tags: ['tokens'],
      params: idParams,
      responses: [
        {
          status: 200,
          schema: revokedTokenWireSchema,
          description: 'True when this call was the one that revoked it.',
        },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ params, caller, deps }) => {
      const row = await loadToken(deps.db, params.id);
      const ctx = await deps.service.context(caller);
      assertMayActFor(ctx, row.principalId);

      const revoked = await revokeToken(deps.db, params.id);
      if (revoked) {
        await appendEvent(deps.db, {
          actorId: caller.principal.id,
          nodeId: null,
          kind: 'token.revoked',
          payload: { token_id: row.id, principal_id: row.principalId, prefix: row.prefix },
        });
      }
      return { body: { revoked } };
    },
  );
}
