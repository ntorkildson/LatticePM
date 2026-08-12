import { queryOptions } from '@tanstack/react-query';
import type { AuthSession, AuthStatus, LatticeClient } from '@lattice/sdk';
import { isUnauthenticated } from '../lib/errors.js';
import { queryKeys } from './keys.js';

/**
 * The two reads the sign-in door is built on.
 *
 * They are `queryOptions` objects rather than hooks because `LatticeProvider` needs them and
 * cannot call a hook that reads its own context. Everything else in the app gets at the answer
 * through `useLattice().session`, so there is exactly one session query in flight no matter how
 * many components care.
 *
 * **`/auth/session` never rejects with a 401.** A 401 here is the answer — "nobody is signed in"
 * — not a failure, and turning it into `null` is what lets the gate distinguish three states a
 * `UseQueryResult` would otherwise flatten: `undefined` (still asking), `null` (asked, signed
 * out), and a session (signed in). A rejected query would make "checking" and "signed out" look
 * the same for one render and flash the sign-in screen at somebody who is already signed in.
 */
export function sessionQueryOptions(client: LatticeClient) {
  return queryOptions({
    queryKey: queryKeys.authSession(),
    queryFn: async (): Promise<AuthSession | null> => {
      try {
        return await client.auth.session();
      } catch (error) {
        if (isUnauthenticated(error)) return null;
        throw error;
      }
    },
    retry: false,
    // The cookie outlives a tab and the socket reports its own auth state, so re-asking on an
    // interval would be polling for something nothing changes silently.
    staleTime: 5 * 60_000,
  });
}

/**
 * `GET /auth/status` — the one thing a browser may ask before it has a credential.
 *
 * `instanceClaimed: false` is the first-run case: registration needs no invite and produces an
 * admin. `devMode: true` means the server itself is running with authentication switched off,
 * and it is the *only* reason the client ever offers the dev door — a build cannot decide that
 * for itself, and one that guessed would be offering a hatch that is not there.
 */
export function authStatusQueryOptions(client: LatticeClient) {
  return queryOptions({
    queryKey: queryKeys.authStatus(),
    queryFn: (): Promise<AuthStatus> => client.auth.status(),
    retry: false,
    staleTime: 30_000,
  });
}
