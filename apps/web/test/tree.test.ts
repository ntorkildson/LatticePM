import { describe, expect, it } from 'vitest';
import type { StateRollup } from '@lattice/schema';
import type { SubtreeEntry } from '@lattice/sdk';
import { sortKeyBetween } from '@lattice/sdk';
import {
  childrenOf,
  describeRollup,
  flattenTree,
  indexUnread,
  rollupSlices,
  sortKeyBounds,
} from '../src/lib/tree.js';

const EMPTY: StateRollup = { open: 0, active: 0, blocked: 0, done: 0, dropped: 0, total: 0 };

function entry(
  id: string,
  options: {
    parentId?: string | null;
    childCount?: number;
    depth?: number;
    sortKey?: string;
    rollup?: Partial<StateRollup>;
  } = {},
): SubtreeEntry {
  return {
    node: {
      id,
      parentId: options.parentId ?? null,
      path: id,
      slug: id,
      title: id,
      kind: 'task',
      workflowId: 'wf',
      state: 'idea',
      stateCategory: 'open',
      progress: null,
      objective: null,
      body: null,
      ext: {},
      assigneeId: null,
      pmId: null,
      sortKey: options.sortKey ?? 'm',
      facetsResolved: {},
      createdBy: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      archivedAt: null,
    },
    depth: options.depth ?? 0,
    childCount: options.childCount ?? 0,
    rollup: { ...EMPTY, ...options.rollup },
  };
}

describe('flattenTree', () => {
  it('emits only what is visible, depth-first', () => {
    const roots = [entry('A', { childCount: 2 }), entry('B')];
    const children = new Map([
      ['A', [entry('A1', { parentId: 'A', childCount: 1 }), entry('A2', { parentId: 'A' })]],
      ['A1', [entry('A1a', { parentId: 'A1' })]],
    ]);

    const collapsed = flattenTree(roots, (id) => children.get(id), new Set());
    expect(collapsed.map((row) => row.entry.node.id)).toEqual(['A', 'B']);

    const oneOpen = flattenTree(roots, (id) => children.get(id), new Set(['A']));
    expect(oneOpen.map((row) => row.entry.node.id)).toEqual(['A', 'A1', 'A2', 'B']);

    const bothOpen = flattenTree(roots, (id) => children.get(id), new Set(['A', 'A1']));
    expect(bothOpen.map((row) => row.entry.node.id)).toEqual(['A', 'A1', 'A1a', 'A2', 'B']);
    expect(bothOpen.map((row) => row.depth)).toEqual([0, 1, 2, 1, 0]);
  });

  it('reports an expanded node whose children have not arrived, rather than hiding it', () => {
    const rows = flattenTree([entry('A', { childCount: 3 })], () => undefined, new Set(['A']));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.expanded).toBe(true);
    expect(rows[0]!.childrenLoaded).toBe(false);
  });

  it('ignores an expansion for a node that cannot have children', () => {
    const rows = flattenTree([entry('A', { childCount: 0 })], () => [entry('X')], new Set(['A']));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.expanded).toBe(false);
  });

  it('points every row at its parent row, for keyboard and drag targeting', () => {
    const children = new Map([['A', [entry('A1', { parentId: 'A' })]]]);
    const rows = flattenTree(
      [entry('A', { childCount: 1 }), entry('B')],
      (id) => children.get(id),
      new Set(['A']),
    );
    expect(rows.map((row) => row.parentRow)).toEqual([-1, 0, -1]);
  });
});

describe('childrenOf', () => {
  it('drops the depth-0 self entry a depth-1 subtree read includes', () => {
    const entries = [
      entry('A', { depth: 0 }),
      entry('A1', { depth: 1 }),
      entry('A2', { depth: 1 }),
    ];
    expect(childrenOf(entries).map((e) => e.node.id)).toEqual(['A1', 'A2']);
  });
});

describe('rollups', () => {
  it('shows only non-empty categories, so a row is not three zeroes wide', () => {
    const slices = rollupSlices({ ...EMPTY, open: 3, done: 1, total: 4 });
    expect(slices.map((slice) => slice.category)).toEqual(['open', 'done']);
    expect(slices.map((slice) => slice.fraction)).toEqual([0.75, 0.25]);
  });

  it('has nothing to draw for a leaf', () => {
    expect(rollupSlices(EMPTY)).toEqual([]);
    expect(describeRollup(EMPTY)).toBe('no descendants');
  });

  it('describes a rollup in the fixed category order', () => {
    expect(describeRollup({ ...EMPTY, active: 2, open: 1, done: 4, total: 7 })).toBe(
      '7 descendants: 1 open · 2 active · 4 done',
    );
  });
});

describe('sortKeyBounds', () => {
  const siblings = [
    entry('a', { sortKey: 'a' }),
    entry('b', { sortKey: 'b' }),
    entry('c', { sortKey: 'c' }),
  ];

  it('gives an open lower bound at the front and an open upper bound at the back', () => {
    expect(sortKeyBounds(siblings, 0, null)).toEqual([null, 'a']);
    expect(sortKeyBounds(siblings, 3, null)).toEqual(['c', null]);
  });

  it('counts the moving node out of the list first', () => {
    // Dragging `a` to sit between b and c: with `a` removed the neighbours are b and c, not a and b.
    expect(sortKeyBounds(siblings, 1, 'a')).toEqual(['b', 'c']);
  });

  it('clamps an index past the end', () => {
    expect(sortKeyBounds(siblings, 99, null)).toEqual(['c', null]);
  });

  it('produces a key that actually orders the way the drop looked', () => {
    const [lower, upper] = sortKeyBounds(siblings, 1, 'c');
    const key = sortKeyBetween(lower, upper);
    const reordered = [
      { id: 'a', key: 'a' },
      { id: 'b', key: 'b' },
      { id: 'c', key },
    ].sort((x, y) => (x.key < y.key ? -1 : 1));
    expect(reordered.map((row) => row.id)).toEqual(['a', 'c', 'b']);
  });
});

/**
 * Unread, arranged for a tree that is mostly collapsed.
 *
 * The case that matters is the one a naive implementation gets wrong: a conversation six levels
 * down a branch nobody has opened produces no tree row at all, so a badge keyed on the node id
 * alone would be invisible exactly when it is most useful.
 */
describe('indexUnread', () => {
  const entries = [
    { channelId: 'hud', path: 'Game.Combat.HUD', unread: 2 },
    { channelId: 'ui', path: 'Game.Inventory.UI', unread: 3 },
    { channelId: 'tech', path: 'Tech', unread: 1 },
  ];

  it('keeps a node’s own unread under its id', () => {
    const index = indexUnread(entries);
    expect(index.own.get('hud')).toBe(2);
    expect(index.own.get('tech')).toBe(1);
  });

  it('credits every strict ancestor, so a collapsed branch still shows there is something below', () => {
    const index = indexUnread(entries);
    expect(index.below.get('Game')).toBe(5);
    expect(index.below.get('Game.Combat')).toBe(2);
    expect(index.below.get('Game.Inventory')).toBe(3);
  });

  it('never credits a node with its own messages — a parent’s channel is only ever its own', () => {
    const index = indexUnread(entries);
    expect(index.below.get('Game.Combat.HUD')).toBeUndefined();
    expect(index.below.get('Tech')).toBeUndefined();
  });

  it('ignores a channel that is caught up', () => {
    const index = indexUnread([{ channelId: 'hud', path: 'Game.Combat.HUD', unread: 0 }]);
    expect(index.own.size).toBe(0);
    expect(index.below.size).toBe(0);
  });
});
