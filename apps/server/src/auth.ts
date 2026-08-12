import { eq } from 'drizzle-orm';
import { principal, type Database } from '@lattice/db';
import { ensurePrincipal, verifySession, verifyToken, type Caller } from '@lattice/core';
import type { Principal, PrincipalKind, Session, TokenScope } from '@lattice/schema';
import { UnauthenticatedError } from './errors.js';
import type { ServerConfig } from './config.js';

/**
 * The door: two credentials, one decision, no policy.
 *
 * What is genuinely HTTP lives here — pulling a secret out of an `Authorization` header or a
 * cookie, and turning a refusal into this adapter's `UnauthenticatedError`. Hashing, expiry, and
 * revocation live in `packages/core` (`tokens.ts` and `sessions.ts`), shared with `apps/mcp`, so
 * there is no way for two adapters to disagree about which credentials are valid.
 *
 * TWO CREDENTIAL TYPES AT THE SAME DOOR, AND THE ORDER MATTERS.
 *
 *   `Authorization: Bearer lat_…`  an `api_token`. The CLI, the MCP server, and every script
 *                                  since M1 use this, and NOTHING about it changed in M2. A
 *                                  session is an additional way in, not a replacement.
 *   `Cookie: lattice_session=lts_…` a `session` row. What a browser gets from signing in, and
 *                                  the only credential a browser holds that a script cannot read.
 *
 * The header wins when both are present. A bearer token is attached deliberately by the caller,
 * a cookie is attached ambiently by the browser, and when the two disagree the deliberate one is
 * the one that expresses an intent. It also means an operator debugging with `curl` in a browser
 * profile that happens to hold a cookie gets the identity they typed.
 *
 * This file still never decides what a principal may DO. That is `authorize()` in
 * `packages/core/src/authorize.ts`, called by every service method regardless of adapter.
 */

/** `Authorization: Bearer <token>`, or `?token=` for browser WebSockets, which cannot set headers. */
export function extractBearer(authorization: string | undefined): string | null {
  if (authorization === undefined) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match?.[1]?.trim() ?? null;
}

/** What the transport found. Either or both may be null; the authenticator sorts it out. */
export interface PresentedCredentials {
  bearer: string | null;
  sessionToken: string | null;
}

/**
 * Who is calling, on what credential, and how far that credential reaches.
 *
 * IT EXTENDS `Caller`, AND THAT IS THE WHOLE POINT (M3 #1). Every `LatticeService` method takes
 * an `Actor`, which is `Principal | Caller`; a bare `Principal` still compiles and still means
 * "no attenuation". So a transport that authenticates with tokens and keeps passing the bare
 * principal SILENTLY DROPS THE TOKEN'S SCOPE, with no type error, no test failure, and no log
 * line — the credential quietly reaches as far as its principal does, which is exactly what the
 * scope existed to prevent.
 *
 * Making this shape a `Caller` means the value the door produces is *already* the value the
 * service wants. `RouteContext` carries it as `caller` and deliberately does NOT carry a
 * `principal` field, so a handler cannot pass the un-attenuated thing by reflex — it has to
 * write `caller.principal` on purpose, and `apps/server/test/caller-audit.test.ts` fails the
 * build if it does that at a service call site.
 *
 * `scope` is non-null only for a bearer `api_token` that carries one. A session cookie and the
 * dev principal are unscoped by construction: a session is the person themselves, and there is
 * no per-session attenuation to express.
 *
 * `session` is null for a bearer token and for dev mode, which is why `authSessionSchema` in
 * @lattice/schema makes it nullable: a client that assumed a session existed would break the two
 * surfaces that have worked since M1.
 */
export interface AuthenticatedCaller extends Caller {
  readonly principal: Principal;
  readonly scope: TokenScope | null;
  readonly session: Session | null;
}

export interface Authenticator {
  /** Resolve a caller from what was presented, or throw `UnauthenticatedError`. */
  authenticate(credentials: PresentedCredentials): Promise<AuthenticatedCaller>;
}

export function createAuthenticator(db: Database, config: ServerConfig): Authenticator {
  return {
    async authenticate(credentials: PresentedCredentials): Promise<AuthenticatedCaller> {
      const bearer = credentials.bearer;
      if (bearer !== null && bearer !== '') {
        const verified = await verifyToken(db, bearer);
        if (!verified.ok) {
          if (verified.reason === 'disabled') {
            throw new UnauthenticatedError(`principal '${verified.principal.handle}' is disabled`, {
              principalId: verified.principal.id,
            });
          }
          throw new UnauthenticatedError('token is unknown, revoked, or expired');
        }
        // The scope travels. Returning `{ principal }` here compiles, passes every M2 test, and
        // is the bug this whole file's header is about.
        return { principal: verified.principal, scope: verified.scope, session: null };
      }

      const sessionToken = credentials.sessionToken;
      if (sessionToken !== null && sessionToken !== '') {
        const verified = await verifySession(db, sessionToken);
        if (!verified.ok) {
          if (verified.reason === 'disabled') {
            throw new UnauthenticatedError(`principal '${verified.principal.handle}' is disabled`, {
              principalId: verified.principal.id,
            });
          }
          // The cookie is stale. The adapter clears it on the way out — see `route.ts` — so a
          // browser does not present the same dead secret on every request forever.
          throw new UnauthenticatedError('session is unknown, revoked, or expired');
        }
        // A session carries no scope. There is no per-session attenuation in this system and
        // there should not be: a session IS the person, and narrowing one would be narrowing
        // them rather than narrowing a credential they handed to something else.
        return { principal: verified.principal, scope: null, session: verified.session };
      }

      if (config.authMode === 'dev') {
        return {
          principal: await devPrincipal(db, config.devPrincipal),
          scope: null,
          session: null,
        };
      }

      throw new UnauthenticatedError(
        'no credential: sign in for a session cookie, or send `Authorization: Bearer <token>`',
      );
    },
  };
}

/**
 * The dev-mode principal, created on demand.
 *
 * WHY THIS STILL EXISTS AFTER M2 GAVE THE SYSTEM REAL SIGN-IN. Three surfaces have a dev door —
 * this one, `apps/mcp/src/auth.ts`, and the web client's "continue without a token" — and
 * `authStatusSchema.devMode` exists so a client can say out loud which mode it is talking to.
 * Removing only this one would leave the escape hatch present in two of three surfaces while
 * breaking the third's local loop, which is a worse outcome than one hatch that cannot be opened
 * where it matters. So the hatch stays and `loadConfig` REFUSES TO START with it under
 * `NODE_ENV=production`. There is now also an honest alternative for anybody who wants one: a
 * fresh instance's first `POST /auth/register` needs no invite, makes a real admin, and returns
 * a real session.
 *
 * It is an ADMIN, and deliberately so: the dev loop applies templates and edits the registry,
 * which are `admin` actions under the M2 policy, and a dev principal that cannot do them would
 * only push people to set the role by hand and forget they had. Dev mode is a shortcut past
 * authentication, not past attribution — every write is still recorded against this principal in
 * the event log, under a handle that says what it is.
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
    role: 'admin',
  });
}
