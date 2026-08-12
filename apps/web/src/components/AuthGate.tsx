import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { PASSWORD_MIN_LENGTH } from '@lattice/sdk';
import { authStatusQueryOptions } from '../api/auth.js';
import { describeError } from '../lib/errors.js';
import { useRoute } from '../lib/router.js';
import { useLattice } from '../state/lattice.js';

/**
 * The door.
 *
 * Real accounts now: a handle and a password, an invite token for everybody after the first, and
 * a first-run case where the instance has no accounts at all and registration needs none. That
 * last one is the one worth designing for, because it is the state every fresh install is in and
 * a person who does not know the rule cannot guess it — so the form *says* it, on screen, before
 * anything is typed. `GET /auth/status` is public precisely so a browser can find that out with
 * no credential.
 *
 * Two properties this holds to.
 *
 * **A session ending does not lose your place.** The gate swaps what is rendered; it never
 * navigates. The hash in the address bar is untouched while you are signed out, so signing back
 * in puts you on the node you were reading rather than at the root. The reason the session
 * expired is shown, because "you were signed out" and "the server is unreachable" want different
 * responses from the reader.
 *
 * **The dev door only exists when the server says it does.** In M1 this button was unconditional
 * and the app found out it was wrong by failing afterwards. Now `devMode` comes from the server's
 * own status and the hatch is offered only when the server is genuinely running with
 * authentication off — labelled as such here, and again in the header for as long as it is in
 * use, so nothing about an anonymous session is ever mistaken for being signed in.
 */
export function AuthGate({ children }: { children: React.ReactNode }): React.JSX.Element {
  const { authPhase } = useLattice();
  // Set once somebody has been signed in during this page load, so a later sign-in screen can
  // say *why* it is there. A cold start and an expired session look identical otherwise, and
  // they are not the same news.
  const wasSignedIn = useRef(false);
  useEffect(() => {
    if (authPhase === 'in') wasSignedIn.current = true;
  }, [authPhase]);

  if (authPhase === 'checking') {
    return (
      <div
        className="flex h-full items-center justify-center text-ink-dim"
        data-testid="auth-checking"
      >
        Checking your session…
      </div>
    );
  }
  if (authPhase === 'out') return <SignInScreen expired={wasSignedIn.current} />;
  return <>{children}</>;
}

type Tab = 'signin' | 'register';

function SignInScreen({ expired }: { expired: boolean }): React.JSX.Element {
  const { client, apiUrl, credential, setCredential, refreshSession } = useLattice();
  const status = useQuery(authStatusQueryOptions(client));
  // Read, never written: the gate does not navigate, so the URL still names whatever was open
  // when the session ended and signing back in lands there. Saying so is the difference between
  // "I have lost my place" and "I will get it back".
  const route = useRoute();

  const firstRun = status.data?.instanceClaimed === false;
  const [tab, setTabState] = useState<Tab | null>(null);
  // Default to registration on a fresh instance: there is nothing to sign in to yet, and landing
  // on a sign-in form would be asking for a password nobody has set.
  const active: Tab = tab ?? (firstRun ? 'register' : 'signin');

  const [handle, setHandle] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [inviteToken, setInviteToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (work: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await work();
      // The credential the app carries is "no bearer token, not dev mode" — the session is a
      // cookie the browser holds and this code cannot read. Writing it clears any stale token and
      // empties the cache, and `refreshSession` re-asks who we now are.
      setCredential({ token: undefined, devMode: false });
      refreshSession();
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full items-center justify-center p-6">
      <div
        data-testid="sign-in"
        className="flex w-[min(440px,92vw)] flex-col gap-3 rounded-lg border border-line bg-surface-1 p-5"
      >
        <h1 className="text-lg font-semibold">Lattice</h1>
        <p className="text-[12px] text-ink-dim">
          Talking to <code className="text-ink">{apiUrl}</code>
        </p>

        {expired && (
          <p
            data-testid="session-ended"
            className="rounded border border-danger/40 bg-surface-2 px-2 py-1.5 text-[12px] text-ink-dim"
          >
            <span className="text-danger">Your session ended.</span> Sign in again and you will come
            back to{' '}
            <code className="text-ink">{route.name === 'node' ? route.ref : 'where you were'}</code>
            .
          </p>
        )}

        {firstRun && (
          <p
            data-testid="first-run"
            className="rounded border border-accent-dim bg-surface-2 px-2 py-1.5 text-[12px] text-ink-dim"
          >
            <strong className="text-ink">Nobody has claimed this instance yet.</strong> The first
            account needs no invite and becomes the admin — everyone after it registers with an
            invite that admin issues.
          </p>
        )}

        {status.isError && (
          <p className="rounded border border-danger/40 bg-surface-2 px-2 py-1 text-[12px] text-danger">
            {describeError(status.error)}
          </p>
        )}

        <div role="tablist" aria-label="Sign in or register" className="flex gap-1">
          <TabButton
            id="signin"
            active={active}
            onPick={setTabState}
            disabled={firstRun && status.isSuccess}
            label="Sign in"
          />
          <TabButton
            id="register"
            active={active}
            onPick={setTabState}
            label={firstRun ? 'Create the first account' : 'Register with an invite'}
          />
        </div>

        {error !== null && (
          <p
            role="alert"
            data-testid="auth-error"
            className="rounded border border-danger/40 bg-surface-2 px-2 py-1 text-[12px] text-danger"
          >
            {error}
          </p>
        )}

        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (busy) return;
            void run(() =>
              active === 'signin'
                ? client.auth.login({ handle: handle.trim(), password })
                : client.auth.register({
                    handle: handle.trim(),
                    displayName: displayName.trim() === '' ? handle.trim() : displayName.trim(),
                    password,
                    ...(inviteToken.trim() === '' ? {} : { inviteToken: inviteToken.trim() }),
                  }),
            );
          }}
        >
          <Field label="Handle">
            <input
              data-testid="handle-input"
              autoComplete="username"
              autoFocus
              placeholder="nate"
              value={handle}
              onChange={(event) => setHandle(event.target.value.toLowerCase())}
              className="rounded border border-line bg-surface px-2 py-1.5 font-mono text-ink outline-none focus:border-accent"
            />
          </Field>

          {active === 'register' && (
            <Field label="Display name">
              <input
                data-testid="display-name-input"
                autoComplete="name"
                placeholder="Nate"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                className="rounded border border-line bg-surface px-2 py-1.5 text-ink outline-none focus:border-accent"
              />
            </Field>
          )}

          <Field
            label="Password"
            hint={active === 'register' ? `at least ${PASSWORD_MIN_LENGTH} characters` : undefined}
          >
            <input
              data-testid="password-input"
              type="password"
              autoComplete={active === 'signin' ? 'current-password' : 'new-password'}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="rounded border border-line bg-surface px-2 py-1.5 text-ink outline-none focus:border-accent"
            />
          </Field>

          {active === 'register' && !firstRun && (
            <Field label="Invite token" hint="issued by an admin">
              <input
                data-testid="invite-input"
                autoComplete="off"
                placeholder="lti_…"
                value={inviteToken}
                onChange={(event) => setInviteToken(event.target.value)}
                className="rounded border border-line bg-surface px-2 py-1.5 font-mono text-ink outline-none focus:border-accent"
              />
            </Field>
          )}

          <button
            type="submit"
            data-testid="auth-submit"
            disabled={busy || handle.trim() === '' || password === ''}
            className="rounded border border-line bg-surface-2 px-3 py-1.5 hover:bg-surface-3 disabled:opacity-40"
          >
            {busy
              ? 'Working…'
              : active === 'signin'
                ? 'Sign in'
                : firstRun
                  ? 'Create the admin account'
                  : 'Register'}
          </button>
        </form>

        <div className="border-t border-line pt-3 text-[12px] text-ink-faint">
          <details>
            <summary className="cursor-pointer hover:text-ink">Other ways in</summary>
            <div className="mt-2 flex flex-col gap-2">
              <ApiTokenForm
                initial={credential.token ?? ''}
                onUse={(token) => {
                  setCredential({ token, devMode: false });
                  refreshSession();
                }}
              />
              {status.data?.devMode === true && (
                <div className="rounded border border-[#f59e0b]/50 bg-surface-2 p-2">
                  <p className="text-[#f59e0b]">
                    <strong>Dev mode.</strong> This server is running with{' '}
                    <code>LATTICE_AUTH_MODE=dev</code> and accepts unauthenticated requests as an
                    admin. It refuses to start this way under <code>NODE_ENV=production</code>.
                  </p>
                  <button
                    type="button"
                    data-testid="dev-mode"
                    className="mt-1 text-accent hover:underline"
                    onClick={() => {
                      setCredential({ token: undefined, devMode: true });
                      refreshSession();
                    }}
                  >
                    Continue without signing in (dev mode)
                  </button>
                </div>
              )}
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}

function TabButton({
  id,
  active,
  label,
  disabled = false,
  onPick,
}: {
  id: Tab;
  active: Tab;
  label: string;
  disabled?: boolean;
  onPick: (tab: Tab) => void;
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active === id}
      disabled={disabled}
      data-testid={`tab-${id}`}
      onClick={() => onPick(id)}
      className={`rounded px-2 py-1 text-[12px] ${
        active === id ? 'bg-surface-3 text-ink' : 'text-ink-dim hover:bg-surface-2'
      } disabled:opacity-40`}
    >
      {label}
    </button>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string | undefined;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <label className="flex flex-col gap-1 text-[12px] text-ink-dim">
      <span>
        {label}
        {hint !== undefined && <span className="text-ink-faint"> — {hint}</span>}
      </span>
      {children}
    </label>
  );
}

/**
 * A bearer `api_token`, still a first-class credential.
 *
 * Not a dev hatch: it is a real, revocable, hashed credential minted by
 * `pnpm --filter @lattice/server token`, and it is how an agent or a script authenticates. It is
 * tucked behind a disclosure because a person signing in should reach for a password, not a
 * secret they have to keep somewhere.
 */
function ApiTokenForm({
  initial,
  onUse,
}: {
  initial: string;
  onUse: (token: string) => void;
}): React.JSX.Element {
  const [token, setToken] = useState(initial);
  return (
    <form
      className="flex flex-col gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (token.trim() !== '') onUse(token.trim());
      }}
    >
      <label className="text-ink-dim" htmlFor="api-token">
        API token — <code>pnpm --filter @lattice/server token</code>
      </label>
      <div className="flex gap-2">
        <input
          id="api-token"
          data-testid="token-input"
          type="password"
          autoComplete="off"
          placeholder="lat_…"
          value={token}
          onChange={(event) => setToken(event.target.value)}
          className="min-w-0 flex-1 rounded border border-line bg-surface px-2 py-1 font-mono text-ink outline-none focus:border-accent"
        />
        <button
          type="submit"
          className="rounded border border-line bg-surface-2 px-2 py-1 hover:bg-surface-3"
        >
          Use
        </button>
      </div>
    </form>
  );
}
