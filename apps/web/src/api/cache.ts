import type { QueryClient } from '@tanstack/react-query';
import type { Node, Proposal } from '@lattice/schema';
import type { ResolvedNodeResult, SubtreeEntry } from '@lattice/sdk';

/**
 * Optimistic edits, and the snapshot that undoes them.
 *
 * A node appears in several caches at once — the roots list, one children list, the node page —
 * and an optimistic update that only fixed one of them would produce a tree row and a node page
 * disagreeing about the same node's title, which is worse than a spinner.
 *
 * Reconciliation is not this file's job. Every write also lands in the event log, the socket
 * delivers it, and `planInvalidation` refetches whatever it touched; the optimistic edit only has
 * to be right for the fraction of a second before that happens, and wrong-but-rolled-back if the
 * write fails.
 */

export type CacheSnapshot = [readonly unknown[], unknown][];

/** Everything a node could be cached in, captured for rollback. */
export function snapshotNodeCaches(queryClient: QueryClient): CacheSnapshot {
  return [
    ...queryClient.getQueriesData({ queryKey: ['roots'] }),
    ...queryClient.getQueriesData({ queryKey: ['children'] }),
    ...queryClient.getQueriesData({ queryKey: ['node'] }),
  ];
}

export function restoreCaches(queryClient: QueryClient, snapshot: CacheSnapshot): void {
  for (const [key, data] of snapshot) queryClient.setQueryData(key, data);
}

/** Apply a change to every cached copy of one node, wherever it is held. */
export function updateCachedNode(
  queryClient: QueryClient,
  nodeId: string,
  update: (node: Node) => Node,
): void {
  for (const prefix of ['roots', 'children']) {
    queryClient.setQueriesData<SubtreeEntry[]>({ queryKey: [prefix] }, (entries) =>
      entries?.map((entry) =>
        entry.node.id === nodeId ? { ...entry, node: update(entry.node) } : entry,
      ),
    );
  }
  queryClient.setQueriesData<ResolvedNodeResult>({ queryKey: ['node'] }, (resolved) =>
    resolved?.node.id === nodeId ? { ...resolved, node: update(resolved.node) } : resolved,
  );
}

/** Drop a node from every list it appears in — the optimistic half of archiving. */
export function removeCachedNode(queryClient: QueryClient, nodeId: string): void {
  for (const prefix of ['roots', 'children']) {
    queryClient.setQueriesData<SubtreeEntry[]>({ queryKey: [prefix] }, (entries) =>
      entries?.filter((entry) => entry.node.id !== nodeId),
    );
  }
}

/**
 * Insert an entry into a sibling list, keeping it in `sortKey` order.
 *
 * The server orders siblings by `sort_key` and so does this, rather than appending and waiting
 * for a refetch to sort it — a row that jumps position a moment after it appears reads as a bug
 * even when the final order is right.
 */
export function insertCachedChild(
  queryClient: QueryClient,
  parentId: string | null,
  entry: SubtreeEntry,
): void {
  const prefix = parentId === null ? ['roots'] : ['children', parentId];
  queryClient.setQueriesData<SubtreeEntry[]>({ queryKey: prefix }, (entries) => {
    if (entries === undefined) return entries;
    const next = [...entries.filter((e) => e.node.id !== entry.node.id), entry];
    next.sort((a, b) => (a.node.sortKey < b.node.sortKey ? -1 : 1));
    return next;
  });
}

/** Both proposal lists — the node page's and the tree's — captured for rollback. */
export function snapshotProposalCaches(queryClient: QueryClient): CacheSnapshot {
  return [...queryClient.getQueriesData({ queryKey: ['proposals'] })];
}

/**
 * Drop a decided proposal from every pending list it is in.
 *
 * The optimistic half of approving or rejecting. Both lists are `status: 'pending'` reads, so a
 * decision of any kind removes the row from both: the panel closes and the tree badge drops in
 * the same frame, and the socket's `proposal.approved` / `proposal.applied` refetches the truth a
 * moment later.
 */
export function removeCachedProposal(queryClient: QueryClient, proposalId: string): void {
  queryClient.setQueriesData<Proposal[]>({ queryKey: ['proposals'] }, (proposals) =>
    proposals?.filter((proposal) => proposal.id !== proposalId),
  );
}

/** Bump a parent's `childCount` so its expand chevron appears the moment a child is added. */
export function bumpChildCount(
  queryClient: QueryClient,
  parentId: string | null,
  delta: number,
): void {
  if (parentId === null) return;
  for (const prefix of ['roots', 'children']) {
    queryClient.setQueriesData<SubtreeEntry[]>({ queryKey: [prefix] }, (entries) =>
      entries?.map((entry) =>
        entry.node.id === parentId
          ? { ...entry, childCount: Math.max(0, entry.childCount + delta) }
          : entry,
      ),
    );
  }
}
