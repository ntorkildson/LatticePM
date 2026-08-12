import type { StateCategory, StateRollup } from '@lattice/schema';
import type { SubtreeEntry } from '@lattice/sdk';

/**
 * Turning a tree into a list.
 *
 * The tree can be tens of thousands of nodes, so it is virtualised, and a virtualiser wants a
 * flat array with a stable index. This is the function that produces it: given the roots, a
 * lookup for any node's loaded children, and the set of expanded ids, it walks depth-first and
 * emits one row per visible node.
 *
 * It is deliberately pure and synchronous. Loading is somebody else's problem — an expanded node
 * whose children have not arrived yet emits `childrenLoaded: false`, and the caller renders a
 * placeholder row rather than blocking the whole list on one fetch.
 */

export interface TreeRow {
  entry: SubtreeEntry;
  /** Depth in the rendered outline, not `entry.depth` — a subtree query resets that per call. */
  depth: number;
  expanded: boolean;
  hasChildren: boolean;
  childrenLoaded: boolean;
  /** Index of the parent row in the same array, or -1 for a root. Used for drag targeting. */
  parentRow: number;
}

export type ChildrenLookup = (nodeId: string) => readonly SubtreeEntry[] | undefined;

export function flattenTree(
  roots: readonly SubtreeEntry[],
  getChildren: ChildrenLookup,
  expanded: ReadonlySet<string>,
): TreeRow[] {
  const rows: TreeRow[] = [];

  const walk = (entries: readonly SubtreeEntry[], depth: number, parentRow: number): void => {
    for (const entry of entries) {
      const id = entry.node.id;
      const hasChildren = entry.childCount > 0;
      const isExpanded = hasChildren && expanded.has(id);
      const children = isExpanded ? getChildren(id) : undefined;
      const index = rows.length;
      rows.push({
        entry,
        depth,
        expanded: isExpanded,
        hasChildren,
        childrenLoaded: !isExpanded || children !== undefined,
        parentRow,
      });
      if (isExpanded && children !== undefined) walk(children, depth + 1, index);
    }
  };

  walk(roots, 0, -1);
  return rows;
}

/**
 * The `getSubtree` rollup, minus the node's own row.
 *
 * `tree(ref, { depth: 1 })` returns the node at depth 0 and its children at depth 1. The depth-0
 * entry's rollup already excludes itself (see `subtreeNodeSchema`), so the children are simply
 * everything at depth 1.
 */
export function childrenOf(entries: readonly SubtreeEntry[]): SubtreeEntry[] {
  return entries.filter((entry) => entry.depth === 1);
}

export function selfOf(entries: readonly SubtreeEntry[]): SubtreeEntry | undefined {
  return entries.find((entry) => entry.depth === 0);
}

/** The five fixed categories, in the order a rollup bar reads left to right. */
export const ROLLUP_ORDER: readonly StateCategory[] = [
  'open',
  'active',
  'blocked',
  'done',
  'dropped',
];

/**
 * The colour of a category, for the rollup bar only.
 *
 * A *state's* colour comes from its workflow row and is never guessed — see `stateColor`. These
 * five are different: the categories are the one fixed vocabulary in the system, a rollup spans
 * every workflow in a subtree at once, and so no single workflow's palette can speak for it.
 */
export const CATEGORY_COLORS: Record<StateCategory, string> = {
  open: '#64748b',
  active: '#3b82f6',
  blocked: '#f97316',
  done: '#22c55e',
  dropped: '#4b5563',
};

export interface RollupSlice {
  category: StateCategory;
  count: number;
  fraction: number;
  color: string;
}

/** Non-empty slices only: a legend with three zeroes in it is noise on every row. */
export function rollupSlices(rollup: StateRollup): RollupSlice[] {
  const total = rollup.total;
  if (total === 0) return [];
  return ROLLUP_ORDER.filter((category) => rollup[category] > 0).map((category) => ({
    category,
    count: rollup[category],
    fraction: rollup[category] / total,
    color: CATEGORY_COLORS[category],
  }));
}

/** `12 open · 3 active · 1 blocked` — the tooltip and the screen-reader text for a rollup bar. */
export function describeRollup(rollup: StateRollup): string {
  const parts = ROLLUP_ORDER.filter((category) => rollup[category] > 0).map(
    (category) => `${rollup[category]} ${category}`,
  );
  if (parts.length === 0) return 'no descendants';
  return `${rollup.total} descendants: ${parts.join(' · ')}`;
}

/**
 * Unread, arranged for a tree that is mostly collapsed.
 *
 * `GET /unread` answers per channel, and a channel is a node — but a tree row only exists for a
 * node whose ancestors are expanded, and most of them are not. So a badge keyed on the node id
 * alone would be invisible in exactly the case that matters: somebody is talking six levels down
 * a branch you have not opened, which is the whole reason to want the badge.
 *
 * Two maps, therefore. `own` is what was said in this node's own channel. `below` is everything
 * said strictly beneath it, computed by walking each unread channel's ancestor paths — cheap,
 * because the unread list is capped and a path carries its own ancestry, and it never touches the
 * tree or the server.
 *
 * A collapsed row shows both, and they stay distinguishable: this is not a rollup that adds a
 * child's conversation to a parent's. The parent's channel holds only its own messages, and the
 * badge says the same thing the channel does.
 */
export interface UnreadIndex {
  /** Node id → unread in that node's own channel. */
  own: Map<string, number>;
  /** Node path → unread strictly below that path. */
  below: Map<string, number>;
}

export function indexUnread(
  entries: readonly { channelId: string; path: string; unread: number }[],
): UnreadIndex {
  const own = new Map<string, number>();
  const below = new Map<string, number>();

  for (const entry of entries) {
    if (entry.unread <= 0) continue;
    own.set(entry.channelId, entry.unread);

    const segments = entry.path.split('.');
    // Every strict ancestor: `Game.Combat.HUD` credits `Game` and `Game.Combat`, not itself.
    for (let depth = 1; depth < segments.length; depth += 1) {
      const ancestor = segments.slice(0, depth).join('.');
      below.set(ancestor, (below.get(ancestor) ?? 0) + entry.unread);
    }
  }

  return { own, below };
}

/**
 * Where a node would land among its siblings for a given drop.
 *
 * Returns the pair of sort keys the new key must sit between, which is all `sortKeyBetween`
 * needs. `index` is the position the row should end up at in the sibling list *after* the move,
 * counting the moved node out of the list first — so dropping row 3 at index 0 gives
 * `[null, siblings[0].sortKey]`.
 */
export function sortKeyBounds(
  siblings: readonly SubtreeEntry[],
  index: number,
  movingNodeId: string | null,
): [string | null, string | null] {
  const others = siblings.filter((entry) => entry.node.id !== movingNodeId);
  const clamped = Math.max(0, Math.min(index, others.length));
  const before = clamped === 0 ? null : (others[clamped - 1]?.node.sortKey ?? null);
  const after = clamped >= others.length ? null : (others[clamped]?.node.sortKey ?? null);
  return [before, after];
}
