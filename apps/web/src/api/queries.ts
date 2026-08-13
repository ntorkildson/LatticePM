import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type {
  Edge,
  Event,
  FacetVocabularyEntry,
  Lens,
  LensEvaluation,
  NodeKind,
  Principal,
  Proposal,
  ResolvedFacet,
  Workflow,
} from '@lattice/schema';
import type { ResolvedNodeResult, SubtreeEntry } from '@lattice/sdk';
import { useLattice } from '../state/lattice.js';
import { childrenOf } from '../lib/tree.js';
import { queryKeys } from './keys.js';

/**
 * Reads.
 *
 * Every one of these goes through `@lattice/sdk`. There is no `fetch` in this application: the
 * SDK is the contract, it decodes `Date` and `bigint` on arrival, and it turns a stale path into
 * data rather than an error. Re-deriving any of that here would be a second, worse client.
 *
 * The tree is loaded one level at a time — `tree(ref, { depth: 1 })` per expanded node — rather
 * than as one deep subtree. A studio tree is tens of thousands of nodes; a single deep read is a
 * request nobody wants to wait for and a payload nobody wants to hold, and the per-level read
 * already carries `childCount` and `rollup`, which is what makes a collapsed branch informative.
 */

const LIST_STALE_MS = 30_000;
/** The registry changes when a human edits it, which is rare and always in another screen. */
const REGISTRY_STALE_MS = 5 * 60_000;

export function useMe(): UseQueryResult<Principal> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.me(),
    queryFn: () => client.principals.me(),
    retry: false,
    staleTime: REGISTRY_STALE_MS,
  });
}

export function usePrincipals(): UseQueryResult<Principal[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.principals(),
    queryFn: () => client.principals.list(),
    staleTime: REGISTRY_STALE_MS,
  });
}

/**
 * The roots, each with its rollup.
 *
 * `listRoots` returns bare nodes, so this pairs it with a depth-0 subtree read per root to get
 * the rollup and child count. Roots are the one level where that is affordable: D1 says there
 * may be any number of them, but "any number" in practice is a handful, and a collapsed root
 * with no rollup would be a row that says nothing at all.
 */
export function useRoots(includeArchived = false): UseQueryResult<SubtreeEntry[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: [...queryKeys.roots(), includeArchived] as const,
    queryFn: async () => {
      const roots = await client.nodes.listRoots({ includeArchived });
      const entries = await Promise.all(
        roots.map(async (node) => {
          const [self] = await client.nodes.tree(node.id, { depth: 0, includeArchived });
          return self ?? { node, depth: 0, childCount: 0, rollup: EMPTY_ROLLUP };
        }),
      );
      return entries;
    },
    staleTime: LIST_STALE_MS,
  });
}

export function useChildren(
  nodeId: string | null,
  includeArchived = false,
): UseQueryResult<SubtreeEntry[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: [...queryKeys.children(nodeId ?? ''), includeArchived] as const,
    enabled: nodeId !== null,
    queryFn: async () =>
      childrenOf(await client.nodes.tree(nodeId!, { depth: 1, includeArchived })),
    staleTime: LIST_STALE_MS,
  });
}

export function useNode(ref: string | null): UseQueryResult<ResolvedNodeResult> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.node(ref ?? ''),
    enabled: ref !== null,
    queryFn: () => client.nodes.get(ref!),
  });
}

export function useEdges(nodeId: string | null): UseQueryResult<Edge[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.edges(nodeId ?? ''),
    enabled: nodeId !== null,
    queryFn: () => client.edges.listForNode(nodeId!, { direction: 'both' }),
  });
}

export function useFacets(nodeId: string | null): UseQueryResult<ResolvedFacet[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.facets(nodeId ?? ''),
    enabled: nodeId !== null,
    queryFn: () => client.facets.list(nodeId!),
  });
}

/** The node's own recent log. Not the subtree's: a node page answers for one node. */
export function useNodeEvents(nodeId: string | null, limit = 25): UseQueryResult<Event[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.events(nodeId ?? ''),
    enabled: nodeId !== null,
    queryFn: async () => {
      const page = await client.events.list({ nodeId: nodeId!, limit });
      // The API returns ascending seq; a log reads newest first.
      return [...page.events].reverse();
    },
  });
}

/**
 * What an agent is waiting on, for this node.
 *
 * `includeSubtree: false`, against the grain of the SDK's default, for the reason in this file's
 * neighbour: a node page answers for one node and the tree next to it answers for the branch. A
 * proposal targeting a child shows up as a badge on the child's row, where the person deciding it
 * can read the child's state — not as a decision offered on a page describing something else.
 */
export function useNodeProposals(nodeId: string | null): UseQueryResult<Proposal[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.proposalsForNode(nodeId ?? ''),
    enabled: nodeId !== null,
    queryFn: () =>
      client.proposals.list({ node: { id: nodeId! }, includeSubtree: false, status: 'pending' }),
  });
}

/**
 * Everything pending, anywhere, in one request.
 *
 * The twin of `useUnread`, and for the same reason: the tree is virtualised and a badge that cost
 * a request per row would turn scrolling into fetching. One list, reduced by
 * `indexPendingProposals` to two maps the row renderer reads by lookup.
 */
export function usePendingProposals(enabled: boolean): UseQueryResult<Proposal[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.pendingProposals(),
    enabled,
    queryFn: () => client.proposals.list({ status: 'pending', limit: 200 }),
    staleTime: 15_000,
  });
}

/**
 * The lens behind a node: its query, its grouping, its pinned flag.
 *
 * Split from `useNode` deliberately. A lens page needs both — the node half draws the title,
 * the breadcrumb and the state, the lens half draws the query — and they are two rows in two
 * tables changed by two different events. Folding them into one read would mean refetching the
 * evaluation every time somebody renamed the thing.
 */
export function useLens(ref: string | null): UseQueryResult<Lens> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.lens(ref ?? ''),
    enabled: ref !== null,
    queryFn: () => client.lenses.get(ref!),
  });
}

/**
 * Every lens the sidebar offers.
 *
 * Unpaginated by design on the server side — a lens is something somebody named on purpose — so
 * this is one small request and it is cached like the registry rather than like the tree.
 */
export function useLenses(
  options: { pinnedOnly?: boolean; enabled?: boolean } = {},
): UseQueryResult<Lens[]> {
  const { client } = useLattice();
  const pinnedOnly = options.pinnedOnly ?? false;
  return useQuery({
    queryKey: queryKeys.lenses(pinnedOnly),
    enabled: options.enabled ?? true,
    queryFn: () => client.lenses.list({ pinnedOnly }),
    staleTime: LIST_STALE_MS,
  });
}

/**
 * Running a lens: one request for the whole view.
 *
 * `GET /lenses/:ref/evaluate` returns the page of rows, the rollup over the ENTIRE match set,
 * the per-group rollups, and each row's edges. That last one is why there is no `useEdges` per
 * result row anywhere in the lens view: the edges arrive with the rows, from one indexed query
 * over the page's ids, and a request per row would turn a fifty-row answer into fifty-one
 * round trips.
 *
 * `LENS_PAGE_LIMIT` is the route's maximum. A lens is read by scrolling, not by paging, and the
 * rollups already describe the whole set however long it is — so the page exists to bound the
 * payload rather than to be navigated, and asking for the largest one keeps the first screen the
 * only screen in every realistic case.
 */
export const LENS_PAGE_LIMIT = 200;

export function useLensEvaluation(
  ref: string | null,
  options: { includeArchived?: boolean } = {},
): UseQueryResult<LensEvaluation> {
  const { client } = useLattice();
  const includeArchived = options.includeArchived ?? false;
  return useQuery({
    queryKey: queryKeys.lensEvaluation(ref ?? '', includeArchived),
    enabled: ref !== null,
    queryFn: () => client.lenses.evaluate(ref!, { limit: LENS_PAGE_LIMIT, includeArchived }),
  });
}

export function useWorkflows(): UseQueryResult<Workflow[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.workflows(),
    queryFn: () => client.workflows.list(),
    staleTime: REGISTRY_STALE_MS,
  });
}

export function useNodeKinds(): UseQueryResult<NodeKind[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.nodeKinds(),
    queryFn: () => client.nodeKinds.list(),
    staleTime: REGISTRY_STALE_MS,
  });
}

export function useFacetVocabulary(): UseQueryResult<FacetVocabularyEntry[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.facetVocabulary(),
    queryFn: () => client.facets.vocabulary(),
    staleTime: REGISTRY_STALE_MS,
  });
}

const EMPTY_ROLLUP = { open: 0, active: 0, blocked: 0, done: 0, dropped: 0, total: 0 };
