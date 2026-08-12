import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Node, Principal, Proposal } from '@lattice/schema';
import { LatticeApiError, type LatticeClient } from '@lattice/sdk';
import { ProposalPanel } from '../src/components/node/ProposalPanel.js';
import { fixtureId, renderWithLattice, TEST_PRINCIPAL } from './harness.js';

/**
 * The human half of the §8.5 gate.
 *
 * What these hold onto:
 *
 *   - The panel renders the server's `summary` and nothing it derived itself, so an operation this
 *     build has never met still reads as a sentence.
 *   - A decision leaves the screen immediately and comes back if the server refuses it, with the
 *     refusal attached — which is the only way the stale-target 409 is useful, because it is a
 *     statement about the specific thing the reader agreed to.
 *   - A control that is certain to be refused is never drawn.
 */

const AGENT: Principal = {
  id: fixtureId('mcp-agent'),
  kind: 'agent',
  handle: 'mcp-agent',
  displayName: 'MCP agent',
  role: 'member',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  disabledAt: null,
};

const NODE: Node = {
  id: fixtureId('audio'),
  parentId: fixtureId('game'),
  path: 'Game.Audio',
  slug: 'Audio',
  title: 'Audio',
  kind: 'task',
  workflowId: fixtureId('wf'),
  state: 'mixing',
  stateCategory: 'active',
  progress: null,
  objective: null,
  body: null,
  ext: {},
  assigneeId: null,
  pmId: null,
  sortKey: 'm',
  facetsResolved: {},
  createdBy: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  archivedAt: null,
};

function proposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    id: fixtureId('prop'),
    nodeId: NODE.id,
    operation: 'archiveNode',
    params: { node: { id: NODE.id }, includeDescendants: true },
    status: 'pending',
    proposedBy: AGENT.id,
    createdAt: new Date(Date.now() - 5 * 60_000),
    targetPath: NODE.path,
    targetArchived: false,
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    appliedAt: null,
    result: null,
    error: null,
    messageId: null,
    summary: "archive 'Game.Audio' and everything beneath it",
    ...overrides,
  };
}

interface Stub {
  client: LatticeClient;
  approve: ReturnType<typeof vi.fn>;
  reject: ReturnType<typeof vi.fn>;
}

function stub(pending: Proposal[], overrides: Partial<Stub> = {}): Stub {
  const approve =
    overrides.approve ?? vi.fn().mockResolvedValue({ proposal: pending[0], eventSeqs: [1n] });
  const reject =
    overrides.reject ?? vi.fn().mockResolvedValue({ proposal: pending[0], eventSeqs: [1n] });
  const client = {
    proposals: { list: () => Promise.resolve(pending), approve, reject },
    principals: { list: () => Promise.resolve([TEST_PRINCIPAL, AGENT]) },
  } as unknown as LatticeClient;
  return { client, approve, reject };
}

function render(pending: Proposal[], options: { as?: Principal; stubbed?: Stub } = {}): Stub {
  const stubbed = options.stubbed ?? stub(pending);
  renderWithLattice(<ProposalPanel node={NODE} />, {
    context: {
      client: stubbed.client,
      ...(options.as === undefined ? {} : { session: { principal: options.as, session: null } }),
    },
  });
  return stubbed;
}

describe('ProposalPanel', () => {
  it('renders the summary, the proposer, when, and the target it was written against', async () => {
    render([proposal()]);

    const row = await screen.findByTestId('proposal');
    expect(row).toHaveTextContent("archive 'Game.Audio' and everything beneath it");
    // The proposer's handle arrives with the directory, a moment after the proposal itself.
    await waitFor(() => expect(row).toHaveTextContent('mcp-agent'));
    // The kind is on screen, not just implied: an agent asked for this.
    expect(row).toHaveTextContent('agent');
    expect(row).toHaveTextContent('archiveNode');
    expect(screen.getByTestId('proposal-target')).toHaveTextContent('Game.Audio');
    expect(row.querySelector('time')).not.toBeNull();
  });

  it('adds no chrome at all when nothing is pending', async () => {
    render([]);
    // Give the query a turn to settle; the assertion is that it settles into nothing.
    await waitFor(() => expect(screen.queryByTestId('proposal-panel')).toBeNull());
  });

  it('approves, and takes the decision off the screen without waiting for a refetch', async () => {
    const user = userEvent.setup();
    const { approve } = render([proposal()]);

    await user.click(await screen.findByTestId('proposal-approve'));

    await waitFor(() => expect(approve).toHaveBeenCalled());
    expect(approve.mock.calls[0]![0]).toBe(fixtureId('prop'));
    expect(approve.mock.calls[0]![1]).toEqual({});
    // Every write carries one, so a double-click archives a subtree once.
    expect(approve.mock.calls[0]![2]).toHaveProperty('idempotencyKey');
    await waitFor(() => expect(screen.queryByTestId('proposal')).toBeNull());
  });

  it('carries the note into a rejection, because a decision should have a reason', async () => {
    const user = userEvent.setup();
    const { reject } = render([proposal()]);

    await user.type(await screen.findByLabelText('Decision note'), 'wrong branch');
    await user.click(screen.getByTestId('proposal-reject'));

    await waitFor(() => expect(reject).toHaveBeenCalled());
    expect(reject.mock.calls[0]![1]).toEqual({ note: 'wrong branch' });
    await waitFor(() => expect(screen.queryByTestId('proposal')).toBeNull());
  });

  it('says what went stale when the target moved under a pending proposal, and puts it back', async () => {
    const user = userEvent.setup();
    const approve = vi.fn().mockRejectedValue(
      new LatticeApiError({
        status: 409,
        code: 'conflict',
        message: "proposal … described 'Game.Audio', which has since moved",
        details: {
          id: fixtureId('prop'),
          proposedPath: 'Game.Audio',
          currentPath: 'Game.Tech.Audio',
        },
        method: 'POST',
        url: '/proposals/x/approve',
      }),
    );
    const pending = [proposal()];
    render(pending, { stubbed: stub(pending, { approve }) });

    await user.click(await screen.findByTestId('proposal-approve'));

    const alert = await screen.findByTestId('proposal-error');
    // Both halves: what was agreed to, and where it is now. "Conflict" would be useless.
    expect(alert).toHaveTextContent('Game.Audio');
    expect(alert).toHaveTextContent('Game.Tech.Audio');
    expect(alert).toHaveTextContent(/nothing was applied/i);
    // Rolled back onto the screen, with the refusal attached to it rather than in a toast.
    expect(screen.getByTestId('proposal')).toBeInTheDocument();
    expect(screen.getByTestId('proposal-approve')).toBeEnabled();
  });

  it('says what went stale when the target was archived instead of moved', async () => {
    const user = userEvent.setup();
    const approve = vi.fn().mockRejectedValue(
      new LatticeApiError({
        status: 409,
        code: 'conflict',
        message: 'stale',
        details: { id: fixtureId('prop'), proposedArchived: false, currentArchived: true },
        method: 'POST',
        url: '/proposals/x/approve',
      }),
    );
    const pending = [proposal()];
    render(pending, { stubbed: stub(pending, { approve }) });

    await user.click(await screen.findByTestId('proposal-approve'));

    const alert = await screen.findByTestId('proposal-error');
    expect(alert).toHaveTextContent(/was live/i);
    expect(alert).toHaveTextContent(/archived now/i);
  });

  it('offers an agent no decision at all, and explains rather than failing silently', async () => {
    render([proposal()], { as: AGENT });

    await screen.findByTestId('proposal');
    expect(screen.queryByTestId('proposal-approve')).toBeNull();
    expect(screen.queryByTestId('proposal-reject')).toBeNull();
    expect(screen.getByTestId('proposal-cannot-decide')).toHaveTextContent(/only a human/i);
  });

  it('offers a member no approval for a proposal whose action is admin-only', async () => {
    render(
      [proposal({ operation: 'deleteMessage', summary: 'delete message … from Game.Audio' })],
      {
        as: { ...TEST_PRINCIPAL, role: 'member' },
      },
    );

    await screen.findByTestId('proposal');
    expect(screen.queryByTestId('proposal-approve')).toBeNull();
    expect(screen.getByTestId('proposal-cannot-decide')).toHaveTextContent(/admin/i);
  });

  it('renders an operation it has never heard of, from the summary the server derived', async () => {
    render([
      proposal({
        operation: 'plugin.retireAsset',
        summary: "retire 'Game.Audio' from the pipeline",
      }),
    ]);

    const row = await screen.findByTestId('proposal');
    expect(row).toHaveTextContent("retire 'Game.Audio' from the pipeline");
    expect(screen.getByTestId('proposal-approve')).toBeInTheDocument();
  });
});
