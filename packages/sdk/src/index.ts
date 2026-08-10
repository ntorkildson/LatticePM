export {
  LatticeClient,
  type LatticeClientOptions,
  type NodeRefLike,
  type ResolvedNodeResult,
  type SubtreeEntry,
  type EventPage,
  type MoveResult,
} from './client.js';

export { LatticeApiError } from './errors.js';

export { HttpClient, type HttpClientOptions, type RequestOptions, type FetchLike } from './http.js';

export {
  subscribe,
  type SubscribeOptions,
  type Subscription,
  type SubscriptionStatus,
  type WebSocketFactory,
  type WebSocketLike,
} from './subscribe.js';

/**
 * The domain vocabulary is re-exported so a consumer needs one dependency, not two.
 *
 * `Node`, `Event`, `Workflow`, `StateCategory` and the rest are the same types the server
 * validates with — `@lattice/schema` is the single source and this is a convenience door onto
 * it, not a copy.
 */
export type {
  CreateEdgeInput,
  CreateNodeInput,
  CreateNodeKindInput,
  CreateWorkflowInput,
  Edge,
  EdgeKind,
  Event,
  EventKind,
  FacetVocabularyEntry,
  Health,
  Node,
  NodeFacet,
  NodeKind,
  NodeRef,
  PatchNodeInput,
  Principal,
  SearchResponse,
  SearchResult,
  StateCategory,
  StateRollup,
  SubtreeNode,
  UpdateWorkflowInput,
  Workflow,
  WorkflowState,
} from '@lattice/schema';

export { STATE_CATEGORIES, LIVE_CATEGORIES, CLOSED_CATEGORIES } from '@lattice/schema';

/**
 * Sibling ordering, for a client that drags rows around.
 *
 * `sortKeyBetween(before, after)` gives the key for a drop position; pass it to `nodes.move()`.
 * The same function the server uses to append a new last child, so a key computed in a browser
 * and a key computed in Postgres are the same kind of thing.
 */
export { sortKeyAfter, sortKeyBefore, sortKeyBetween } from '@lattice/schema';
