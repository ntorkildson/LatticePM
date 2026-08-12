import { useQueries } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sortKeyAfter, sortKeyBetween, type SubtreeEntry } from '@lattice/sdk';
import { queryKeys } from '../../api/keys.js';
import { useNodeKinds, usePendingProposals, useRoots } from '../../api/queries.js';
import {
  useArchiveNode,
  useCreateNode,
  useMoveNode,
  usePatchNode,
  useUnarchiveNode,
} from '../../api/mutations.js';
import { describeError } from '../../lib/errors.js';
import { indexPendingProposals } from '../../lib/proposals.js';
import { nodeHref, pathCrumbs, useNavigate } from '../../lib/router.js';
import {
  childrenOf,
  flattenTree,
  indexUnread,
  sortKeyBounds,
  type TreeRow,
} from '../../lib/tree.js';
import { useUnread } from '../../api/chat.js';
import { useLattice } from '../../state/lattice.js';
import { useExpansion } from '../../state/expansion.js';
import { useWorkflowIndex } from '../state.js';
import { useToasts } from '../toast.js';
import { TreeRowView, type DropZone } from './TreeRowView.js';

/**
 * The tree.
 *
 * Three properties this is built around, in order of how much they shaped the code.
 *
 * **It is virtualised**, because the corpus is tens of thousands of nodes and the flattened
 * visible list can be thousands even when most branches are shut. Rows are fixed height so the
 * virtualiser needs no measurement pass — a tree row is one line by design, and the alternative
 * (measuring every row) is the thing that makes long lists stutter while scrolling.
 *
 * **It loads one level at a time.** Expanding a node fetches `tree(id, { depth: 1 })`, which
 * carries each child's own `childCount` and `rollup`. So a collapsed branch still reports what is
 * inside it, and nothing ever asks the server for a subtree nobody is looking at.
 *
 * **It is keyboard-first.** Arrow keys move and open, Enter navigates, and the three edits that
 * matter — create a child, rename in place, archive — are single keys. Everything is also
 * clickable; nothing is keyboard-only.
 */

const ROW_HEIGHT = 26;
/** Rows rendered beyond the viewport. Enough that a fast scroll never shows blank space. */
const OVERSCAN = 12;

export function TreeView({
  selectedNodeId,
  selectedPath,
  includeArchived,
}: {
  selectedNodeId?: string | undefined;
  /** The selected node's canonical path, used to reveal it by expanding its ancestors. */
  selectedPath?: string | undefined;
  includeArchived: boolean;
}): React.JSX.Element {
  const { client, authPhase } = useLattice();
  const navigate = useNavigate();
  const toasts = useToasts();
  const workflows = useWorkflowIndex();
  const expansion = useExpansion();

  /**
   * Where conversation is happening, on the spine of the product.
   *
   * One request for the whole tree, not one per row: `GET /unread` answers from the node side in
   * a single statement, and a virtualised list of thousands of rows must never turn scrolling
   * into fetching. The result is two maps the row renderer reads by id and by path, so a badge
   * costs a lookup — including the one on a collapsed branch, which is where most conversation
   * is happening at any moment.
   */
  const unread = useUnread(authPhase === 'in');
  const unreadIndex = useMemo(() => indexUnread(unread.data ?? []), [unread.data]);

  /**
   * Where an agent has stopped and is waiting on a person.
   *
   * One request for every pending proposal in the tree, indexed the same way and for the same
   * reason as unread. This is the deliberate answer to "should a pending proposal be visible
   * outside the node page": yes, and here, because the tree is the spine of the product and the
   * badge on a collapsed root is what tells somebody a decision exists at all. It is also why
   * there is no separate counter in the header — a root's outlined badge already is one.
   */
  const proposals = usePendingProposals(authPhase === 'in');
  const pendingIndex = useMemo(() => indexPendingProposals(proposals.data ?? []), [proposals.data]);

  const roots = useRoots(includeArchived);
  const expandedIds = useMemo(() => [...expansion.expanded], [expansion.expanded]);

  // One query per open branch. `useQueries` is what makes "a hook per expanded node" legal;
  // the alternative is one giant subtree read, which is the thing this design is avoiding.
  const childQueries = useQueries({
    queries: expandedIds.map((nodeId) => ({
      queryKey: [...queryKeys.children(nodeId), includeArchived] as const,
      queryFn: async () =>
        childrenOf(await client.nodes.tree(nodeId, { depth: 1, includeArchived })),
      staleTime: 30_000,
    })),
  });

  const childrenById = useMemo(() => {
    const map = new Map<string, SubtreeEntry[]>();
    expandedIds.forEach((nodeId, index) => {
      const data = childQueries[index]?.data;
      if (data !== undefined) map.set(nodeId, data);
    });
    return map;
  }, [expandedIds, childQueries]);

  const rows = useMemo(
    () => flattenTree(roots.data ?? [], (id) => childrenById.get(id), expansion.expanded),
    [roots.data, childrenById, expansion.expanded],
  );

  const [cursor, setCursor] = useState(0);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [creatingUnder, setCreatingUnder] = useState<string | null | undefined>(undefined);
  const [dragging, setDragging] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: rows.length + (creatingUnder !== undefined ? 1 : 0),
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN,
  });

  /**
   * Reveal whatever is selected.
   *
   * A jump from the search palette lands on a node six levels down a collapsed tree, and a tree
   * that does not move in response is a tree that disagrees with the page next to it. The
   * ancestors are read straight out of the selected node's path — a path contains its own
   * ancestry — and resolved to ids, because expansion is keyed by id so that a branch stays open
   * through a rename.
   */
  const ancestorPaths = useMemo(
    () =>
      selectedPath === undefined
        ? []
        : pathCrumbs(selectedPath)
            .slice(0, -1)
            .map((crumb) => crumb.path),
    [selectedPath],
  );

  const ancestorQueries = useQueries({
    queries: ancestorPaths.map((path) => ({
      queryKey: queryKeys.node(path),
      queryFn: () => client.nodes.get(path),
      staleTime: 60_000,
    })),
  });

  // Joined into a string because the array is rebuilt every render and its *contents* are the
  // identity that matters. `expandAll` is a no-op when nothing new is opening, so re-running this
  // effect is free.
  const ancestorKey = ancestorQueries
    .map((query) => query.data?.node.id)
    .filter((id): id is string => id !== undefined)
    .join(',');

  const expandAll = expansion.expandAll;
  useEffect(() => {
    if (ancestorKey !== '') expandAll(ancestorKey.split(','));
  }, [ancestorKey, expandAll]);

  // Follow the selection when it comes from somewhere else — a search jump, a breadcrumb click.
  useEffect(() => {
    if (selectedNodeId === undefined) return;
    const index = rows.findIndex((row) => row.entry.node.id === selectedNodeId);
    if (index >= 0) {
      setCursor(index);
      virtualizer.scrollToIndex(index, { align: 'auto' });
    }
  }, [selectedNodeId, rows, virtualizer]);

  const createNode = useCreateNode();
  const patchNode = usePatchNode();
  const archiveNode = useArchiveNode();
  const unarchiveNode = useUnarchiveNode();
  const moveNode = useMoveNode();

  const siblingsOf = useCallback(
    (parentId: string | null): SubtreeEntry[] =>
      parentId === null ? (roots.data ?? []) : (childrenById.get(parentId) ?? []),
    [roots.data, childrenById],
  );

  const handleArchive = useCallback(
    (row: TreeRow) => {
      const { node } = row.entry;
      archiveNode.mutate(
        { nodeId: node.id, parentId: node.parentId },
        {
          onSuccess: (result) => {
            toasts.push({
              tone: 'info',
              message:
                result.archived === 1
                  ? `Archived ${node.title}`
                  : `Archived ${node.title} and ${result.archived - 1} below it`,
              action: {
                label: 'Undo',
                run: () =>
                  unarchiveNode.mutate(
                    { nodeId: node.id },
                    {
                      onError: (error) =>
                        toasts.push({ tone: 'error', message: describeError(error) }),
                    },
                  ),
              },
            });
          },
          onError: (error) => toasts.push({ tone: 'error', message: describeError(error) }),
        },
      );
    },
    [archiveNode, unarchiveNode, toasts],
  );

  const handleRename = useCallback(
    (row: TreeRow, title: string) => {
      setRenaming(null);
      const trimmed = title.trim();
      if (trimmed === '' || trimmed === row.entry.node.title) return;
      patchNode.mutate(
        { nodeId: row.entry.node.id, patch: { title: trimmed } },
        { onError: (error) => toasts.push({ tone: 'error', message: describeError(error) }) },
      );
    },
    [patchNode, toasts],
  );

  const handleCreate = useCallback(
    (parentId: string | null, title: string, kind: string) => {
      setCreatingUnder(undefined);
      const trimmed = title.trim();
      if (trimmed === '') return;
      const parentEntry =
        parentId === null ? undefined : rows.find((row) => row.entry.node.id === parentId)?.entry;
      createNode.mutate(
        {
          input: {
            ...(parentId === null ? {} : { parent: { id: parentId } }),
            title: trimmed,
            kind,
          },
          parentId,
          parentPath: parentEntry?.node.path ?? null,
        },
        {
          onSuccess: () => {
            if (parentId !== null) expansion.expand(parentId);
          },
          onError: (error) => toasts.push({ tone: 'error', message: describeError(error) }),
        },
      );
    },
    [createNode, expansion, rows, toasts],
  );

  /**
   * Where a drop lands.
   *
   * Dropping *on* a row makes the dragged node its last child; dropping on the top or bottom edge
   * places it among that row's siblings. The sort key is computed from the two keys the new
   * position sits between, which is the whole reason `sortKeyBetween` exists — a reorder writes
   * one row rather than renumbering a branch.
   */
  const handleDrop = useCallback(
    (target: TreeRow, zone: DropZone, draggedId: string) => {
      setDragging(null);
      if (draggedId === target.entry.node.id) return;

      const dragged = rows.find((row) => row.entry.node.id === draggedId);
      if (dragged === undefined) return;
      // Refuse the move the server would refuse anyway, without the round trip.
      if (target.entry.node.path.startsWith(`${dragged.entry.node.path}.`)) {
        toasts.push({ tone: 'error', message: 'A node cannot be moved inside itself.' });
        return;
      }

      if (zone === 'into') {
        const existing = childrenById.get(target.entry.node.id);
        const last = existing?.[existing.length - 1]?.node.sortKey ?? null;
        moveNode.mutate(
          {
            nodeId: draggedId,
            newParent: { id: target.entry.node.id },
            // Only when the destination's children are loaded; otherwise the server's append is
            // the better guess than one made from a list we have not seen.
            ...(existing === undefined ? {} : { sortKey: sortKeyAfter(last) }),
          },
          { onError: (error) => toasts.push({ tone: 'error', message: describeError(error) }) },
        );
        expansion.expand(target.entry.node.id);
        return;
      }

      const parentId = target.entry.node.parentId;
      const siblings = siblingsOf(parentId);
      const targetIndex = siblings.findIndex((entry) => entry.node.id === target.entry.node.id);
      if (targetIndex < 0) return;
      const insertAt = zone === 'before' ? targetIndex : targetIndex + 1;
      const [lower, upper] = sortKeyBounds(siblings, insertAt, draggedId);

      moveNode.mutate(
        {
          nodeId: draggedId,
          sortKey: sortKeyBetween(lower, upper),
          // A same-parent drop is a reorder; a cross-parent drop is both.
          ...(dragged.entry.node.parentId === parentId
            ? {}
            : { newParent: parentId === null ? null : { id: parentId } }),
        },
        { onError: (error) => toasts.push({ tone: 'error', message: describeError(error) }) },
      );
    },
    [rows, childrenById, moveNode, expansion, siblingsOf, toasts],
  );

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (renaming !== null || creatingUnder !== undefined) return;
      const row = rows[cursor];
      const move = (delta: number): void => {
        const next = Math.max(0, Math.min(rows.length - 1, cursor + delta));
        setCursor(next);
        virtualizer.scrollToIndex(next, { align: 'auto' });
      };

      switch (event.key) {
        case 'ArrowDown':
        case 'j':
          event.preventDefault();
          move(1);
          return;
        case 'ArrowUp':
        case 'k':
          event.preventDefault();
          move(-1);
          return;
        case 'ArrowRight':
          event.preventDefault();
          if (row !== undefined && row.hasChildren && !row.expanded) {
            expansion.expand(row.entry.node.id);
          } else if (row !== undefined && row.expanded) {
            move(1);
          }
          return;
        case 'ArrowLeft':
          event.preventDefault();
          if (row !== undefined && row.expanded) expansion.collapse(row.entry.node.id);
          else if (row !== undefined && row.parentRow >= 0) {
            setCursor(row.parentRow);
            virtualizer.scrollToIndex(row.parentRow, { align: 'auto' });
          }
          return;
        case 'Enter':
          event.preventDefault();
          if (row !== undefined) navigate(nodeHref(row.entry.node.id));
          return;
        case 'n':
          event.preventDefault();
          setCreatingUnder(row?.entry.node.id ?? null);
          if (row !== undefined) expansion.expand(row.entry.node.id);
          return;
        case 'N':
          event.preventDefault();
          setCreatingUnder(null);
          return;
        case 'F2':
        case 'r':
          event.preventDefault();
          if (row !== undefined) setRenaming(row.entry.node.id);
          return;
        case 'Backspace':
        case 'Delete':
          event.preventDefault();
          if (row !== undefined) handleArchive(row);
          return;
        default:
          return;
      }
    },
    [rows, cursor, renaming, creatingUnder, expansion, navigate, virtualizer, handleArchive],
  );

  if (roots.isLoading) {
    return <div className="p-4 text-ink-dim">Loading tree…</div>;
  }

  if (roots.isError) {
    return (
      <div className="p-4 text-danger" role="alert">
        {describeError(roots.error)}
      </div>
    );
  }

  if ((roots.data ?? []).length === 0) {
    return (
      <EmptyTree
        onCreate={(title, kind) => handleCreate(null, title, kind)}
        creating={creatingUnder === null}
        startCreating={() => setCreatingUnder(null)}
        cancel={() => setCreatingUnder(undefined)}
      />
    );
  }

  const virtualRows = virtualizer.getVirtualItems();
  const creatingAtEnd = creatingUnder !== undefined && rows.length > 0;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between border-b border-line px-3 py-1.5 text-[11px] text-ink-faint">
        <span>
          {rows.length} row{rows.length === 1 ? '' : 's'} visible
        </span>
        <span className="flex gap-3">
          <button
            type="button"
            className="hover:text-ink"
            onClick={() => setCreatingUnder(null)}
            title="Create a root node (shift+N)"
          >
            + root
          </button>
          <button type="button" className="hover:text-ink" onClick={expansion.collapseAll}>
            collapse all
          </button>
        </span>
      </div>

      <div
        ref={scrollRef}
        tabIndex={0}
        role="tree"
        aria-label="Node tree"
        data-testid="tree"
        onKeyDown={onKeyDown}
        className="min-h-0 flex-1 overflow-auto outline-none"
      >
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualRows.map((virtualRow) => {
            const row = rows[virtualRow.index];
            if (row === undefined) return null;
            return (
              <div
                key={row.entry.node.id}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: ROW_HEIGHT,
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                <TreeRowView
                  row={row}
                  index={virtualRow.index}
                  selected={virtualRow.index === cursor}
                  isCurrent={row.entry.node.id === selectedNodeId}
                  unread={unreadIndex.own.get(row.entry.node.id) ?? 0}
                  unreadBelow={row.expanded ? 0 : (unreadIndex.below.get(row.entry.node.path) ?? 0)}
                  proposals={pendingIndex.own.get(row.entry.node.id) ?? 0}
                  proposalsBelow={
                    row.expanded ? 0 : (pendingIndex.below.get(row.entry.node.path) ?? 0)
                  }
                  workflows={workflows}
                  renaming={renaming === row.entry.node.id}
                  dragging={dragging === row.entry.node.id}
                  onSelect={() => setCursor(virtualRow.index)}
                  onOpen={() => navigate(nodeHref(row.entry.node.id))}
                  onToggle={() => expansion.toggle(row.entry.node.id)}
                  onStartRename={() => setRenaming(row.entry.node.id)}
                  onRename={(title) => handleRename(row, title)}
                  onCancelRename={() => setRenaming(null)}
                  onCreateChild={() => {
                    expansion.expand(row.entry.node.id);
                    setCreatingUnder(row.entry.node.id);
                  }}
                  onArchive={() => handleArchive(row)}
                  onDragStart={() => setDragging(row.entry.node.id)}
                  onDragEnd={() => setDragging(null)}
                  onDrop={(zone, draggedId) => handleDrop(row, zone, draggedId)}
                />
              </div>
            );
          })}
        </div>

        {creatingAtEnd && (
          <InlineCreate
            parentLabel={
              creatingUnder === null
                ? 'new root'
                : (rows.find((row) => row.entry.node.id === creatingUnder)?.entry.node.path ??
                  'new node')
            }
            onSubmit={(title, kind) => handleCreate(creatingUnder ?? null, title, kind)}
            onCancel={() => setCreatingUnder(undefined)}
          />
        )}
      </div>
    </div>
  );
}

function EmptyTree({
  onCreate,
  creating,
  startCreating,
  cancel,
}: {
  onCreate: (title: string, kind: string) => void;
  creating: boolean;
  startCreating: () => void;
  cancel: () => void;
}): React.JSX.Element {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
      <p className="max-w-sm text-ink-dim">
        The tree is empty. Nothing here creates a root for you — the taxonomy is yours, there are no
        built-in roots, and there can be as many as you want.
      </p>
      {creating ? (
        <InlineCreate parentLabel="new root" onSubmit={onCreate} onCancel={cancel} />
      ) : (
        <button
          type="button"
          className="rounded border border-line bg-surface-2 px-3 py-1.5 hover:bg-surface-3"
          onClick={startCreating}
        >
          Create the first root
        </button>
      )}
    </div>
  );
}

/**
 * The inline create row.
 *
 * A kind has to be chosen, and it cannot be defaulted in code: `node_kind` is a user-editable
 * registry and `createNode` resolves a workflow from it, so there is no kind this client is
 * entitled to assume exists. The first registered kind is preselected — a guess about ordering,
 * not about names.
 */
function InlineCreate({
  parentLabel,
  onSubmit,
  onCancel,
}: {
  parentLabel: string;
  onSubmit: (title: string, kind: string) => void;
  onCancel: () => void;
}): React.JSX.Element {
  const [title, setTitle] = useState('');
  const kinds = useKindOptions();
  const [kind, setKind] = useState<string>('');
  const effectiveKind = kind === '' ? (kinds[0]?.key ?? '') : kind;
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  return (
    <form
      className="flex items-center gap-2 border-t border-line bg-surface-1 px-3 py-1.5"
      data-testid="inline-create"
      onSubmit={(event) => {
        event.preventDefault();
        if (effectiveKind === '') return;
        onSubmit(title, effectiveKind);
        setTitle('');
      }}
    >
      <span className="text-[11px] text-ink-faint">under {parentLabel}</span>
      <input
        ref={inputRef}
        aria-label="New node title"
        placeholder="Title"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onCancel();
        }}
        className="flex-1 rounded border border-line bg-surface px-2 py-1 outline-none focus:border-accent"
      />
      <select
        aria-label="Node kind"
        value={effectiveKind}
        onChange={(event) => setKind(event.target.value)}
        className="rounded border border-line bg-surface px-2 py-1"
      >
        {kinds.map((option) => (
          <option key={option.key} value={option.key}>
            {option.label}
          </option>
        ))}
      </select>
      <button
        type="submit"
        className="rounded border border-line bg-surface-2 px-2 py-1 hover:bg-surface-3"
      >
        Create
      </button>
      <button type="button" className="px-1 text-ink-faint hover:text-ink" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

function useKindOptions(): { key: string; label: string }[] {
  const { data } = useNodeKinds();
  return (data ?? []).map((kind) => ({ key: kind.key, label: kind.label }));
}
