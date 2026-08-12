import type { CookieSerializeOptions } from '@fastify/cookie';
import type { FastifyRequest } from 'fastify';

/**
 * The session cookie, and the four attributes that make it a credential rather than a liability.
 *
 *   httpOnly   No script can read it. A session token in `localStorage` is one XSS away from
 *              being somebody else's; one in an httpOnly cookie survives a script that can do
 *              anything except read the jar.
 *   sameSite   `lax`, so it rides top-level navigations (a link into the app signs you in) but
 *              not a cross-site form post or fetch, which is the CSRF shape that matters. Every
 *              state-changing route here is a JSON POST, which a browser cannot send cross-site
 *              without a preflight, so `lax` plus CORS is two independent refusals rather than
 *              one.
 *   secure     Set when the request arrived over TLS, and NOT set otherwise — a `Secure` cookie
 *              on `http://127.0.0.1:4000` is silently dropped by the browser and the developer
 *              spends an afternoon on it. Behind a TLS-terminating proxy, `x-forwarded-proto` is
 *              what says so, which is why it is consulted.
 *   path       `/`, because the API's routes are not under a common prefix.
 *
 * There is no `domain`: without one the cookie is host-only, which is the narrower default and
 * the right one for an API that does not have subdomains to share with.
 *
 * A NOTE ON CORS. A cookie is an ambient credential — the browser attaches it whether or not the
 * page meant to — which is exactly the property `app.ts` said would have to flip the permissive
 * CORS default the day session auth appeared. It has: credentials are only permitted for an
 * explicit `LATTICE_CORS_ORIGINS` allowlist, never for the reflect-everything default. A
 * cross-origin browser client without that setting still works, on a bearer token, exactly as it
 * did in M1.
 */

export const SESSION_COOKIE = 'lattice_session';

function isSecureRequest(request: FastifyRequest): boolean {
  const forwarded = request.headers['x-forwarded-proto'];
  const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (typeof proto === 'string' && proto.length > 0) {
    return proto.split(',')[0]!.trim().toLowerCase() === 'https';
  }
  return request.protocol === 'https';
}

function baseOptions(request: FastifyRequest): CookieSerializeOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureRequest(request),
    path: '/',
  };
}

/** Options for a cookie that should live as long as the session row does. */
export function sessionCookieOptions(
  request: FastifyRequest,
  expiresAt: Date,
): CookieSerializeOptions {
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  return { ...baseOptions(request), maxAge };
}

/**
 * Options for removing it.
 *
 * A browser only replaces a cookie when the name, path, and domain all match, so a clear that
 * omits `path` leaves the original in place and the user stays signed in.
 */
export function clearedCookieOptions(request: FastifyRequest): CookieSerializeOptions {
  return { ...baseOptions(request), maxAge: 0 };
}

/** The presented session secret, or null. Never trusted; `verifySession` decides. */
export function extractSessionCookie(request: FastifyRequest): string | null {
  const value = request.cookies?.[SESSION_COOKIE];
  return value === undefined || value === '' ? null : value;
}
