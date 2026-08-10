import { useState } from 'react';
import { useMe } from '../api/queries.js';
import { describeError, isUnauthenticated } from '../lib/errors.js';
import { useLattice } from '../state/lattice.js';

/**
 * Auth, such as it is in M1.
 *
 * A scoped bearer token, pasted in and kept in `localStorage`, plus a deliberate dev mode for
 * talking to a server started with `LATTICE_AUTH_MODE=dev`.
 *
 * Two things this refuses to blur. Dev mode is a *choice*, stored separately from "no token yet",
 * so an empty credential does not silently become an anonymous session — and when it is on, the
 * app says so in the header rather than looking signed in. And the sign-in check is
 * `GET /principals/me`, so a bad token fails immediately with a reason instead of failing later
 * as an empty tree that looks like an empty database.
 *
 * `localStorage` is the right amount of storage for a token this scoped: it survives a reload,
 * it is per-origin, and it is exactly as durable as the session it belongs to. A cookie would
 * need a server that sets one, which is not the M1 auth model.
 */
export function AuthGate({ children }: { children: React.ReactNode }): React.JSX.Element {
  const { credential, setCredential, apiUrl } = useLattice();
  const me = useMe();

  const needsCredential = credential.token === undefined && !credential.devMode;

  if (needsCredential || isUnauthenticated(me.error)) {
    return (
      <SignIn
        apiUrl={apiUrl}
        reason={me.error !== null && me.error !== undefined ? describeError(me.error) : null}
        onToken={(token) => setCredential({ token, devMode: false })}
        onDevMode={() => setCredential({ token: undefined, devMode: true })}
      />
    );
  }

  return <>{children}</>;
}

function SignIn({
  apiUrl,
  reason,
  onToken,
  onDevMode,
}: {
  apiUrl: string;
  reason: string | null;
  onToken: (token: string) => void;
  onDevMode: () => void;
}): React.JSX.Element {
  const [token, setToken] = useState('');

  return (
    <div className="flex h-full items-center justify-center p-6">
      <form
        data-testid="sign-in"
        className="flex w-[min(420px,92vw)] flex-col gap-3 rounded-lg border border-line bg-surface-1 p-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (token.trim() !== '') onToken(token.trim());
        }}
      >
        <h1 className="text-lg font-semibold">Lattice</h1>
        <p className="text-[12px] text-ink-dim">
          Talking to <code className="text-ink">{apiUrl}</code>
        </p>
        {reason !== null && (
          <p className="rounded border border-danger/40 bg-surface-2 px-2 py-1 text-[12px] text-danger">
            {reason}
          </p>
        )}
        <label className="flex flex-col gap-1 text-[12px] text-ink-dim">
          API token
          <input
            data-testid="token-input"
            type="password"
            autoComplete="off"
            placeholder="lat_…"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            className="rounded border border-line bg-surface px-2 py-1.5 font-mono text-ink outline-none focus:border-accent"
          />
        </label>
        <button
          type="submit"
          className="rounded border border-line bg-surface-2 px-3 py-1.5 hover:bg-surface-3"
        >
          Sign in
        </button>
        <div className="border-t border-line pt-3 text-[12px] text-ink-faint">
          <p>
            No token? Issue one with{' '}
            <code className="text-ink-dim">pnpm --filter @lattice/server token</code>.
          </p>
          <button
            type="button"
            data-testid="dev-mode"
            className="mt-2 text-accent hover:underline"
            onClick={onDevMode}
          >
            Continue without a token (dev mode)
          </button>
        </div>
      </form>
    </div>
  );
}
