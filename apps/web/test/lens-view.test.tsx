import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LatticeClient } from '@lattice/sdk';
import type {
  Lens,
  LensEdgeRef,
  LensEvaluation,
  LensRow,
  Node,
  Proposal,
  StateRollup,
  Workflow,
} from '@lattice/schema';
import { NodePage } from '../src/components/node/NodePage.js';
import { PinnedLenses } from '../src/components/lens/PinnedLenses.js';
import { fixtureId, renderWithLattice } from './harness.js';

/**
 * The lens view, against a stubbed SDK.
 *
 * The fixture is the argument. Its rows sit in FOUR different branches on TWO different
 * workflows, with two different words for `done`, because that is the situation the whole
 * mechanism exists for and it is the one a fixture with three tasks under one parent would let
 * pass. Nothing in these tests names a state key: every assertion about how much is stuck goes
 * through `state_category`, which is the only vocabulary those four branches share.
 *
 * `evaluate` is stubbed as a single call and asserted to BE a single call. A lens result carries
 * its own edges precisely so a fifty-row answer is not fifty-one requests, and a regression there
 * would be invisible in the rendering and fatal in a studio tree.
 */

const ENGINEERING: Workflow = {
  id: fixtureId('wf-eng'),
  key: 'engineering',
  label: 'Engineering',
  enforceTransitions: false,
  plugin: null,
  states: [
    {
      key: 'in_review',
      label: 'In review',
      category: 'active',
      color: '#3b82f6',
      position: 0,
      isInitial: true,
    },
    {
      key: 'waiting_on_art',
      label: 'Waiting on art',
      category: 'blocked',
      color: '#f97316',
      position: 1,
      isInitial: false,
    },
    {
      key: 'landed',
      label: 'Landed',
      category: 'done',
      color: '#22c55e',
      position: 2,
      isInitial: false,
    },
  ],
  transitions: [],
};

const ART: Workflow = {
  id: fixtureId('wf-art'),
  key: 'art-asset',
  label: 'Art asset',
  enforceTransitions: false,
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
      key: 'approved',
      label: 'Approved',
      category: 'done',
      color: '#16a34a',
      position: 1,
      isInitial: false,
    },
  ],
  transitions: [],
};

function node(path: string, overrides: Partial<Node> = {}): Node {
  return {
    id: fixtureId(path),
    parentId: null,
    path,
    slug: path.split('.').at(-1)!,
    title: path.split('.').at(-1)!,
    kind: 'task',
    workflowId: ENGINEERING.id,
    state: 'in_review',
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
    ...overrides,
  };
}

const LENS_NODE: Node = node('Lens.UI', {
  kind: 'lens',
  title: 'UI, everywhere',
  workflowId: ENGINEERING.id,
});

function rollup(partial: Partial<StateRollup>): StateRollup {
  const full = { open: 0, active: 0, blocked: 0, done: 0, dropped: 0, ...partial };
  return { ...full, total: full.open + full.active + full.blocked + full.done + full.dropped };
}

const BLOCKING_EDGE: LensEdgeRef = {
  edgeId: fixtureId('edge-1'),
  kind: 'blocks',
  direction: 'in',
  nodeId: fixtureId('Art.HUD.Icons'),
  path: 'Art.HUD.Icons',
  title: 'Icons',
  state: 'blockout',
  stateCategory: 'active',
  note: null,
};

const IMPLEMENTS_EDGE: LensEdgeRef = {
  edgeId: fixtureId('edge-2'),
  kind: 'implements',
  direction: 'out',
  nodeId: fixtureId('Design.Inventory.Spec'),
  path: 'Design.Inventory.Spec',
  title: 'Inventory spec',
  state: 'landed',
  stateCategory: 'done',
  note: null,
};

/** Four branches, two workflows, two words for `done`, one blocked. */
function rows(): LensRow[] {
  return [
    {
      node: node('Design.Inventory.UI', { title: 'Inventory UI' }),
      assignee: 'dana',
      pm: null,
      groups: ['eng'],
      edges: [IMPLEMENTS_EDGE],
    },
    {
      node: node('Art.HUD.Icons', {
        title: 'HUD icons',
        workflowId: ART.id,
        state: 'approved',
        stateCategory: 'done',
      }),
      assignee: null,
      pm: null,
      groups: ['art'],
      edges: [],
    },
    {
      node: node('Engineering.Frontend.Grid', {
        title: 'Grid widget',
        state: 'waiting_on_art',
        stateCategory: 'blocked',
      }),
      assignee: null,
      pm: null,
      groups: ['eng', 'art'],
      edges: [BLOCKING_EDGE, IMPLEMENTS_EDGE],
    },
    {
      node: node('Tools.Editor.Panels', { title: 'Editor panels', state: 'landed' }),
      assignee: null,
      pm: null,
      groups: [],
      edges: [],
    },
  ];
}

function evaluation(overrides: Partial<LensEvaluation> = {}): LensEvaluation {
  return {
    lens: null,
    query: 'facet:discipline=ui -kind:lens',
    groupBy: null,
    rows: rows(),
    rollup: rollup({ active: 1, blocked: 1, done: 2 }),
    groups: null,
    unsupported: [],
    nextCursor: null,
    hasMore: false,
    ...overrides,
  };
}

const LENS: Lens = {
  node: LENS_NODE,
  query: 'facet:discipline=ui',
  groupBy: null,
  pinned: true,
};

interface Stubs {
  client: LatticeClient;
  evaluate: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
}

function stub(
  overrides: {
    lens?: Partial<Lens>;
    evaluation?: Partial<LensEvaluation>;
    lenses?: Lens[];
    proposals?: Proposal[];
  } = {},
): Stubs {
  const lens: Lens = { ...LENS, ...overrides.lens };
  const evaluate = vi.fn().mockResolvedValue(evaluation(overrides.evaluation));
  const update = vi
    .fn()
    .mockImplementation((_ref: string, input: Record<string, unknown>) =>
      Promise.resolve({ lens: { ...lens, ...input }, eventSeq: 2n }),
    );
  const create = vi.fn();

  const client = {
    nodes: {
      get: () => Promise.resolve({ node: lens.node, viaAlias: false, requestedPath: null }),
      patch: vi.fn(),
    },
    lenses: {
      get: () => Promise.resolve(lens),
      list: () => Promise.resolve(overrides.lenses ?? [lens]),
      evaluate,
      update,
      create,
    },
    workflows: { list: () => Promise.resolve([ENGINEERING, ART]) },
    edges: { listForNode: () => Promise.resolve([]) },
    facets: {
      list: () => Promise.resolve([]),
      vocabulary: () =>
        Promise.resolve([
          { key: 'discipline', valueType: 'enum', multi: true, inheritable: true, values: [] },
        ]),
    },
    events: { list: () => Promise.resolve({ events: [], nextCursor: null }) },
    principals: { list: () => Promise.resolve([]) },
    proposals: { list: () => Promise.resolve(overrides.proposals ?? []) },
    chat: {
      messages: () => Promise.resolve({ messages: [], nextCursor: null, hasMore: false }),
      decisions: () => Promise.resolve({ decisions: [], nextCursor: null, hasMore: false }),
      inboundReferences: () =>
        Promise.resolve({ references: [], nextCursor: null, hasMore: false }),
      unread: () => Promise.resolve([]),
    },
  } as unknown as LatticeClient;

  return { client, evaluate, update, create };
}

/** A lens node opened with no view in the hash — which is what a link to a lens produces. */
function render(overrides?: Parameters<typeof stub>[0]): Stubs {
  const stubs = stub(overrides);
  renderWithLattice(
    <NodePage nodeRef={LENS_NODE.path} view={undefined} highlightMessageId={null} />,
    { context: { client: stubs.client } },
  );
  return stubs;
}

describe('the lens view', () => {
  it('is what a lens node opens on, with no view in the hash', async () => {
    render();
    expect(await screen.findByTestId('lens-view')).toBeInTheDocument();
    // The conversation is still one click away, and it has to name itself in the URL because for
    // a lens the empty view means the results.
    expect(screen.getByTestId('lens-face-channel')).toHaveAttribute('href', '#/n/Lens.UI/channel');
  });

  it('shows the conversation instead when the hash asks for it', async () => {
    const stubs = stub();
    renderWithLattice(
      <NodePage nodeRef={LENS_NODE.path} view="channel" highlightMessageId={null} />,
      { context: { client: stubs.client } },
    );
    expect(await screen.findByTestId('channel')).toBeInTheDocument();
    expect(screen.queryByTestId('lens-view')).not.toBeInTheDocument();
  });

  /**
   * A lens is a node, so an agent's `DELETE /lenses/:ref` is gated into a proposal on it (§8.5).
   *
   * The panel used to be drawn on the conversation face only — and a lens opens on its results, so
   * the one thing on the page waiting for a decision sat on the one face nobody had a reason to
   * open. Both faces draw it now, and it still renders nothing when nothing is pending.
   */
  it('draws a pending proposal above the results, not only on the conversation face', async () => {
    const pending: Proposal = {
      id: fixtureId('prop'),
      nodeId: LENS_NODE.id,
      operation: 'deleteLens',
      params: { lens: { id: LENS_NODE.id } },
      status: 'pending',
      proposedBy: fixtureId('mcp-agent'),
      createdAt: new Date('2026-08-10T09:00:00Z'),
      targetPath: LENS_NODE.path,
      targetArchived: false,
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
      appliedAt: null,
      result: null,
      error: null,
      messageId: null,
      summary: 'delete the lens ‘Lens.UI’',
    };

    render({ proposals: [pending] });

    const panel = await screen.findByTestId('proposal-panel');
    expect(panel).toHaveTextContent('delete the lens ‘Lens.UI’');
    // Above the results, and the results are still there — this is an addition to the face, not a
    // replacement for it.
    expect(screen.getByTestId('lens-view')).toBeInTheDocument();
  });

  it('costs a lens with nothing pending no chrome at all', async () => {
    render();
    expect(await screen.findByTestId('lens-view')).toBeInTheDocument();
    expect(screen.queryByTestId('proposal-panel')).not.toBeInTheDocument();
  });

  it('counts the whole match set by category, and draws blocked even at zero', async () => {
    render({ evaluation: { rollup: rollup({ active: 4, done: 8 }) } });

    const summary = await screen.findByTestId('lens-rollup');
    expect(summary).toHaveAttribute('data-total', '12');
    expect(summary).toHaveAttribute('data-blocked', '0');

    const counts = within(summary).getAllByTestId('rollup-count');
    // `open` and `dropped` are zero and are omitted; `blocked` is zero and is NOT, because "is
    // anything stuck" is the question this view is opened to answer.
    expect(counts.map((count) => count.getAttribute('data-category'))).toEqual([
      'active',
      'blocked',
      'done',
    ]);
    expect(counts[1]).toHaveTextContent('0blocked');
  });

  it('lists every match with the branch it came from, linked by id', async () => {
    render();

    const results = await screen.findAllByTestId('lens-row');
    expect(results.map((row) => row.getAttribute('data-path'))).toEqual([
      'Design.Inventory.UI',
      'Art.HUD.Icons',
      'Engineering.Frontend.Grid',
      'Tools.Editor.Panels',
    ]);
    // The path is rendered, not merely carried: seeing the same concern in four branches is the
    // entire value of the view.
    expect(results[1]).toHaveTextContent('Art.HUD.Icons');
    // By id, so a rename anywhere else in the tree does not break the row under the cursor.
    expect(results[0]).toHaveAttribute('href', `#/n/${fixtureId('Design.Inventory.UI')}`);
  });

  it('reads a row’s state through its own workflow, across two of them at once', async () => {
    render();
    const results = await screen.findAllByTestId('lens-row');
    // `landed` and `approved` are two studios' words for done; both are rendered as their own
    // workflow's label and neither is normalised away.
    expect(results[1]).toHaveTextContent('Approved');
    expect(results[2]).toHaveTextContent('Waiting on art');
    expect(results[2]).toHaveAttribute('data-category', 'blocked');
  });

  it('shows each row’s typed edges with their direction, without a second request', async () => {
    const stubs = render();

    const results = await screen.findAllByTestId('lens-row');
    const chips = within(results[2]!).getAllByTestId('lens-edge-chip');
    expect(chips.map((chip) => chip.getAttribute('data-kind'))).toEqual(['blocks', 'implements']);
    expect(chips[0]).toHaveAttribute('data-direction', 'in');
    expect(chips[0]).toHaveTextContent('← blocks');
    expect(chips[1]).toHaveTextContent('→ implements');

    // One evaluate call for the whole page, and no per-row edge read anywhere.
    expect(stubs.evaluate).toHaveBeenCalledTimes(1);
  });

  it('renders groups biggest-first with their own rollups, and says why the totals overlap', async () => {
    render({
      lens: { groupBy: { kind: 'facet', key: 'discipline' } },
      evaluation: {
        groupBy: { kind: 'facet', key: 'discipline' },
        groups: [
          { key: 'eng', label: 'eng', rollup: rollup({ active: 1, blocked: 1 }) },
          { key: 'art', label: 'art', rollup: rollup({ blocked: 1, done: 1 }) },
          { key: '', label: '(none)', rollup: rollup({ done: 1 }) },
        ],
      },
    });

    const headings = await screen.findAllByTestId('lens-group');
    expect(headings.map((heading) => heading.getAttribute('data-group'))).toEqual([
      'eng',
      'art',
      '',
    ]);
    // `key: ''` is a group, not an omission, and it is labelled the same everywhere.
    expect(headings[2]).toHaveTextContent('(none)');
    expect(within(headings[0]!).getByTestId('lens-group-rollup')).toHaveAttribute(
      'data-total',
      '2',
    );

    // A row belongs to every group it carries, so `Grid` is under both — and the view says out
    // loud that this is why the group totals exceed the row count.
    const rendered = screen.getAllByTestId('lens-row');
    const gridRows = rendered.filter(
      (row) => row.getAttribute('data-path') === 'Engineering.Frontend.Grid',
    );
    expect(gridRows).toHaveLength(2);
    expect(screen.getByText(/appears under each/)).toBeInTheDocument();
  });

  it('keeps a group whose rows are all on a later page, rather than reading as zero', async () => {
    render({
      lens: { groupBy: { kind: 'state' } },
      evaluation: {
        groupBy: { kind: 'state' },
        groups: [{ key: 'shipped', label: 'shipped', rollup: rollup({ done: 40 }) }],
        rows: [],
        hasMore: true,
      },
    });

    const heading = await screen.findByTestId('lens-group');
    expect(heading).toHaveTextContent('shipped');
    expect(heading).toHaveTextContent('none on this page');
  });

  it('says a clause was not applied instead of presenting the rows as the answer', async () => {
    render({ evaluation: { unsupported: ['/FX_[A-Z]+/'] } });

    const note = await screen.findByTestId('lens-unsupported');
    expect(note).toHaveTextContent('/FX_[A-Z]+/');
    expect(note).toHaveTextContent('NOT applied');
    expect(note).toHaveTextContent('superset');
  });

  it('shows the query that actually ran, expansions and all', async () => {
    render({ evaluation: { query: 'facet:discipline=ui is:blocked -kind:lens' } });
    expect(
      await screen.findByText(/ran: facet:discipline=ui is:blocked -kind:lens/),
    ).toBeInTheDocument();
  });

  it('underlines a malformed term in place and keeps the results on screen', async () => {
    const user = userEvent.setup();
    render();

    const input = await screen.findByTestId('lens-query-input');
    await user.clear(input);
    await user.type(input, 'in:Game..Audio');

    expect(await screen.findByTestId('parse-error')).toBeInTheDocument();
    expect(screen.getAllByTestId('lens-row').length).toBeGreaterThan(0);
  });

  it('saves the query on Enter, and only then', async () => {
    const user = userEvent.setup();
    const stubs = render();

    const input = await screen.findByTestId('lens-query-input');
    await user.clear(input);
    await user.type(input, 'is:blocked facet:discipline=ui');
    // Typing alone writes nothing: a lens edit is an event, and a channel full of `lens.updated`
    // from somebody typing would be worse than useless.
    expect(stubs.update).not.toHaveBeenCalled();
    expect(screen.getByTestId('lens-draft-state')).toHaveTextContent('unsaved');

    await user.keyboard('{Enter}');
    await waitFor(() => expect(stubs.update).toHaveBeenCalledTimes(1));
    expect(stubs.update.mock.calls[0]?.[1]).toEqual({ query: 'is:blocked facet:discipline=ui' });
  });

  it('reverts a draft on Escape', async () => {
    const user = userEvent.setup();
    const stubs = render();

    const input = await screen.findByTestId('lens-query-input');
    await user.clear(input);
    await user.type(input, 'nonsense');
    await user.keyboard('{Escape}');

    expect(input).toHaveValue(LENS.query);
    expect(stubs.update).not.toHaveBeenCalled();
  });

  it('builds the grouping picker from the grammar and the registry, and patches the expression', async () => {
    const user = userEvent.setup();
    const stubs = render();

    const picker = await screen.findByTestId('lens-group-by');
    // The facet keys arrive from the registry a moment after the picker mounts.
    await waitFor(() =>
      expect(within(picker).getByRole('option', { name: /discipline/ })).toBeInTheDocument(),
    );
    const options = within(picker).getAllByRole('option');
    expect(options.map((option) => option.getAttribute('value'))).toEqual([
      '',
      'state',
      // The registry's keys, not a guess.
      'facet:discipline',
      ...Array.from({ length: 8 }, (_, index) => `path:${index + 1}`),
    ]);

    await user.selectOptions(picker, 'path:2');
    await waitFor(() => expect(stubs.update).toHaveBeenCalledTimes(1));
    expect(stubs.update.mock.calls[0]?.[1]).toEqual({ groupBy: 'path:2' });
  });

  it('clears the grouping with null rather than by omitting it', async () => {
    const user = userEvent.setup();
    const stubs = render({ lens: { groupBy: { kind: 'state' } } });

    await user.selectOptions(await screen.findByTestId('lens-group-by'), '');
    await waitFor(() => expect(stubs.update).toHaveBeenCalledTimes(1));
    expect(stubs.update.mock.calls[0]?.[1]).toEqual({ groupBy: null });
  });

  it('toggles the pin', async () => {
    const user = userEvent.setup();
    const stubs = render({ lens: { pinned: false } });

    await user.click(await screen.findByTestId('lens-pinned'));
    await waitFor(() => expect(stubs.update).toHaveBeenCalledTimes(1));
    expect(stubs.update.mock.calls[0]?.[1]).toEqual({ pinned: true });
  });

  it('answers an empty result set rather than looking broken', async () => {
    render({ evaluation: { rows: [], rollup: rollup({}) } });
    expect(await screen.findByTestId('lens-empty')).toHaveTextContent('That is an answer');
  });
});

describe('pinned lenses', () => {
  it('lists the pinned ones above the tree, linked to their results', async () => {
    const stubs = stub();
    renderWithLattice(<PinnedLenses selectedNodeId={null} />, {
      context: { client: stubs.client },
    });

    const link = await screen.findByTestId('pinned-lens');
    expect(link).toHaveTextContent('UI, everywhere');
    // No view in the href, which for a lens resolves to its results.
    expect(link).toHaveAttribute('href', `#/n/${LENS_NODE.id}`);
  });

  it('renders nothing at all when nothing is pinned', async () => {
    const stubs = stub({ lenses: [] });
    const { container } = renderWithLattice(<PinnedLenses selectedNodeId={null} />, {
      context: { client: stubs.client },
    });

    await waitFor(() =>
      expect(container.querySelector('[data-testid="pinned-lenses"]')).toBeNull(),
    );
  });
});
