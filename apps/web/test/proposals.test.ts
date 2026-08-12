import { describe, expect, it } from 'vitest';
import type { Principal } from '@lattice/schema';
import { canDecideProposal, indexPendingProposals } from '../src/lib/proposals.js';
import { fixtureId } from './harness.js';

/**
 * The two pure questions behind the proposal UI.
 *
 * `canDecideProposal` is the reason a control that would 403 is never drawn, and it is where the
 * one rule that cannot be role-configured lives: only a human decides. The index is what makes a
 * badge on a collapsed branch cost a map lookup rather than a request.
 */

function principal(overrides: Partial<Principal> = {}): Principal {
  return {
    id: fixtureId('someone'),
    kind: 'human',
    handle: 'someone',
    displayName: 'Someone',
    role: 'member',
    createdAt: new Date(0),
    disabledAt: null,
    ...overrides,
  };
}

describe('canDecideProposal', () => {
  it('lets a member approve an ordinary gated operation', () => {
    expect(canDecideProposal(principal(), 'archiveNode').allowed).toBe(true);
  });

  it('refuses an agent whatever its role, and says why', () => {
    const verdict = canDecideProposal(
      principal({ kind: 'agent', handle: 'mcp-agent', role: 'admin' }),
      'archiveNode',
    );
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/only a human/i);
  });

  it('refuses a service principal too', () => {
    expect(canDecideProposal(principal({ kind: 'service' }), 'moveNode').allowed).toBe(false);
  });

  it('refuses a member an approval that would perform an admin action', () => {
    const verdict = canDecideProposal(principal({ role: 'member' }), 'deleteMessage');
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/admin/i);
  });

  it('lets an admin approve that same one', () => {
    expect(canDecideProposal(principal({ role: 'admin' }), 'deleteMessage').allowed).toBe(true);
  });

  it('offers the control to a contractor, whose grants are not readable from a browser', () => {
    // The one case a client cannot decide: `write` is grant-scoped for a contractor and
    // `GET /grants` is itself an admin call. Hiding the button would deny a contractor who holds
    // a grant over this branch something they may genuinely do; the 403 is legible if not.
    expect(canDecideProposal(principal({ role: 'contractor' }), 'archiveNode').allowed).toBe(true);
  });

  it('does not know an operation this build has never heard of, and still offers it', () => {
    // The registry is open — a plugin adds operations without a migration — so an unknown name is
    // rendered and offered rather than refused by a client that has no opinion about it.
    expect(canDecideProposal(principal(), 'plugin.retireAsset').allowed).toBe(true);
  });

  it('refuses a disabled account and nobody at all', () => {
    expect(canDecideProposal(principal({ disabledAt: new Date() }), 'moveNode').allowed).toBe(
      false,
    );
    expect(canDecideProposal(null, 'moveNode').allowed).toBe(false);
  });
});

describe('indexPendingProposals', () => {
  it('counts a node’s own proposals against its id', () => {
    const index = indexPendingProposals([
      { nodeId: 'a', targetPath: 'Game.Audio' },
      { nodeId: 'a', targetPath: 'Game.Audio' },
    ]);
    expect(index.own.get('a')).toBe(2);
  });

  it('credits every strict ancestor, and never the node itself', () => {
    const index = indexPendingProposals([{ nodeId: 'hud', targetPath: 'Game.Combat.HUD' }]);
    expect(index.below.get('Game')).toBe(1);
    expect(index.below.get('Game.Combat')).toBe(1);
    expect(index.below.get('Game.Combat.HUD')).toBeUndefined();
  });

  it('sums across branches, so a collapsed root reports everything under it', () => {
    const index = indexPendingProposals([
      { nodeId: 'hud', targetPath: 'Game.Combat.HUD' },
      { nodeId: 'mix', targetPath: 'Game.Audio.Mixer' },
    ]);
    expect(index.below.get('Game')).toBe(2);
    expect(index.below.get('Game.Audio')).toBe(1);
  });

  it('is empty for a root-level proposal, which has no ancestor to badge', () => {
    const index = indexPendingProposals([{ nodeId: 'g', targetPath: 'Game' }]);
    expect(index.own.get('g')).toBe(1);
    expect(index.below.size).toBe(0);
  });
});
