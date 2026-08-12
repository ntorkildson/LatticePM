import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LatticeClient, SubtreeEntry } from '@lattice/sdk';
import type { Node, StateRollup, Workflow } from '@lattice/schema';
import { TreeView } from '../src/components/tree/TreeView.js';
import { fixtureId, renderWithLattice } from './harness.js';

/**
 * The tree, against a stubbed SDK.
 *
 * The SDK is the contract, so this stubs at that seam and nowhere below it: the component's own
 * behaviour — flattening, expansion, the state colour coming out of a *workflow row*, the
 * optimistic insert, the undo that calls `unarchive` — is all real.
 *
 * The workflow fixture is the point of several of these. Its states are named nothing this
 * codebase could have guessed, because if any of them were `active` or `done` a hard-coded
 * fallback would pass the test.
 */

const WORKFLOW: Workflow = {
  id: fixtureId('wf'),
  key: 'audio',
  label: 'Audio',
  enforceTransitions: false,
  plugin: null,
  states: [
    {
      key: 'awaiting_vo',
      label: 'Awaiting VO',
      category: 'open',
      color: '#111111',
      position: 0,
      isInitial: true,
    },
    {
      key: 'mixing',
      label: 'Mixing',
      category: 'active',
      color: '#abcdef',
      position: 1,
      isInitial: false,
    },
  ],
  transitions: [],
};

const EMPTY_ROLLUP: StateRollup = { open: 0, active: 0, blocked: 0, done: 0, dropped: 0, total: 0 };

function node(slug: string, overrides: Partial<Node> = {}): Node {
  return {
    id: fixtureId(slug),
    parentId: null,
    path: slug,
    slug,
    title: slug,
    kind: 'task',
    workflowId: WORKFLOW.id,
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
    createdAt: new Date(0),
    updatedAt: new Date(0),
    archivedAt: null,
    ...overrides,
  };
}

function entry(
  n: Node,
  options: { depth?: number; childCount?: number; rollup?: Partial<StateRollup> } = {},
): SubtreeEntry {
  return {
    node: n,
    depth: options.depth ?? 0,
    childCount: options.childCount ?? 0,
    rollup: { ...EMPTY_ROLLUP, ...options.rollup },
  };
}

interface Stub {
  client: LatticeClient;
  calls: {
    create: ReturnType<typeof vi.fn>;
    patch: ReturnType<typeof vi.fn>;
    archive: ReturnType<typeof vi.fn>;
    unarchive: ReturnType<typeof vi.fn>;
    move: ReturnType<typeof vi.fn>;
  };
}

function stubClient(
  tree: Record<string, SubtreeEntry[]>,
  roots: Node[],
  pending: { nodeId: string; targetPath: string }[] = [],
): Stub {
  const created = node('New', { parentId: fixtureId('Game'), path: 'Game.New', title: 'New' });
  const calls = {
    create: vi.fn().mockResolvedValue({ node: created, channelId: created.id, eventSeq: 2n }),
    patch: vi.fn().mockResolvedValue({ node: node('Game'), eventSeqs: [3n] }),
    archive: vi.fn().mockResolvedValue({ node: node('Game'), archived: 3, eventSeq: 4n }),
    unarchive: vi.fn().mockResolvedValue({ node: node('Game'), restored: 3, eventSeq: 5n }),
    move: vi.fn().mockResolvedValue({
      node: node('Game'),
      fromPath: 'Game',
      toPath: 'Game',
      rewritten: 0,
      eventSeq: 6n,
    }),
  };

  const client = {
    nodes: {
      listRoots: () => Promise.resolve(roots),
      tree: (ref: string, options: { depth?: number }) =>
        Promise.resolve(options.depth === 0 ? (tree[ref]?.slice(0, 1) ?? []) : (tree[ref] ?? [])),
      get: (ref: string) =>
        Promise.resolve({ node: node(String(ref)), viaAlias: false, requestedPath: null }),
      create: calls.create,
      patch: calls.patch,
      archive: calls.archive,
      unarchive: calls.unarchive,
      move: calls.move,
    },
    workflows: { list: () => Promise.resolve([WORKFLOW]) },
    chat: { unread: () => Promise.resolve([]) },
    proposals: { list: () => Promise.resolve(pending) },
    nodeKinds: {
      list: () =>
        Promise.resolve([
          { key: 'task', label: 'Task', plugin: null, extSchema: {}, workflowId: WORKFLOW.id },
        ]),
    },
  } as unknown as LatticeClient;

  return { client, calls };
}

const GAME = node('Game');
const INVENTORY = node('Inventory', {
  parentId: GAME.id,
  path: 'Game.Inventory',
  slug: 'Inventory',
  title: 'Inventory',
  sortKey: 'm',
});
const AUDIO = node('Audio', {
  parentId: GAME.id,
  path: 'Game.Audio',
  slug: 'Audio',
  title: 'Audio',
  sortKey: 'w',
});

function setup(pending: { nodeId: string; targetPath: string }[] = []): Stub {
  const stub = stubClient(
    {
      [GAME.id]: [
        entry(GAME, { depth: 0, childCount: 2, rollup: { open: 2, active: 1, total: 3 } }),
        entry(INVENTORY, { depth: 1 }),
        entry(AUDIO, { depth: 1 }),
      ],
    },
    [GAME],
    pending,
  );
  renderWithLattice(<TreeView includeArchived={false} />, {
    context: { client: stub.client },
  });
  return stub;
}

describe('TreeView', () => {
  /**
   * A proposal is visible outside the node page, on the spine.
   *
   * The badge on a *collapsed* root is the one that matters: most of the tree is shut most of the
   * time, and a decision waiting six levels down that nobody can see is the gate quietly turning
   * into a way to make agents useless.
   */
  it('badges a collapsed branch with the proposals waiting somewhere below it', async () => {
    setup([{ nodeId: AUDIO.id, targetPath: 'Game.Audio' }]);
    const row = await screen.findByTestId('tree-row');

    const below = await within(row).findByTestId('row-proposals-below');
    expect(below).toHaveTextContent('1');
    expect(below).toHaveAttribute('title', expect.stringContaining('below this one'));
    // Not its own: `Game` has nothing waiting on `Game`.
    expect(within(row).queryByTestId('row-proposals')).toBeNull();
  });

  it('moves the badge onto the row it belongs to once the branch is open', async () => {
    const user = userEvent.setup();
    setup([{ nodeId: AUDIO.id, targetPath: 'Game.Audio' }]);
    await screen.findByTestId('tree-row');
    await user.click(screen.getByRole('button', { name: 'Expand' }));

    const rows = await screen.findAllByTestId('tree-row');
    // The parent stops claiming it — the row that has to be decided is on screen now.
    expect(within(rows[0]!).queryByTestId('row-proposals-below')).toBeNull();
    const own = await within(rows[2]!).findByTestId('row-proposals');
    expect(rows[2]!).toHaveAttribute('data-path', 'Game.Audio');
    expect(own).toHaveTextContent('1');
  });

  it('renders roots with the rollup a collapsed branch reports', async () => {
    setup();
    const row = await screen.findByTestId('tree-row');
    expect(row).toHaveAttribute('data-path', 'Game');

    const rollup = within(row).getByTestId('rollup');
    expect(rollup).toHaveAttribute('data-total', '3');
    expect(rollup).toHaveAccessibleName('3 descendants: 2 open · 1 active');
  });

  it('takes the state colour from the node’s workflow row, not from a table in the client', async () => {
    setup();
    const dot = await screen.findByTestId('state-dot');
    await waitFor(() => expect(dot).toHaveStyle({ backgroundColor: '#abcdef' }));
    expect(dot).toHaveAttribute('data-state', 'mixing');
    // The tooltip carries the workflow's own label, which no code here could have invented.
    expect(dot).toHaveAttribute('title', 'Mixing (active)');
  });

  it('expands a branch and loads that level only', async () => {
    const user = userEvent.setup();
    setup();
    await screen.findByTestId('tree-row');

    await user.click(screen.getByRole('button', { name: 'Expand' }));
    const rows = await screen.findAllByTestId('tree-row');
    expect(rows.map((row) => row.dataset.path)).toEqual(['Game', 'Game.Inventory', 'Game.Audio']);
    // The expanded parent stops showing a rollup: its children are on screen instead.
    expect(within(rows[0]!).queryByTestId('rollup')).toBeNull();
  });

  it('creates a child optimistically and sends an idempotency key', async () => {
    const user = userEvent.setup();
    const stub = setup();
    const row = await screen.findByTestId('tree-row');

    await user.click(within(row).getByRole('button', { name: 'Add child' }));
    await user.type(screen.getByLabelText('New node title'), 'Loadout');
    await user.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(stub.calls.create).toHaveBeenCalled());
    const [input, options] = stub.calls.create.mock.calls[0]!;
    expect(input).toMatchObject({ title: 'Loadout', kind: 'task', parent: { id: GAME.id } });
    expect(String(options.idempotencyKey)).toMatch(/^web-create-/);
  });

  it('renames in place, patching the title', async () => {
    const user = userEvent.setup();
    const stub = setup();
    const row = await screen.findByTestId('tree-row');

    await user.click(within(row).getByRole('button', { name: 'Rename' }));
    const input = screen.getByLabelText('Rename node');
    await user.clear(input);
    await user.type(input, 'Game systems{Enter}');

    await waitFor(() => expect(stub.calls.patch).toHaveBeenCalled());
    expect(stub.calls.patch.mock.calls[0]![1]).toEqual({ title: 'Game systems' });
  });

  it('archives with an undo that calls unarchive, rather than a confirmation dialog', async () => {
    const user = userEvent.setup();
    const stub = setup();
    const row = await screen.findByTestId('tree-row');

    await user.click(within(row).getByRole('button', { name: 'Archive' }));

    const toast = await screen.findByTestId('toast');
    expect(toast).toHaveTextContent('Archived Game and 2 below it');

    await user.click(within(toast).getByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(stub.calls.unarchive).toHaveBeenCalledWith(GAME.id, expect.anything()),
    );
  });

  it('drops between two rows as a reorder, with a key computed from the neighbours', async () => {
    const user = userEvent.setup();
    const stub = setup();
    await screen.findByTestId('tree-row');
    await user.click(screen.getByRole('button', { name: 'Expand' }));

    const rows = await screen.findAllByTestId('tree-row');
    const target = rows[1]!;
    // jsdom has no layout, so the drop zone's geometry has to be supplied.
    target.getBoundingClientRect = () => ({ top: 0, height: 26, bottom: 26 }) as DOMRect;

    // Drag the second child above the first. Dragging the *parent* onto its own descendant is
    // refused before the request, which is a different behaviour and a different test.
    const dataTransfer = makeDataTransfer(AUDIO.id);
    fireDrag(target, 'dragover', dataTransfer, 2);
    fireDrag(target, 'drop', dataTransfer, 2);

    await waitFor(() => expect(stub.calls.move).toHaveBeenCalled());
    const [, input] = stub.calls.move.mock.calls[0]!;
    expect(input.sortKey).toBeTypeOf('string');
    // Dropped above the only sibling, so the new key must sort before it.
    expect(input.sortKey < INVENTORY.sortKey).toBe(true);
    // Same parent, so it is a reorder and not a reparent.
    expect(input.newParent).toBeUndefined();
  });
});

function makeDataTransfer(nodeId: string): DataTransfer {
  const store = new Map([['text/lattice-node', nodeId]]);
  return {
    types: [...store.keys()],
    getData: (type: string) => store.get(type) ?? '',
    setData: (type: string, value: string) => store.set(type, value),
    dropEffect: 'move',
    effectAllowed: 'move',
  } as unknown as DataTransfer;
}

function fireDrag(
  element: HTMLElement,
  type: 'dragover' | 'drop',
  dataTransfer: DataTransfer,
  clientY: number,
): void {
  const event = new Event(type, { bubbles: true, cancelable: true }) as Event & {
    dataTransfer?: DataTransfer;
    clientY?: number;
  };
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  Object.defineProperty(event, 'clientY', { value: clientY });
  element.dispatchEvent(event);
}
