import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LatticeApiError, type LatticeClient } from '@lattice/sdk';
import type { Node, Proposal, ResolvedFacet, Workflow } from '@lattice/schema';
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

/** An agent, in the directory, selectable as an owner or a PM. That is the point of M3. */
const AGENT_PM = {
  id: fixtureId('inv-pm'),
  kind: 'agent' as const,
  handle: 'inv-pm',
  displayName: 'Inventory PM',
  role: 'member' as const,
  createdAt: new Date(0),
  disabledAt: null,
};

function stub(
  overrides: {
    viaAlias?: boolean;
    requestedPath?: string | null;
    node?: Partial<Node>;
    patch?: ReturnType<typeof vi.fn>;
    proposals?: Proposal[];
    facets?: ResolvedFacet[];
  } = {},
): {
  client: LatticeClient;
  patch: ReturnType<typeof vi.fn>;
} {
  const node = { ...NODE, ...overrides.node };
  const patch = overrides.patch ?? vi.fn().mockResolvedValue({ node, eventSeqs: [1n] });
  const client = {
    nodes: {
      get: () =>
        Promise.resolve({
          node,
          viaAlias: overrides.viaAlias ?? false,
          requestedPath: overrides.requestedPath ?? null,
        }),
      patch,
    },
    workflows: { list: () => Promise.resolve([ART]) },
    edges: { listForNode: () => Promise.resolve([]) },
    facets: {
      list: () => Promise.resolve(overrides.facets ?? []),
      vocabulary: () => Promise.resolve([]),
    },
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
          AGENT_PM,
        ]),
    },
    // Nothing is waiting on this node in most of these tests; the panel's own behaviour is
    // proved in `proposal-panel.test.tsx`.
    proposals: { list: () => Promise.resolve(overrides.proposals ?? []) },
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

  it('offers a PM beside the owner, and both accept an agent', async () => {
    render();

    const pm = (await screen.findByTestId('pm-picker')) as HTMLSelectElement;
    const assignee = screen.getByTestId('assignee-picker') as HTMLSelectElement;

    for (const picker of [pm, assignee]) {
      await waitFor(() => expect(within(picker).getAllByRole('option').length).toBe(3));
      const options = within(picker).getAllByRole('option');
      expect(options.map((option) => option.textContent)).toEqual([
        'unassigned',
        'Dana (dana)',
        // The kind travels in the option's own text, not only in its group: a closed select shows
        // one line, and "who is in charge here" must not become ambiguous when it is shut.
        'Inventory PM (inv-pm) · agent',
      ]);
      // Grouped, so the list reads as people first and agents after them.
      expect(
        [...picker.querySelectorAll('optgroup')].map((group) => group.getAttribute('label')),
      ).toEqual(['people', 'agents']);
    }
  });

  it('sets the PM to an agent, and asks for `pmId` rather than an assignment', async () => {
    const user = userEvent.setup();
    const { patch } = render();

    const pm = await screen.findByTestId('pm-picker');
    await waitFor(() => expect(within(pm).getAllByRole('option').length).toBe(3));
    await user.selectOptions(pm, fixtureId('inv-pm'));

    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0]![1]).toEqual({ pmId: fixtureId('inv-pm') });
  });

  it('clears the PM back to nobody', async () => {
    const user = userEvent.setup();
    const { patch } = render({ node: { pmId: fixtureId('inv-pm') } });

    const pm = (await screen.findByTestId('pm-picker')) as HTMLSelectElement;
    await waitFor(() => expect(pm.value).toBe(fixtureId('inv-pm')));
    await user.selectOptions(pm, '');

    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0]![1]).toEqual({ pmId: null });
  });

  it('puts a refused assignment back and shows the server’s reason, rather than looking broken', async () => {
    const user = userEvent.setup();
    // What a contractor without a grant gets: `assign` is a distinct verb and this is the 403.
    const patch = vi.fn().mockRejectedValue(
      new LatticeApiError({
        status: 403,
        code: 'forbidden',
        message:
          "assign denied: dana is a contractor with no path grants, so assign on 'Game.Inventory.IconSet' is not permitted",
        method: 'PATCH',
        url: '/nodes/x',
      }),
    );
    render({ patch });

    const pm = (await screen.findByTestId('pm-picker')) as HTMLSelectElement;
    await waitFor(() => expect(within(pm).getAllByRole('option').length).toBe(3));
    await user.selectOptions(pm, fixtureId('inv-pm'));

    // The server's own sentence, which names the role, the verb and the node.
    await waitFor(() => expect(screen.getByTestId('toast')).toHaveTextContent(/assign denied/));
    // And the optimistic value is rolled back, so the picker is not asserting something the
    // server refused.
    await waitFor(() => expect(pm.value).toBe(''));
  });

  it('puts what an agent is waiting on above the record, and nothing there when nothing is', async () => {
    render();
    await screen.findByTestId('node-page');
    // The ordinary node page is unchanged: no empty panel, no "no proposals" line.
    await waitFor(() => expect(screen.queryByTestId('proposal-panel')).toBeNull());
  });

  it('shows a pending proposal on the node page itself', async () => {
    render({
      proposals: [
        {
          id: fixtureId('prop'),
          nodeId: NODE.id,
          operation: 'archiveNode',
          params: {},
          status: 'pending',
          proposedBy: fixtureId('inv-pm'),
          createdAt: new Date('2026-01-02T00:00:00Z'),
          targetPath: NODE.path,
          targetArchived: false,
          decidedBy: null,
          decidedAt: null,
          decisionNote: null,
          appliedAt: null,
          result: null,
          error: null,
          messageId: null,
          summary: "archive 'Game.Inventory.IconSet' and everything beneath it",
        },
      ],
    });

    const panel = await screen.findByTestId('proposal-panel');
    expect(panel).toHaveTextContent("archive 'Game.Inventory.IconSet' and everything beneath it");
    expect(within(panel).getByTestId('proposal-approve')).toBeInTheDocument();
  });

  it('treats a stale path as data: it says so and rewrites the URL to the canonical one', async () => {
    render({ viaAlias: true, requestedPath: 'Game.Loadout.IconSet' });

    await waitFor(() => expect(screen.getByTestId('toast')).toHaveTextContent(/has moved to/));
    expect(window.location.hash).toBe(`#/n/${encodeURIComponent(NODE.path)}`);
  });
});

/**
 * The facet panel after inheritance (§12, migration 0007).
 *
 * One claim, and it is about affordances rather than rendering: an inherited chip must not offer
 * a remove button. There is no row on this node to delete — the value lives on an ancestor — so
 * an × there either does nothing or, if somebody later "fixes" it by passing the ancestor's id,
 * quietly untags an entire subtree from a panel that says it is about one node.
 */
describe('FacetPanel', () => {
  const facet = (over: Partial<ResolvedFacet>): ResolvedFacet => ({
    nodeId: NODE.id,
    key: 'discipline',
    value: 'art',
    negated: false,
    origin: 'authored',
    source: null,
    setBy: null,
    setAt: new Date(0),
    ...over,
  });

  it('shows authored, inherited, and negated values, and only offers × on the node’s own', async () => {
    render({
      facets: [
        facet({ key: 'discipline', value: 'art', origin: 'authored' }),
        facet({
          key: 'platform',
          value: 'pc',
          origin: 'inherited',
          source: { id: fixtureId('game'), path: 'Game', title: 'Game' },
        }),
        facet({ key: 'system', value: 'ui', origin: 'negated', negated: true }),
      ],
    });

    const chips = await screen.findAllByTestId('facet-chip');
    expect(chips.map((chip) => chip.getAttribute('data-origin'))).toEqual([
      'authored',
      'inherited',
      'negated',
    ]);

    // Authored and negated are this node's own assertions, so both are removable.
    expect(screen.getByLabelText('Remove discipline:art')).toBeInTheDocument();
    expect(screen.getByLabelText('Remove system:ui')).toBeInTheDocument();
    // The inherited one is not, and instead links to where the decision was actually made.
    expect(screen.queryByLabelText('Remove platform:pc')).toBeNull();
    expect(within(chips[1]!).getByRole('link')).toHaveAttribute('href', '#/n/' + fixtureId('game'));
  });

  it('says nothing is set here AND nothing is inherited, which are different claims', async () => {
    render({ facets: [] });
    expect(
      await screen.findByText(/nothing set here, and nothing inherited from an ancestor/i),
    ).toBeInTheDocument();
  });
});
