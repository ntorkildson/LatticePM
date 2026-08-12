import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import type { CreateNodeInput, Node, PatchNodeInput, StateRollup } from '@lattice/schema';
import type { NodeRef } from '@lattice/schema';
import type { MoveResult, SubtreeEntry } from '@lattice/sdk';
import { newIdempotencyKey } from '../lib/idempotency.js';
import { useLattice } from '../state/lattice.js';
import {
  bumpChildCount,
  insertCachedChild,
  removeCachedNode,
  restoreCaches,
  snapshotNodeCaches,
  updateCachedNode,
  type CacheSnapshot,
} from './cache.js';

/**
 * Writes.
 *
 * Three rules hold across every mutation here.
 *
 * **Every write carries an idempotency key**, minted from the variables at call time so a retry
 * presents the same key and the server performs one write.
 *
 * **Every write is optimistic**, and every optimistic write snapshots the caches it touches so a
 * failure rolls back rather than leaving the UI asserting something the server refused.
 *
 * **Nothing here invalidates on success.** The write's own event comes back over the socket a
 * few milliseconds later and `planInvalidation` refetches exactly what changed. Invalidating here
 * as well would double every refetch and, worse, would hide a broken socket behind a UI that
 * still looked live.
 */

const EMPTY_ROLLUP: StateRollup = { open: 0, active: 0, blocked: 0, done: 0, dropped: 0, total: 0 };

export interface CreateNodeVars {
  input: CreateNodeInput;
  /** Resolved parent id, for the optimistic insert. Null for a root. */
  parentId: string | null;
  /** The parent's path, so the placeholder can show a plausible path. Null for a root. */
  parentPath: string | null;
  idempotencyKey?: string;
}

export function useCreateNode(): UseMutationResult<
  { node: Node; channelId: string },
  unknown,
  CreateNodeVars,
  CacheSnapshot
> {
  const { client } = useLattice();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (vars: CreateNodeVars) =>
      client.nodes.create(vars.input, {
        idempotencyKey: vars.idempotencyKey ?? newIdempotencyKey('create'),
      }),
    onMutate: (vars) => {
      const snapshot = snapshotNodeCaches(queryClient);
      const placeholder = placeholderEntry(vars);
      insertCachedChild(queryClient, vars.parentId, placeholder);
      bumpChildCount(queryClient, vars.parentId, 1);
      return snapshot;
    },
    onError: (_error, _vars, snapshot) => {
      if (snapshot !== undefined) restoreCaches(queryClient, snapshot);
    },
  });
}

/**
 * A stand-in row for the node the server has not created yet.
 *
 * Deliberately built from what the caller already knows and nothing else. The state, the
 * workflow, and the real sort key are the server's to decide, so the placeholder is marked with a
 * `pending:` id that the row renderer draws dimmed — an optimistic row that looked identical to a
 * real one would be a small lie about whether the write had landed.
 */
function placeholderEntry(vars: CreateNodeVars): SubtreeEntry {
  const slug = vars.input.slug ?? slugFromTitle(vars.input.title);
  return {
    node: {
      id: `pending:${slug}`,
      parentId: vars.parentId,
      path: vars.parentPath === null ? slug : `${vars.parentPath}.${slug}`,
      slug,
      title: vars.input.title,
      kind: vars.input.kind,
      workflowId: '',
      state: '',
      stateCategory: 'open',
      progress: null,
      objective: vars.input.objective ?? null,
      body: null,
      ext: {},
      assigneeId: vars.input.assigneeId ?? null,
      pmId: null,
      // Sorts last, which is where `createNode` appends it.
      sortKey: 'zzzzzzzz',
      facetsResolved: {},
      createdBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      archivedAt: null,
    },
    depth: 1,
    childCount: 0,
    rollup: EMPTY_ROLLUP,
  };
}

/** Mirrors `slugFromTitle` in `@lattice/core`, for the placeholder only; the server decides. */
function slugFromTitle(title: string): string {
  const cleaned = title
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part !== '')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return cleaned === '' ? 'Node' : cleaned;
}

export interface PatchNodeVars {
  nodeId: string;
  patch: PatchNodeInput;
  idempotencyKey?: string;
}

export function usePatchNode(): UseMutationResult<
  { node: Node },
  unknown,
  PatchNodeVars,
  CacheSnapshot
> {
  const { client } = useLattice();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (vars: PatchNodeVars) =>
      client.nodes.patch(vars.nodeId, vars.patch, {
        idempotencyKey: vars.idempotencyKey ?? newIdempotencyKey('patch'),
      }),
    onMutate: (vars) => {
      const snapshot = snapshotNodeCaches(queryClient);
      updateCachedNode(queryClient, vars.nodeId, (node) => ({
        ...node,
        ...(vars.patch.title === undefined ? {} : { title: vars.patch.title }),
        ...(vars.patch.objective === undefined ? {} : { objective: vars.patch.objective }),
        ...(vars.patch.body === undefined ? {} : { body: vars.patch.body }),
        ...(vars.patch.state === undefined ? {} : { state: vars.patch.state }),
        ...(vars.patch.assigneeId === undefined ? {} : { assigneeId: vars.patch.assigneeId }),
        ...(vars.patch.progress === undefined ? {} : { progress: vars.patch.progress }),
      }));
      return snapshot;
    },
    onError: (_error, _vars, snapshot) => {
      if (snapshot !== undefined) restoreCaches(queryClient, snapshot);
    },
  });
}

export interface MoveNodeVars {
  nodeId: string;
  newParent?: NodeRef | null;
  newSlug?: string;
  sortKey?: string;
  idempotencyKey?: string;
}

export function useMoveNode(): UseMutationResult<MoveResult, unknown, MoveNodeVars, CacheSnapshot> {
  const { client } = useLattice();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (vars: MoveNodeVars) =>
      client.nodes.move(
        vars.nodeId,
        {
          ...(vars.newParent === undefined ? {} : { newParent: vars.newParent }),
          ...(vars.newSlug === undefined ? {} : { newSlug: vars.newSlug }),
          ...(vars.sortKey === undefined ? {} : { sortKey: vars.sortKey }),
        },
        { idempotencyKey: vars.idempotencyKey ?? newIdempotencyKey('move') },
      ),
    onMutate: (vars) => {
      const snapshot = snapshotNodeCaches(queryClient);
      // A reorder is safe to apply optimistically: the new key is already known and the list
      // re-sorts by it. A reparent is not — the destination's children may not be loaded and the
      // moved node's whole subtree changes path — so that one waits for the event.
      if (vars.sortKey !== undefined && vars.newParent === undefined) {
        updateCachedNode(queryClient, vars.nodeId, (node) => ({ ...node, sortKey: vars.sortKey! }));
        for (const prefix of ['roots', 'children']) {
          queryClient.setQueriesData<SubtreeEntry[]>({ queryKey: [prefix] }, (entries) =>
            entries === undefined
              ? entries
              : [...entries].sort((a, b) => (a.node.sortKey < b.node.sortKey ? -1 : 1)),
          );
        }
      }
      return snapshot;
    },
    onError: (_error, _vars, snapshot) => {
      if (snapshot !== undefined) restoreCaches(queryClient, snapshot);
    },
  });
}

export interface ArchiveNodeVars {
  nodeId: string;
  parentId: string | null;
  idempotencyKey?: string;
}

export function useArchiveNode(): UseMutationResult<
  { node: Node; archived: number },
  unknown,
  ArchiveNodeVars,
  CacheSnapshot
> {
  const { client } = useLattice();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (vars: ArchiveNodeVars) =>
      client.nodes.archive(
        vars.nodeId,
        { includeDescendants: true },
        { idempotencyKey: vars.idempotencyKey ?? newIdempotencyKey('archive') },
      ),
    onMutate: (vars) => {
      const snapshot = snapshotNodeCaches(queryClient);
      removeCachedNode(queryClient, vars.nodeId);
      bumpChildCount(queryClient, vars.parentId, -1);
      return snapshot;
    },
    onError: (_error, _vars, snapshot) => {
      if (snapshot !== undefined) restoreCaches(queryClient, snapshot);
    },
  });
}

export function useUnarchiveNode(): UseMutationResult<
  { node: Node; restored: number },
  unknown,
  { nodeId: string; idempotencyKey?: string }
> {
  const { client } = useLattice();
  return useMutation({
    mutationFn: (vars: { nodeId: string; idempotencyKey?: string }) =>
      client.nodes.unarchive(vars.nodeId, {
        idempotencyKey: vars.idempotencyKey ?? newIdempotencyKey('unarchive'),
      }),
  });
}
