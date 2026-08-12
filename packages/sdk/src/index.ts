export {
  LatticeClient,
  type LatticeClientOptions,
  type NodeRefLike,
  type ResolvedNodeResult,
  type SubtreeEntry,
  type EventPage,
  type MoveResult,
  type PostedMessage,
  type EditedMessage,
  type DecidedMessage,
  type DecidedProposal,
  type ReadReceipt,
} from './client.js';

export { LatticeApiError, proposalFromError } from './errors.js';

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
  ApiToken,
  AuthSession,
  AuthStatus,
  ChangePasswordInput,
  CreateEdgeInput,
  CreateInviteInput,
  CreateNodeInput,
  CreateNodeKindInput,
  CreatePathGrantInput,
  CreateWorkflowInput,
  CreatedInvite,
  ChannelSettings,
  ChannelUnread,
  DecisionPage,
  DigestEntry,
  DigestPage,
  InboundReference,
  InboundReferencePage,
  MarkChannelReadInput,
  Message,
  MessageBlock,
  MessageBody,
  MessagePage,
  MessageReference,
  OutboundReference,
  PostMessageInput,
  SetChannelDigestInput,
  Edge,
  EdgeKind,
  Event,
  EventKind,
  FacetVocabularyEntry,
  GrantableAction,
  Health,
  Invite,
  InviteStatus,
  IssueTokenRequest,
  IssueTokenScopeInput,
  ListTokensQuery,
  LoginInput,
  LogoutInput,
  Node,
  NodeFacet,
  NodeKind,
  NodeRef,
  PatchNodeInput,
  PathGrant,
  Principal,
  PrincipalRole,
  Proposal,
  ProposalOperation,
  ProposalStatus,
  RegisterInput,
  SearchResponse,
  SearchResult,
  Session,
  SetPrincipalDisabledInput,
  SetPrincipalRoleInput,
  StateCategory,
  StateRollup,
  SubtreeNode,
  TokenScope,
  TokenScopePath,
  UpdateWorkflowInput,
  Workflow,
  WorkflowState,
} from '@lattice/schema';

export { STATE_CATEGORIES, LIVE_CATEGORIES, CLOSED_CATEGORIES } from '@lattice/schema';

/**
 * The chat vocabulary a composer needs before it can build a body.
 *
 * `MESSAGE_TEXT_FIELDS` is the registry `jsonb_block_text()` collects: a block that carries its
 * text under a key not on that list produces a message nobody can find, and the failure is
 * silent. `MESSAGE_MAX_BLOCKS` is the ceiling on one write.
 */
export { MESSAGE_TEXT_FIELDS, MESSAGE_MAX_BLOCKS, PAGE_LIMIT_MAX } from '@lattice/schema';

/**
 * The auth vocabulary a client renders directly.
 *
 * `PRINCIPAL_ROLES` for a role picker, `GRANTABLE_ACTIONS` for a grant editor (note the absence
 * of `read` — that is the design, not a gap), and `PASSWORD_MIN_LENGTH` so a form can say the
 * rule before the server refuses it.
 */
export { PRINCIPAL_ROLES, GRANTABLE_ACTIONS, PASSWORD_MIN_LENGTH } from '@lattice/schema';

/**
 * The proposal vocabulary a client renders directly.
 *
 * `PROPOSAL_STATUSES` for a filter, `PROPOSAL_OPERATIONS` for a client that wants to say which
 * calls an agent will have deferred before it makes them. Both are open at the edges by design:
 * `proposal.operation` is text on the wire so a plugin's operation renders rather than erroring,
 * and a client meeting an unknown value should show it, not reject it.
 */
export { PROPOSAL_STATUSES, PROPOSAL_OPERATIONS } from '@lattice/schema';

/**
 * Sibling ordering, for a client that drags rows around.
 *
 * `sortKeyBetween(before, after)` gives the key for a drop position; pass it to `nodes.move()`.
 * The same function the server uses to append a new last child, so a key computed in a browser
 * and a key computed in Postgres are the same kind of thing.
 */
export { sortKeyAfter, sortKeyBefore, sortKeyBetween } from '@lattice/schema';
