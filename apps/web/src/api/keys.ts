/**
 * Query keys, in one file.
 *
 * Live invalidation reaches into the cache from outside the component that filled it, so the key
 * shapes are shared vocabulary rather than string literals scattered through hooks. `['children',
 * id]` in particular is matched by prefix — `invalidateQueries({ queryKey: ['children'] })` hits
 * every loaded level — so the first element is load-bearing.
 */
export const queryKeys = {
  me: () => ['me'] as const,
  principals: () => ['principals'] as const,
  roots: () => ['roots'] as const,
  children: (nodeId: string) => ['children', nodeId] as const,
  node: (ref: string) => ['node', ref] as const,
  edges: (nodeId: string) => ['edges', nodeId] as const,
  facets: (nodeId: string) => ['facets', nodeId] as const,
  events: (nodeId: string) => ['events', nodeId] as const,
  workflows: () => ['workflows'] as const,
  nodeKinds: () => ['nodeKinds'] as const,
  facetVocabulary: () => ['facetVocabulary'] as const,

  /**
   * Auth.
   *
   * `authSession` is the app's gate: `null` in the cache means "not signed in", which is a
   * different thing from "not asked yet" (`undefined`). Nothing else may write it — see
   * `useSession`.
   */
  authStatus: () => ['auth', 'status'] as const,
  authSession: () => ['auth', 'session'] as const,

  /**
   * Chat.
   *
   * `messages` is keyed by the channel's node id and by `threadTs`, because a thread is a
   * separate page of the same channel rather than a slice of one already loaded. Both are matched
   * by their prefix when an event says the channel moved.
   */
  messages: (nodeId: string, threadTs: string | null = null) =>
    ['messages', nodeId, threadTs] as const,
  decisions: (nodeId: string) => ['decisions', nodeId] as const,
  /** Inbound: what other channels have said *about* this node. */
  references: (nodeId: string) => ['references', nodeId] as const,
  digest: (nodeId: string) => ['digest', nodeId] as const,
  channelSettings: (nodeId: string) => ['channelSettings', nodeId] as const,
  /** One list for the whole tree, so it is not keyed by node. */
  unread: () => ['unread'] as const,
  /** Server-side message search, keyed by the query text the palette typed. */
  messageSearch: (q: string) => ['messageSearch', q] as const,

  /**
   * Proposals.
   *
   * Two reads of the same table and they are deliberately separate queries: the node page asks
   * "what is waiting on THIS node" and the tree asks "where in the whole tree is something
   * waiting". `['proposals']` is the shared prefix, because every proposal event invalidates both
   * — a decision made on the node page has to take the badge off the row at the same moment.
   */
  proposalsForNode: (nodeId: string) => ['proposals', 'node', nodeId] as const,
  pendingProposals: () => ['proposals', 'pending'] as const,
};
