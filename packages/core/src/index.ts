export { LatticeService } from './service.js';
export type { LatticeServiceOptions } from './service.js';

export {
  allowAllAuthenticated,
  assertAuthorized,
  rolePolicy,
  scopedAuthorizer,
  type Action,
  type AuthorizationDecision,
  type Authorizer,
  type LiveGrant,
} from './authorize.js';

export {
  LoginThrottle,
  changePassword,
  isInstanceClaimed,
  listOwnSessions,
  login,
  logout,
  registerPrincipal,
  revokeOwnSession,
  setPrincipalDisabled,
  setPrincipalRole,
  LOGIN_LOCKOUT_MS,
  LOGIN_MAX_ATTEMPTS,
  type LoginResult,
  type RegisteredPrincipal,
  type SessionMeta,
} from './accounts.js';

export {
  DEFAULT_SCRYPT_PARAMS,
  hashPassword,
  verifyPassword,
  type StoredCredential,
} from './passwords.js';

export {
  SESSION_TTL_MS,
  getOwnSession,
  issueSession,
  listSessions,
  revokeSession,
  revokeSessionsFor,
  toSession,
  verifySession,
  type IssueSessionInput,
  type IssuedSession,
  type SessionVerification,
} from './sessions.js';

export {
  acceptInvite,
  createInvite,
  findLiveInvite,
  listInvites,
  revokeInvite,
} from './invites.js';

export {
  createPathGrant,
  listPathGrants,
  loadLiveGrants,
  repairGrantPaths,
  revokePathGrant,
  type GrantChange,
} from './grants.js';

export {
  ConflictError,
  CycleError,
  ForbiddenError,
  InvalidStateError,
  InvalidTransitionError,
  LatticeError,
  NotFoundError,
  ValidationError,
  PG_ERRCODE,
  type LatticeErrorCode,
} from './errors.js';

export {
  actorPrincipal,
  authorize,
  rowToNode,
  toCaller,
  type Actor,
  type Caller,
  type OperationContext,
} from './context.js';

export { ProposalRequiredError, requireProposal, type GatedOperation } from './proposal-gate.js';

export {
  PROPOSABLE_OPERATIONS,
  ProposalApplyFailure,
  approveProposal,
  createProposal,
  getProposal,
  listProposals,
  recordProposalFailure,
  rejectProposal,
  withdrawProposal,
  type DecidedProposal,
} from './proposals.js';

export {
  archiveNode,
  createNode,
  getNode,
  getSubtree,
  listChildren,
  listRoots,
  moveNode,
  renameNode,
  resolveNodeRef,
  setState,
  unarchiveNode,
  type ArchivedNodes,
  type CreatedNode,
  type MovedNode,
  type StateChange,
  type UnarchivedNodes,
} from './nodes.js';

export {
  archiveLens,
  createLens,
  evaluateLens,
  getLens,
  listLenses,
  updateLens,
  type CreatedLens,
  type LensTarget,
  type UpdatedLens,
} from './lenses.js';

export { patchNode, type PatchedNode } from './patch.js';

export {
  decideMessage,
  deleteMessage,
  editMessage,
  extractReferences,
  getMessage,
  listChannelMessages,
  listDecisions,
  listInboundReferences,
  listOutboundReferences,
  messageExcerpt,
  messageText,
  postMessage,
  postSystemMessage,
  rowToMessage,
  undecideMessage,
  type DecidedMessage,
  type EditedMessage,
  type ExtractedReferences,
  type PostedMessage,
  type ResolvedReference,
} from './messages.js';

export {
  getChannelDigest,
  getChannelSettings,
  listUnread,
  markChannelRead,
  setChannelDigest,
  type ReadReceipt,
} from './channels.js';

export { pageFetchLimit, pagePosition, toPage, type Page } from './pagination.js';

export {
  getNodeBrief,
  type BriefChild,
  type BriefDecision,
  type BriefEdgeRef,
  type BriefEvent,
  type BriefNodeRef,
  type BriefRelatedEdge,
  type BriefState,
  type NodeBrief,
  type NodeBriefOptions,
} from './brief.js';

export { readNodeCorpus, readNodeCorpusRows, readNodeDocs, type NodeCorpus } from './corpus.js';

export {
  hashToken,
  issueToken,
  resolveTokenScope,
  revokeToken,
  verifyToken,
  type IssuedToken,
  type IssueTokenInput,
  type TokenRejection,
  type TokenVerification,
} from './tokens.js';

export { listFacets, removeFacet, setFacet, type FacetChange } from './facets.js';
export {
  createEdge,
  deleteEdge,
  listEdges,
  type CreatedEdge,
  type ListEdgesOptions,
} from './edges.js';
export {
  appendEvent,
  getEventsBySeq,
  listEvents,
  maxEventSeq,
  type AppendEventInput,
  type ListEventsFilter,
} from './events.js';

export {
  addFacetValues,
  createFacetKey,
  createNodeKind,
  createWorkflow,
  insertWorkflowDefinition,
  listFacetVocabulary,
  listNodeKinds,
  listWorkflows,
  updateWorkflow,
} from './registry.js';

export {
  assertStateInWorkflow,
  assertTransitionAllowed,
  loadWorkflow,
  loadWorkflowByKey,
  resolveInitialState,
} from './workflows.js';

export {
  createPrincipal,
  ensurePrincipal,
  getPrincipal,
  getPrincipalByHandle,
  listPrincipals,
} from './principals.js';

export { applyTemplate, type ApplyTemplateResult } from './templates.js';

export {
  assertValidSlug,
  childPath,
  isAtOrBelow,
  isStrictlyBelow,
  pathDepth,
  pathLeaf,
  pathParent,
  pathSegments,
  replacePrefix,
  slugFromTitle,
} from './paths.js';

export { sortKeyAfter, sortKeyBefore, sortKeyBetween } from './sort-key.js';
