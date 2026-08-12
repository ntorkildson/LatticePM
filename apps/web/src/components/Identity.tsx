import { useState } from 'react';
import { describeError } from '../lib/errors.js';
import { useLattice } from '../state/lattice.js';
import { useToasts } from './toast.js';

/**
 * Who you are, and how to stop being them.
 *
 * The handle and the role are both shown, because under M2's policy the role is the difference
 * between a screen that works and one that 403s: an admin sees the registry, a contractor may
 * post everywhere and write only inside a grant. A person who does not know which they are cannot
 * make sense of a refusal.
 *
 * Dev mode is called dev mode, in amber, for as long as it is in use. An anonymous session that
 * looked like a signed-in one would be the single most misleading thing this header could do.
 */
export function Identity(): React.JSX.Element {
  const { session, credential, setCredential, refreshSession, client } = useLattice();
  const toasts = useToasts();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const principal = session?.principal;

  const signOut = async (everywhere: boolean): Promise<void> => {
    setOpen(false);
    setBusy(true);
    try {
      await client.auth.logout({ everywhere });
    } catch (error) {
      // A server that cannot be reached is not a reason to stay signed in locally: the credential
      // is dropped either way and the cookie, if it survives, is refused on the next request.
      toasts.push({ tone: 'error', message: describeError(error) });
    } finally {
      setBusy(false);
      setCredential({ token: undefined, devMode: false });
      refreshSession();
    }
  };

  return (
    <div className="relative shrink-0 text-[11px]">
      <button
        type="button"
        data-testid="identity"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((current) => !current)}
        className="flex items-center gap-1.5 rounded px-1.5 py-0.5 hover:bg-surface-2"
      >
        {credential.devMode ? (
          <span
            className="rounded bg-surface-3 px-1.5 py-0.5 text-[#f59e0b]"
            title="This server accepts unauthenticated requests. Never outside development."
          >
            dev mode · {principal?.handle ?? '…'}
          </span>
        ) : (
          <>
            <span className="text-ink">{principal?.handle ?? '…'}</span>
            <span className="text-ink-faint">{principal?.role ?? ''}</span>
          </>
        )}
        <span className="text-ink-faint">▾</span>
      </button>

      {open && (
        <div
          role="menu"
          data-testid="identity-menu"
          className="absolute right-0 z-40 mt-1 w-64 rounded border border-line bg-surface-2 p-2 shadow-2xl"
        >
          <p className="px-1 pb-1 text-ink-dim">
            <span className="text-ink">{principal?.displayName ?? '—'}</span>
            <br />
            <span className="font-mono text-ink-faint">
              {principal?.handle ?? '—'} · {principal?.role ?? '—'}
            </span>
          </p>
          <p className="px-1 pb-2 text-ink-faint">
            {credential.devMode
              ? 'Dev mode: no credential is being sent.'
              : session?.session === null
                ? 'Authenticated with a bearer API token; there is no session to end.'
                : `Session started ${session?.session?.createdAt.toLocaleString() ?? '—'}.`}
          </p>
          <button
            type="button"
            role="menuitem"
            data-testid="sign-out"
            className="w-full rounded px-1 py-1 text-left hover:bg-surface-3"
            onClick={() => void signOut(false)}
          >
            Sign out
          </button>
          {session?.session !== null && session?.session !== undefined && (
            <button
              type="button"
              role="menuitem"
              data-testid="sign-out-everywhere"
              className="w-full rounded px-1 py-1 text-left hover:bg-surface-3"
              onClick={() => void signOut(true)}
            >
              Sign out everywhere
            </button>
          )}
        </div>
      )}
    </div>
  );
}
