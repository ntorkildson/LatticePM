import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LatticeClient } from '@lattice/sdk';
import type { Node, Workflow } from '@lattice/schema';
import { NodePage } from '../src/components/node/NodePage.js';
import { fixtureId, renderWithLattice } from './harness.js';

/**
 * The node page.
 *
 * The assertion that carries the most weight is the state picker: its options, their labels,
 * their colours, and their order all come from the node's own workflow row. Two nodes on two
 * workflows offer different sets, and nothing in the client knows any state key by name — so the
 * fixture deliberately uses states no reasonable default would contain.
 */

const ART: Workflow = {
  id: fixtureId('art'),
  key: 'art-asset',
  label: 'Art asset',
  enforceTransitions: true,
  plugin: null,
  states: [
    {
      key: 'blockout',
      label: 'Blockout',
      category: 'active',
      color: '#60a5fa',
      position: 0,
      isInitial: true,
    },
    {
      key: 'first_pass',
      label: 'First pass',
      category: 'active',
      color: '#3b82f6',
      position: 1,
      isInitial: false,
    },
    {
      key: 'approved',
      label: 'Approved',
      category: 'done',
      color: '#22c55e',
      position: 2,
      isInitial: false,
    },
  ],
  transitions: [{ fromState: 'blockout', toState: 'first_pass' }],
};

const NODE: Node = {
  id: fixtureId('icon'),
  parentId: fixtureId('inv'),
  path: 'Game.Inventory.IconSet',
  slug: 'IconSet',
  title: 'Icon set',
  kind: 'art-asset',
  workflowId: ART.id,
  state: 'blockout',
  stateCategory: 'active',
  progress: null,
  objective: 'Every item has an icon',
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

function stub(overrides: { viaAlias?: boolean; requestedPath?: string | null } = {}): {
  client: LatticeClient;
  patch: ReturnType<typeof vi.fn>;
} {
  const patch = vi.fn().mockResolvedValue({ node: NODE, eventSeqs: [1n] });
  const client = {
    nodes: {
      get: () =>
        Promise.resolve({
          node: NODE,
          viaAlias: overrides.viaAlias ?? false,
          requestedPath: overrides.requestedPath ?? null,
        }),
      patch,
    },
    workflows: { list: () => Promise.resolve([ART]) },
    edges: { listForNode: () => Promise.resolve([]) },
    facets: { list: () => Promise.resolve([]), vocabulary: () => Promise.resolve([]) },
    events: { list: () => Promise.resolve({ events: [], nextCursor: null }) },
    principals: {
      list: () =>
        Promise.resolve([
          {
            id: fixtureId('dana'),
            kind: 'human' as const,
            handle: 'dana',
            displayName: 'Dana',
            role: 'member' as const,
            createdAt: new Date(0),
            disabledAt: null,
          },
        ]),
    },
    // The channel is part of the node page now. Its own behaviour is proved in
    // `channel.test.tsx`; here it only has to exist without reaching for a network.
    chat: {
      messages: () => Promise.resolve({ messages: [], nextCursor: null, hasMore: false }),
      decisions: () => Promise.resolve({ decisions: [], nextCursor: null, hasMore: false }),
      inboundReferences: () =>
        Promise.resolve({ references: [], nextCursor: null, hasMore: false }),
      unread: () => Promise.resolve([]),
      markRead: () =>
        Promise.resolve({
          channelId: NODE.id,
          lastReadAt: new Date(),
          lastReadMessageId: null,
          unread: 0,
        }),
    },
  } as unknown as LatticeClient;
  return { client, patch };
}

function render(overrides?: Parameters<typeof stub>[0]): ReturnType<typeof stub> {
  const stubbed = stub(overrides);
  renderWithLattice(<NodePage nodeRef={NODE.path} view="channel" highlightMessageId={null} />, {
    context: { client: stubbed.client },
  });
  return stubbed;
}

describe('NodePage', () => {
  it('shows the breadcrumb derived from the path, every segment navigable', async () => {
    render();
    const crumbs = await screen.findByTestId('breadcrumb');
    const links = within(crumbs).getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['Game', 'Inventory', 'IconSet']);
    expect(links[1]).toHaveAttribute('href', '#/n/Game.Inventory');
  });

  it('offers exactly the states this node’s workflow defines, with its labels', async () => {
    const user = userEvent.setup();
    render();

    await user.click(await screen.findByTestId('state-picker'));
    const options = within(screen.getByTestId('state-options')).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      'Blockoutactive',
      'First passactive',
      'Approveddone',
    ]);
  });

  it('disables a state the workflow’s transitions do not reach, rather than hiding it', async () => {
    const user = userEvent.setup();
    render();

    await user.click(await screen.findByTestId('state-picker'));
    const options = within(screen.getByTestId('state-options')).getAllByRole('option');
    // blockout → first_pass is declared; blockout → approved is not.
    expect(options[1]).toBeEnabled();
    expect(options[2]).toBeDisabled();
    expect(options[2]).toHaveAttribute('title', expect.stringContaining('not a permitted'));
  });

  it('patches the state when one is picked', async () => {
    const user = userEvent.setup();
    const { patch } = render();

    await user.click(await screen.findByTestId('state-picker'));
    await user.click(within(screen.getByTestId('state-options')).getAllByRole('option')[1]!);

    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0]![1]).toEqual({ state: 'first_pass' });
  });

  it('separates the title from the slug, because only one of them is a move', async () => {
    const user = userEvent.setup();
    const { patch } = render();

    const slug = await screen.findByTestId('node-slug');
    expect(slug).toHaveValue('IconSet');
    await user.clear(slug);
    await user.type(slug, 'Icons{Enter}');

    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0]![1]).toEqual({ slug: 'Icons' });
  });

  it('puts the node’s channel on the node’s page, keyed to the node’s own id', async () => {
    render();
    const channel = await screen.findByTestId('channel');
    expect(channel).toHaveAttribute('data-node-id', NODE.id);
    // A composer, not a placeholder: chat is built.
    expect(await screen.findByTestId('composer-input')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-placeholder')).toBeNull();
  });

  it('treats a stale path as data: it says so and rewrites the URL to the canonical one', async () => {
    render({ viaAlias: true, requestedPath: 'Game.Loadout.IconSet' });

    await waitFor(() => expect(screen.getByTestId('toast')).toHaveTextContent(/has moved to/));
    expect(window.location.hash).toBe(`#/n/${encodeURIComponent(NODE.path)}`);
  });
});
