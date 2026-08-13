import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import type {
  CreateLensInput,
  CreateNodeInput,
  Lens,
  Node,
  PatchNodeInput,
  StateRollup,
  UpdateLensInput,
} from '@lattice/schema';
import type { NodeRef } from '@lattice/schema';
import type { DecidedProposal, MoveResult, SubtreeEntry } from '@lattice/sdk';
import { newIdempotencyKey } from '../lib/idempotency.js';
import { useLattice } from '../state/lattice.js';
import { queryKeys } from './keys.js';
import {
  bumpChildCount,
  insertCachedChild,
  removeCachedNode,
  removeCachedProposal,
  restoreCaches,
  snapshotNodeCaches,
  snapshotProposalCaches,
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
        ...(vars.patch.pmId === undefined ? {} : { pmId: vars.patch.pmId }),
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

export interface DecideProposalVars {
  proposalId: string;
  decision: 'approve' | 'reject';
  /** Recorded on the proposal and carried on the decision event. */
  note?: string;
  idempotencyKey?: string;
}

/**
 * Approving or rejecting, as one mutation.
 *
 * The two calls differ by one path segment and by whether anything is applied, and the client's
 * side of them is identical: the row leaves the pending lists immediately, and a refusal puts it
 * back. Splitting them into two hooks would be two copies of the same optimistic bookkeeping.
 *
 * The three rules at the top of this file all hold. The idempotency key matters more here than
 * anywhere else in the app — a double-click on Approve must archive a subtree once — and it is
 * minted from the proposal id, not from a counter, so a retry of the same decision presents the
 * same key.
 */
export function useDecideProposal(): UseMutationResult<
  DecidedProposal,
  unknown,
  DecideProposalVars,
  CacheSnapshot
> {
  const { client } = useLattice();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (vars: DecideProposalVars) => {
      const options = {
        idempotencyKey:
          vars.idempotencyKey ?? newIdempotencyKey(`${vars.decision}-${vars.proposalId}`),
      };
      const input = vars.note === undefined || vars.note === '' ? {} : { note: vars.note };
      return vars.decision === 'approve'
        ? client.proposals.approve(vars.proposalId, input, options)
        : client.proposals.reject(vars.proposalId, input, options);
    },
    onMutate: (vars) => {
      const snapshot = snapshotProposalCaches(queryClient);
      removeCachedProposal(queryClient, vars.proposalId);
      return snapshot;
    },
    onError: (_error, _vars, snapshot) => {
      // Back on screen, where the reason for the refusal can be attached to it. A proposal that
      // vanished on a 409 would be a proposal the human has to go and look for.
      if (snapshot !== undefined) restoreCaches(queryClient, snapshot);
    },
  });
}

export interface UpdateLensVars {
  /** The ref the view is keyed by, so the optimistic write lands on the cached row. */
  ref: string;
  input: UpdateLensInput;
  idempotencyKey?: string;
}

/**
 * Editing the lens half of a lens node: its query, its grouping, its pinned flag.
 *
 * Not `usePatchNode`. `PATCH /lenses/:ref` takes exactly these three fields and `PATCH
 * /nodes/:ref` takes the node's; a single hook fanning out to two endpoints would be a place for
 * the two rule sets to blur into one.
 *
 * The optimistic write covers the lens row only, and the evaluation is deliberately NOT faked.
 * Its rollups are three aggregates over the whole tree and there is no honest guess at what they
 * become — a lens that showed `12 blocked` for the old query under the new query's heading would
 * be worse than a blank moment. So the query field updates immediately, the results say they are
 * reloading, and the answer arrives from the one place that can compute it.
 */
export function useUpdateLens(): UseMutationResult<
  { lens: Lens },
  unknown,
  UpdateLensVars,
  { previous: Lens | undefined }
> {
  const { client } = useLattice();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (vars: UpdateLensVars) =>
      client.lenses.update(vars.ref, vars.input, {
        idempotencyKey: vars.idempotencyKey ?? newIdempotencyKey('lens-update'),
      }),
    onMutate: (vars) => {
      const key = queryKeys.lens(vars.ref);
      const previous = queryClient.getQueryData<Lens>(key);
      if (previous !== undefined) {
        queryClient.setQueryData<Lens>(key, {
          ...previous,
          ...(vars.input.query === undefined ? {} : { query: vars.input.query }),
          ...(vars.input.pinned === undefined ? {} : { pinned: vars.input.pinned }),
        });
      }
      return { previous };
    },
    onError: (_error, vars, context) => {
      if (context?.previous !== undefined) {
        queryClient.setQueryData<Lens>(queryKeys.lens(vars.ref), context.previous);
      }
    },
  });
}

export interface CreateLensVars {
  input: CreateLensInput;
  idempotencyKey?: string;
}

/**
 * Saving a query as a lens.
 *
 * Not optimistic, and that is the exception to this file's second rule rather than an oversight.
 * The other creates put a placeholder row in a list the reader is already looking at; this one
 * navigates to a page that does not exist yet, and a placeholder lens would be a page with no
 * results, no rollup, and a path the server has not agreed to. The write is one round trip and
 * the reader is waiting for the answer, not for the row.
 */
export function useCreateLens(): UseMutationResult<
  { lens: Lens; channelId: string },
  unknown,
  CreateLensVars
> {
  const { client } = useLattice();
  return useMutation({
    mutationFn: (vars: CreateLensVars) =>
      client.lenses.create(vars.input, {
        idempotencyKey: vars.idempotencyKey ?? newIdempotencyKey('lens-create'),
      }),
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
