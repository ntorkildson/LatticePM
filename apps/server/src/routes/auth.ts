import { z } from 'zod';
import {
  authSessionWireSchema,
  authStatusSchema,
  changePasswordInputSchema,
  createInviteInputSchema,
  createPathGrantInputSchema,
  createdInviteWireSchema,
  encodeInvite,
  encodePathGrant,
  encodePrincipal,
  encodeSession,
  eventAckWireSchema,
  inviteListWireSchema,
  listInvitesQuerySchema,
  listPathGrantsQuerySchema,
  loginInputSchema,
  logoutInputSchema,
  pathGrantListWireSchema,
  pathGrantWireSchema,
  principalWireSchema,
  registerInputSchema,
  registeredPrincipalWireSchema,
  revokeInviteInputSchema,
  revokePathGrantInputSchema,
  sessionListWireSchema,
  setPrincipalDisabledInputSchema,
  setPrincipalRoleInputSchema,
  uuidSchema,
} from '@lattice/schema';
import { UnauthenticatedError } from '../errors.js';
import type { CookieDirective, Router } from '../http/route.js';
import { SESSION_COOKIE, clearedCookieOptions, sessionCookieOptions } from '../session-cookie.js';

/**
 * Sign in, sign out, invite, and grant.
 *
 * Three properties of this file are the whole security story of the HTTP surface, and each of
 * them is easier to undo than to notice:
 *
 * 1. THREE ROUTES HERE ARE PUBLIC AND THEY ARE NAMED, NOT ASSUMED. `authStatus`, `register`, and
 *    `login` set `isPublic`, and `Router.add` refuses to register any route that sets it without
 *    being in `PUBLIC_OPERATIONS`. Everything else in this file — including every invite and
 *    grant route — goes through the same authentication every node route does.
 *
 * 2. THE SESSION SECRET NEVER APPEARS IN A BODY. It leaves the server exactly twice, both times
 *    as a `Set-Cookie` on the response that minted it, and `sessionSchema` has no token field for
 *    it to leak into. A client cannot read it, store it, or log it, which is the point of a
 *    cookie over a bearer token for a browser.
 *
 * 3. BEARER TOKENS ARE UNAFFECTED. An `api_token` still authenticates every route in this API,
 *    including these. Sessions are an additional credential at the same door — the CLI, the MCP
 *    server, and every script written since M1 keep working without a change.
 *
 * NOT here, deliberately: an endpoint that mints an `api_token`. §7.5's note still stands — an
 * endpoint that mints credentials deserves the permission model it would need — and `pnpm
 * --filter @lattice/server token` remains the way. Agent and path-scoped tokens are a later
 * milestone, and `api_token.scope` is still unread by anything.
 */
export function registerAuthRoutes(router: Router): void {
  // -------------------------------------------------------------------------
  // The public three
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'GET',
      url: '/auth/status',
      operationId: 'authStatus',
      summary: 'What a sign-in screen needs before anybody has signed in',
      description:
        'Two booleans. `instanceClaimed: false` means the next registration takes this instance and needs no invite token; `devMode` reports `LATTICE_AUTH_MODE=dev`, so a client can say so out loud. Deliberately does not answer "does this handle exist" — an unauthenticated endpoint that confirmed a handle would be an enumeration oracle.',
      tags: ['auth'],
      responses: [{ status: 200, schema: authStatusSchema, description: 'The instance state.' }],
      isPublic: true,
    },
    async ({ deps }) => ({
      body: {
        instanceClaimed: await deps.service.isInstanceClaimed(),
        devMode: deps.config.authMode === 'dev',
      },
    }),
  );

  router.add(
    {
      method: 'POST',
      url: '/auth/register',
      operationId: 'register',
      summary: 'Create an account and sign in',
      description:
        'Invite-only, except for the very first account: while nobody has claimed the instance, registration needs no `inviteToken` and the account it creates is an admin. After that an invite is required and its role — chosen by the admin who minted it, never by the person accepting — is the role granted. The session token is returned as an httpOnly cookie, never in the body.',
      tags: ['auth'],
      body: registerInputSchema,
      responses: [
        {
          status: 201,
          schema: registeredPrincipalWireSchema,
          description: 'The new principal, and whether it claimed the instance.',
        },
      ],
      errors: [400, 409],
      isPublic: true,
    },
    async ({ body, request, deps }) => {
      const registered = await deps.service.register(body, requestMeta(request));
      return {
        status: 201,
        body: {
          principal: encodePrincipal(registered.principal),
          claimedInstance: registered.claimedInstance,
          eventSeq: registered.eventSeq.toString(),
        },
        cookies: [setSession(request, registered.sessionToken, registered.session.expiresAt)],
      };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/auth/login',
      operationId: 'login',
      summary: 'Sign in',
      description:
        'A wrong handle and a wrong password are the same `401`, because distinguishing them on the one endpoint reachable without a credential is a handle enumeration oracle. A disabled account IS told so. Repeated failures for one handle are throttled in-process — see the note in `packages/core/src/accounts.ts`; it is per server process, not distributed.',
      tags: ['auth'],
      body: loginInputSchema,
      responses: [
        {
          status: 200,
          schema: authSessionWireSchema,
          description: 'The signed-in principal and its session.',
        },
      ],
      errors: [400, 401, 429],
      isPublic: true,
    },
    async ({ body, request, deps }) => {
      const result = await deps.service.login(body, requestMeta(request));
      if (!result.ok) {
        if (result.reason === 'throttled') {
          throw new UnauthenticatedError(
            `too many sign-in attempts; try again in ${Math.ceil(result.retryAfterMs / 1000)}s`,
            { retryAfterMs: result.retryAfterMs },
          );
        }
        if (result.reason === 'disabled') {
          throw new UnauthenticatedError(`principal '${result.principal.handle}' is disabled`);
        }
        throw new UnauthenticatedError('incorrect handle or password');
      }
      return {
        body: {
          principal: encodePrincipal(result.principal),
          session: encodeSession(result.session),
        },
        cookies: [setSession(request, result.sessionToken, result.session.expiresAt)],
      };
    },
  );

  // -------------------------------------------------------------------------
  // Your own account
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'GET',
      url: '/auth/session',
      operationId: 'currentSession',
      summary: 'Who you are, and on what',
      description:
        '`session` is null when the caller arrived on a bearer `api_token` or in dev mode: those are real principals with no session row, and a client that assumed otherwise would break the surfaces that have worked since M1.',
      tags: ['auth'],
      responses: [
        { status: 200, schema: authSessionWireSchema, description: 'The caller and its session.' },
      ],
      errors: [401],
    },
    async ({ principal, session }) => ({
      body: {
        principal: encodePrincipal(principal),
        session: session === null ? null : encodeSession(session),
      },
    }),
  );

  router.add(
    {
      method: 'POST',
      url: '/auth/logout',
      operationId: 'logout',
      summary: 'Sign out',
      description:
        '`everywhere: true` revokes every live session for this principal — the "I lost my laptop" button. The cookie is cleared either way, including for a caller that arrived on a bearer token and had no session to revoke.',
      tags: ['auth'],
      body: logoutInputSchema,
      responses: [
        {
          status: 200,
          schema: z.object({ revoked: z.number().int().min(0) }),
          description: 'How many sessions were revoked.',
        },
      ],
      errors: [400, 401, 403],
    },
    async ({ body, principal, session, request, deps }) => {
      const result = await deps.service.logout(principal, body, session?.id ?? null);
      return {
        body: result,
        cookies: [
          { action: 'clear', name: SESSION_COOKIE, options: clearedCookieOptions(request) },
        ],
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/auth/sessions',
      operationId: 'listSessions',
      summary: 'What is signed in as you',
      description:
        'Live sessions only, newest first. `currentSessionId` says which one is asking, and is null for a bearer-token caller. `userAgent` and `ip` are descriptive — nothing is ever matched against them, because binding a session to an address signs people out when their phone changes cell.',
      tags: ['auth'],
      responses: [
        { status: 200, schema: sessionListWireSchema, description: 'Your live sessions.' },
      ],
      errors: [401, 403],
    },
    async ({ principal, session, deps }) => {
      const sessions = await deps.service.listSessions(principal);
      return {
        body: { sessions: sessions.map(encodeSession), currentSessionId: session?.id ?? null },
      };
    },
  );

  router.add(
    {
      method: 'DELETE',
      url: '/auth/sessions/:id',
      operationId: 'revokeSession',
      summary: 'Revoke one of your own sessions',
      description:
        'Scoped to the caller. A session belonging to somebody else answers `404` rather than `403`, because the distinction would confirm that the id names a real session.',
      tags: ['auth'],
      params: z.object({ id: uuidSchema }),
      responses: [
        {
          status: 200,
          schema: z.object({ revoked: z.boolean() }),
          description: 'Whether it had been live.',
        },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ params, principal, deps }) => ({
      body: await deps.service.revokeSession(principal, params.id),
    }),
  );

  router.add(
    {
      method: 'POST',
      url: '/auth/password',
      operationId: 'changePassword',
      summary: 'Change your password',
      description:
        'The current password is required even though you are already authenticated: a session left open on a machine somebody else can reach must not be enough to take the account. `revokeOtherSessions` defaults to true, because the ordinary reason to change a password is that somebody else may know the old one.',
      tags: ['auth'],
      body: changePasswordInputSchema,
      responses: [
        {
          status: 200,
          schema: z.object({ sessionsRevoked: z.number().int().min(0) }),
          description: 'How many other sessions were signed out.',
        },
      ],
      errors: [400, 401, 403],
    },
    async ({ body, principal, session, deps }) => ({
      body: await deps.service.changePassword(principal, body, session?.id ?? null),
    }),
  );

  // -------------------------------------------------------------------------
  // Invites — admin
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'POST',
      url: '/invites',
      operationId: 'createInvite',
      summary: 'Mint an invite',
      description:
        "The only response in this API that carries an invite secret; there is no second way to read it. Hand it over out of band — this system has no mail delivery, which is why §7.5's magic links are not here. The role is chosen here and is not negotiable at acceptance. Deliberately NOT idempotent — see the note in the source.",
      tags: ['auth'],
      body: createInviteInputSchema,
      responses: [
        {
          status: 201,
          schema: createdInviteWireSchema,
          description: 'The invite and its token, shown once.',
        },
      ],
      errors: [400, 401, 403],
      /**
       * THE ONE WRITE IN THIS API THAT IS NOT IDEMPOTENT, AND IT HAS TO STAY THAT WAY.
       *
       * `Idempotency-Key` works by storing the serialised response so that a retry can replay it,
       * and this is the only response in the system whose body carries a secret. Marking it
       * idempotent put the plaintext invite token into `idempotency_key.response_body` for that
       * table's full 24-hour retention — a token `invites.ts` deliberately stores only as a
       * sha256 hash, sitting in the clear in the same database and in every backup of it.
       *
       * The cost of not having it is that a retried mint produces a second invite: an unused row
       * that expires on its own and that an admin can see and revoke in `GET /invites`. That is a
       * far smaller problem than a secret at rest.
       *
       * If this ever has to be idempotent, the fix is to teach `idempotency.ts` which response
       * fields must never be stored — not to turn this flag back on.
       */
      idempotent: false,
    },
    async ({ body, principal, deps }) => {
      const created = await deps.service.createInvite(principal, body);
      return {
        status: 201,
        body: {
          invite: encodeInvite(created.invite),
          token: created.token,
          eventSeq: created.eventSeq.toString(),
        },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/invites',
      operationId: 'listInvites',
      summary: 'List invites',
      description:
        'Never with their tokens — `inviteSchema` has no token field, so there is no read path that could grow one. `status` defaults to `open`, which is the only one an admin usually wants to look at.',
      tags: ['auth'],
      query: listInvitesQuerySchema,
      responses: [{ status: 200, schema: inviteListWireSchema, description: 'Matching invites.' }],
      errors: [400, 401, 403],
    },
    async ({ query, principal, deps }) => {
      const invites = await deps.service.listInvites(principal, query);
      return { body: { invites: invites.map(encodeInvite) } };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/invites/revoke',
      operationId: 'revokeInvite',
      summary: 'Revoke an open invite',
      description:
        "An already-accepted invite answers `404` rather than being revoked silently: revoking it would be a no-op that reads like it removed somebody's account. Disable the account instead.",
      tags: ['auth'],
      body: revokeInviteInputSchema,
      responses: [
        { status: 200, schema: eventAckWireSchema, description: 'The emitted event sequence.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ body, principal, deps }) => {
      const revoked = await deps.service.revokeInvite(principal, body);
      return { body: { eventSeq: revoked.eventSeq.toString() } };
    },
  );

  // -------------------------------------------------------------------------
  // Principals — admin
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'POST',
      url: '/principals/role',
      operationId: 'setPrincipalRole',
      summary: "Change somebody's role",
      description:
        'Refuses to remove the last admin: `principal.role` is the only thing that grants `admin`, there is no root account, and an instance with no admin cannot invite one. The recovery would be a SQL prompt.',
      tags: ['principals'],
      body: setPrincipalRoleInputSchema,
      responses: [
        { status: 200, schema: principalWireSchema, description: 'The principal, with its role.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ body, principal, deps }) => {
      const changed = await deps.service.setPrincipalRole(principal, body);
      return { body: encodePrincipal(changed.principal) };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/principals/disabled',
      operationId: 'setPrincipalDisabled',
      summary: 'Disable or re-enable an account',
      description:
        'Disable, never delete: a principal id is the author of every message and the actor on every event. Disabling revokes every live session in the same transaction, because an account that is disabled and still has a tab talking to the API is not disabled. Bearer tokens are left alone — `verifyToken` already refuses a disabled principal.',
      tags: ['principals'],
      body: setPrincipalDisabledInputSchema,
      responses: [
        { status: 200, schema: principalWireSchema, description: 'The principal, with its state.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ body, principal, deps }) => {
      const changed = await deps.service.setPrincipalDisabled(principal, body);
      return { body: encodePrincipal(changed.principal) };
    },
  );

  // -------------------------------------------------------------------------
  // Path grants — admin
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'POST',
      url: '/grants',
      operationId: 'createPathGrant',
      summary: 'Grant a contractor a subtree',
      description:
        'A grant only ever ADDS capability — there is no deny row and `read` is not grantable, because everyone authenticated reads everything. Re-granting the same subtree to the same principal replaces the action set and un-revokes it, since "give Dana write on Game.Audio again" is one intent.',
      tags: ['grants'],
      body: createPathGrantInputSchema,
      responses: [{ status: 201, schema: pathGrantWireSchema, description: 'The grant.' }],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ body, principal, deps }) => {
      const created = await deps.service.createPathGrant(principal, body);
      return { status: 201, body: encodePathGrant(created.grant) };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/grants',
      operationId: 'listPathGrants',
      summary: 'List path grants',
      description:
        'Unpaginated, for the same reason `GET /principals` is: the length is bounded by how many subtrees a human deliberately handed to somebody.',
      tags: ['grants'],
      query: listPathGrantsQuerySchema,
      responses: [{ status: 200, schema: pathGrantListWireSchema, description: 'The grants.' }],
      errors: [400, 401, 403],
    },
    async ({ query, principal, deps }) => {
      const grants = await deps.service.listPathGrants(principal, query);
      return { body: { grants: grants.map(encodePathGrant) } };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/grants/revoke',
      operationId: 'revokePathGrant',
      summary: 'Revoke a path grant',
      description:
        "Takes effect on the next operation the holder starts: the authorizer reads a principal's grants once per operation, not once per check.",
      tags: ['grants'],
      body: revokePathGrantInputSchema,
      responses: [
        { status: 200, schema: eventAckWireSchema, description: 'The emitted event sequence.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ body, principal, deps }) => {
      const revoked = await deps.service.revokePathGrant(principal, body);
      return { body: { eventSeq: revoked.eventSeq.toString() } };
    },
  );
}

function setSession(
  request: Parameters<typeof sessionCookieOptions>[0],
  token: string,
  expiresAt: Date,
): CookieDirective {
  return {
    action: 'set',
    name: SESSION_COOKIE,
    value: token,
    options: sessionCookieOptions(request, expiresAt),
  };
}

/**
 * What goes on the session row for a human to recognise later.
 *
 * `x-forwarded-for` is taken only for its first entry, and is descriptive: nothing is ever
 * matched against it. A header a client can set is not evidence, and treating it as evidence is
 * how an allowlist becomes a bypass.
 */
function requestMeta(request: Parameters<typeof sessionCookieOptions>[0]): {
  userAgent: string | null;
  ip: string | null;
} {
  const forwarded = request.headers['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const ip = typeof first === 'string' && first !== '' ? first.split(',')[0]!.trim() : request.ip;
  const userAgent = request.headers['user-agent'];
  return { userAgent: userAgent ?? null, ip: ip ?? null };
}
