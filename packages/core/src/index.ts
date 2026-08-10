export { LatticeService } from './service.js';
export type { LatticeServiceOptions } from './service.js';

export {
  allowAllAuthenticated,
  assertAuthorized,
  type Action,
  type AuthorizationDecision,
  type Authorizer,
} from './authorize.js';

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

export { authorize, rowToNode, type OperationContext } from './context.js';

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
  type ArchivedNodes,
  type CreatedNode,
  type MovedNode,
  type StateChange,
} from './nodes.js';

export { listFacets, removeFacet, setFacet, type FacetChange } from './facets.js';
export { createEdge, listEdges, type CreatedEdge, type ListEdgesOptions } from './edges.js';
export { appendEvent, listEvents, type AppendEventInput, type ListEventsFilter } from './events.js';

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
