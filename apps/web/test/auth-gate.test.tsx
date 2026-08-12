import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AuthSession, AuthStatus, LatticeClient } from '@lattice/sdk';
import { AuthGate } from '../src/components/AuthGate.js';
import { Identity } from '../src/components/Identity.js';
import { LatticeContext, useLattice } from '../src/state/lattice.js';
import { renderWithLattice, TEST_PRINCIPAL } from './harness.js';

/**
 * The door.
 *
 * What is being pinned here is the discoverability of the three ways in, and the one rule that
 * matters most for not misleading anybody: **the dev hatch exists in the UI only when the server
 * says the server has one**. In M1 that button was unconditional, so the app offered a door it
 * had no idea was there and found out by failing afterwards.
 */

function stub(
  status: Partial<AuthStatus>,
  overrides: Partial<{ login: unknown; register: unknown }> = {},
): { client: LatticeClient; login: ReturnType<typeof vi.fn>; register: ReturnType<typeof vi.fn> } {
  const login = vi.fn().mockResolvedValue({ principal: TEST_PRINCIPAL, session: null });
  const register = vi
    .fn()
    .mockResolvedValue({ principal: TEST_PRINCIPAL, claimedInstance: true, eventSeq: 1n });
  const client = {
    auth: {
      status: () =>
        Promise.resolve({ instanceClaimed: true, devMode: false, ...status } as AuthStatus),
      login: overrides.login ?? login,
      register: overrides.register ?? register,
      logout: vi.fn().mockResolvedValue({ revoked: 1 }),
    },
  } as unknown as LatticeClient;
  return { client, login, register };
}

describe('AuthGate', () => {
  it('says nothing while it is still asking, rather than flashing the sign-in screen', () => {
    renderWithLattice(<AuthGate>signed in</AuthGate>, {
      context: { ...stub({}), session: undefined, authPhase: 'checking' },
    });
    expect(screen.getByTestId('auth-checking')).toBeInTheDocument();
    expect(screen.queryByTestId('sign-in')).toBeNull();
  });

  it('renders the app once a session exists', () => {
    renderWithLattice(<AuthGate>signed in</AuthGate>, { context: stub({}) });
    expect(screen.getByText('signed in')).toBeInTheDocument();
  });

  it('announces the first-run case instead of leaving it to be guessed', async () => {
    renderWithLattice(<AuthGate>x</AuthGate>, {
      context: { ...stub({ instanceClaimed: false }), session: null, authPhase: 'out' },
    });
    const banner = await screen.findByTestId('first-run');
    expect(banner).toHaveTextContent(/needs no invite/i);
    expect(banner).toHaveTextContent(/becomes the admin/i);
    // Registration is the default tab, because there is nothing to sign in to yet.
    expect(await screen.findByTestId('display-name-input')).toBeInTheDocument();
    // And no invite field, because the first account does not need one.
    expect(screen.queryByTestId('invite-input')).toBeNull();
  });

  it('asks for an invite once the instance is claimed', async () => {
    const user = userEvent.setup();
    renderWithLattice(<AuthGate>x</AuthGate>, {
      context: { ...stub({ instanceClaimed: true }), session: null, authPhase: 'out' },
    });
    await user.click(await screen.findByTestId('tab-register'));
    expect(await screen.findByTestId('invite-input')).toBeInTheDocument();
  });

  it('signs in with a handle and a password', async () => {
    const user = userEvent.setup();
    const stubbed = stub({ instanceClaimed: true });
    const refreshSession = vi.fn();
    renderWithLattice(<AuthGate>x</AuthGate>, {
      context: { ...stubbed, session: null, authPhase: 'out', refreshSession },
    });

    await user.type(await screen.findByTestId('handle-input'), 'nate');
    await user.type(screen.getByTestId('password-input'), 'correct-horse-battery');
    await user.click(screen.getByTestId('auth-submit'));

    await waitFor(() => expect(stubbed.login).toHaveBeenCalled());
    expect(stubbed.login.mock.calls[0]![0]).toEqual({
      handle: 'nate',
      password: 'correct-horse-battery',
    });
    await waitFor(() => expect(refreshSession).toHaveBeenCalled());
  });

  it('registers with an invite token', async () => {
    const user = userEvent.setup();
    const stubbed = stub({ instanceClaimed: true });
    renderWithLattice(<AuthGate>x</AuthGate>, {
      context: { ...stubbed, session: null, authPhase: 'out' },
    });

    await user.click(await screen.findByTestId('tab-register'));
    await user.type(screen.getByTestId('handle-input'), 'dana');
    await user.type(screen.getByTestId('display-name-input'), 'Dana');
    await user.type(screen.getByTestId('password-input'), 'correct-horse-battery');
    await user.type(await screen.findByTestId('invite-input'), 'lti_abc');
    await user.click(screen.getByTestId('auth-submit'));

    await waitFor(() => expect(stubbed.register).toHaveBeenCalled());
    expect(stubbed.register.mock.calls[0]![0]).toEqual({
      handle: 'dana',
      displayName: 'Dana',
      password: 'correct-horse-battery',
      inviteToken: 'lti_abc',
    });
  });

  it('surfaces the server’s refusal in place, rather than clearing the form', async () => {
    const user = userEvent.setup();
    const login = vi.fn().mockRejectedValue(new Error('incorrect handle or password'));
    renderWithLattice(<AuthGate>x</AuthGate>, {
      context: { ...stub({ instanceClaimed: true }, { login }), session: null, authPhase: 'out' },
    });

    await user.type(await screen.findByTestId('handle-input'), 'nate');
    await user.type(screen.getByTestId('password-input'), 'wrong-password-here');
    await user.click(screen.getByTestId('auth-submit'));

    expect(await screen.findByTestId('auth-error')).toHaveTextContent(/incorrect handle/i);
    expect(screen.getByTestId('handle-input')).toHaveValue('nate');
  });

  it('offers the dev door only when the server reports dev mode, and labels it', async () => {
    const user = userEvent.setup();
    renderWithLattice(<AuthGate>x</AuthGate>, {
      context: { ...stub({ devMode: true }), session: null, authPhase: 'out' },
    });
    await user.click(await screen.findByText('Other ways in'));
    const button = await screen.findByTestId('dev-mode');
    expect(button).toHaveTextContent(/dev mode/i);
    expect(button.closest('div')).toHaveTextContent(/LATTICE_AUTH_MODE=dev/);
    expect(button.closest('div')).toHaveTextContent(/NODE_ENV=production/);
  });

  it('does not offer the dev door against a server that has no dev door', async () => {
    const user = userEvent.setup();
    renderWithLattice(<AuthGate>x</AuthGate>, {
      context: { ...stub({ devMode: false }), session: null, authPhase: 'out' },
    });
    await user.click(await screen.findByText('Other ways in'));
    // The API-token form is there; the hatch is not.
    expect(await screen.findByTestId('token-input')).toBeInTheDocument();
    expect(screen.queryByTestId('dev-mode')).toBeNull();
  });

  it('says the session ended, and keeps the URL so signing back in lands where you were', async () => {
    const user = userEvent.setup();
    window.location.hash = '#/n/Game.Combat.HUD';

    /**
     * One mount, two phases — which is the whole point.
     *
     * The gate distinguishes "you arrived signed out" from "you were signed in and then were
     * not", and that distinction only exists across a transition within a single mount. So the
     * test drives the transition rather than rendering twice, by overriding the context the
     * harness supplied.
     */
    function Flip(): React.JSX.Element {
      const outer = useLattice();
      const [signedIn, setSignedIn] = useState(true);
      return (
        <LatticeContext.Provider
          value={{
            ...outer,
            session: signedIn ? outer.session : null,
            authPhase: signedIn ? 'in' : 'out',
          }}
        >
          <button type="button" onClick={() => setSignedIn(false)}>
            expire
          </button>
          <AuthGate>the tree</AuthGate>
        </LatticeContext.Provider>
      );
    }

    renderWithLattice(<Flip />, { context: stub({ instanceClaimed: true }) });
    expect(screen.getByText('the tree')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'expire' }));

    const notice = await screen.findByTestId('session-ended');
    expect(notice).toHaveTextContent(/session ended/i);
    // It names where you will come back to, and — the load-bearing half — it did not navigate.
    expect(notice).toHaveTextContent('Game.Combat.HUD');
    expect(window.location.hash).toBe('#/n/Game.Combat.HUD');
    expect(screen.queryByText('the tree')).toBeNull();
  });
});

describe('Identity', () => {
  it('shows the handle and the role, because the role is why a screen 403s', () => {
    renderWithLattice(<Identity />, { context: stub({}) });
    expect(screen.getByTestId('identity')).toHaveTextContent('nate');
    expect(screen.getByTestId('identity')).toHaveTextContent('admin');
  });

  it('calls the server on sign out, then drops the local credential', async () => {
    const user = userEvent.setup();
    const stubbed = stub({});
    const setCredential = vi.fn();
    const refreshSession = vi.fn();
    renderWithLattice(<Identity />, {
      context: {
        ...stubbed,
        setCredential,
        refreshSession,
        session: {
          principal: TEST_PRINCIPAL,
          session: {
            id: 'a',
            principalId: TEST_PRINCIPAL.id,
            createdAt: new Date(0),
            lastSeenAt: new Date(0),
            expiresAt: new Date(0),
            revokedAt: null,
            userAgent: null,
            ip: null,
          },
        } as AuthSession,
      },
    });

    await user.click(screen.getByTestId('identity'));
    await user.click(screen.getByTestId('sign-out'));

    await waitFor(() =>
      expect(setCredential).toHaveBeenCalledWith({ token: undefined, devMode: false }),
    );
    expect(refreshSession).toHaveBeenCalled();
  });

  it('calls dev mode dev mode, in the header, for as long as it is in use', () => {
    renderWithLattice(<Identity />, {
      context: { ...stub({}), credential: { token: undefined, devMode: true } },
    });
    expect(screen.getByTestId('identity')).toHaveTextContent(/dev mode/i);
  });
});
