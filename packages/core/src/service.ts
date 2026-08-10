import type { Database, Executor } from '@lattice/db';
import {
  addFacetValuesInputSchema,
  archiveNodeInputSchema,
  createEdgeInputSchema,
  createFacetKeyInputSchema,
  createNodeInputSchema,
  createNodeKindInputSchema,
  createWorkflowInputSchema,
  getSubtreeOptionsSchema,
  listChildrenOptionsSchema,
  moveNodeInputSchema,
  patchNodeInputSchema,
  removeFacetInputSchema,
  renameNodeInputSchema,
  setFacetInputSchema,
  setStateInputSchema,
  nodeRefSchema,
  unarchiveNodeInputSchema,
  updateWorkflowInputSchema,
  uuidSchema,
  type Event,
  type FacetVocabularyEntry,
  type Node,
  type NodeFacet,
  type NodeKind,
  type NodeRef,
  type Edge,
  type Principal,
  type ResolvedNode,
  type SubtreeNode,
} from '@lattice/schema';
import { allowAllAuthenticated, type Authorizer } from './authorize.js';
import { getNodeBrief, type NodeBrief, type NodeBriefOptions } from './brief.js';
import { authorize, type OperationContext } from './context.js';
import { readNodeCorpus, type NodeCorpus } from './corpus.js';
import {
  createEdge,
  deleteEdge,
  listEdges,
  type CreatedEdge,
  type ListEdgesOptions,
} from './edges.js';
import { patchNode, type PatchedNode } from './patch.js';
import {
  addFacetValues,
  createFacetKey,
  createNodeKind,
  createWorkflow,
  listFacetVocabulary,
  listNodeKinds,
  listWorkflows,
  updateWorkflow,
} from './registry.js';
import { listFacets, removeFacet, setFacet, type FacetChange } from './facets.js';
import { getEventsBySeq, listEvents, maxEventSeq, type ListEventsFilter } from './events.js';
import {
  archiveNode,
  createNode,
  getNode,
  getSubtree,
  listChildren,
  listRoots,
  moveNode,
  renameNode,
  setState,
  unarchiveNode,
  type ArchivedNodes,
  type CreatedNode,
  type MovedNode,
  type StateChange,
  type UnarchivedNodes,
} from './nodes.js';
import { listPrincipals } from './principals.js';
import { loadWorkflow, loadWorkflowByKey } from './workflows.js';
import type { Workflow } from '@lattice/schema';

/**
 * The domain service.
 *
 * This is the only place domain logic lives (§7.1). HTTP, WebSocket, MCP, and CLI are adapters
 * whose entire job is to parse a request into one of these calls and serialise the result. There
 * is no Fastify here, no request object, no socket — enforced by a lint rule rather than by
 * discipline, because discipline erodes under deadline (§13).
 *
 * Two responsibilities are this class's alone:
 *
 *   1. **Transaction boundaries.** Every mutation runs inside `db.transaction`, so a node and its
 *      channel and its event either all exist or none do. The operation functions in `nodes.ts`,
 *      `facets.ts`, and `edges.ts` take an `Executor` and never open a transaction themselves,
 *      which is what lets a caller compose several of them into one unit later.
 *   2. **Input parsing.** Zod schemas from `@lattice/schema` run here, so an adapter that forgets
 *      to validate cannot reach a query with an unchecked string.
 */
export interface LatticeServiceOptions {
  db: Database;
  /**
   * Defaults to `allowAllAuthenticated`. Injectable so tests can assert that every method really
   * does consult the seam, and so a future scoped implementation is a constructor argument
   * rather than a rewrite.
   */
  authorizer?: Authorizer;
}

export class LatticeService {
  readonly #db: Database;
  readonly #authorizer: Authorizer;

  constructor(options: LatticeServiceOptions) {
    this.#db = options.db;
    this.#authorizer = options.authorizer ?? allowAllAuthenticated;
  }

  /** Escape hatch for composing several operations into one transaction. */
  context(principal: Principal, exec: Executor = this.#db): OperationContext {
    return { exec, principal, authorizer: this.#authorizer };
  }

  async transaction<T>(
    principal: Principal,
    fn: (ctx: OperationContext) => Promise<T>,
  ): Promise<T> {
    return this.#db.transaction(async (tx) => fn(this.context(principal, tx)));
  }

  // -------------------------------------------------------------------------
  // Nodes — reads
  // -------------------------------------------------------------------------

  /** By id, or by path with alias resolution (§7.3). */
  async getNode(principal: Principal, ref: NodeRef): Promise<ResolvedNode> {
    return getNode(this.context(principal), nodeRefSchema.parse(ref));
  }

  async listChildren(
    principal: Principal,
    ref: NodeRef,
    options?: Partial<{ includeArchived: boolean }>,
  ): Promise<Node[]> {
    return listChildren(
      this.context(principal),
      nodeRefSchema.parse(ref),
      listChildrenOptionsSchema.parse(options ?? {}),
    );
  }

  async listRoots(
    principal: Principal,
    options?: Partial<{ includeArchived: boolean }>,
  ): Promise<Node[]> {
    return listRoots(this.context(principal), listChildrenOptionsSchema.parse(options ?? {}));
  }

  async getSubtree(
    principal: Principal,
    ref: NodeRef,
    options?: Partial<{ depth: number; includeArchived: boolean }>,
  ): Promise<SubtreeNode[]> {
    return getSubtree(
      this.context(principal),
      nodeRefSchema.parse(ref),
      getSubtreeOptionsSchema.parse(options ?? {}),
    );
  }

  /**
   * The orienting read (§8.4): objective, state, assignee, facets, children by category, open
   * blockers, and recent activity, in one call. Shaped and capped, never a dump.
   */
  async getNodeBrief(
    principal: Principal,
    ref: NodeRef,
    options?: NodeBriefOptions,
  ): Promise<NodeBrief> {
    return getNodeBrief(this.context(principal), nodeRefSchema.parse(ref), options ?? {});
  }

  /**
   * The whole node corpus and the `event.seq` it was read at, for a search index (§6.3).
   *
   * Not a query: it takes no filter and returns everything, because the thing that filters is
   * `@lattice/search` and it does so over documents, not over SQL. Authorised as an ordinary
   * read, so an index built from it inherits the same door every other read passes through.
   */
  async readNodeCorpus(principal: Principal): Promise<NodeCorpus> {
    return readNodeCorpus(this.context(principal));
  }

  // -------------------------------------------------------------------------
  // Nodes — writes
  // -------------------------------------------------------------------------

  async createNode(principal: Principal, input: unknown): Promise<CreatedNode> {
    const parsed = createNodeInputSchema.parse(input);
    return this.transaction(principal, (ctx) => createNode(ctx, parsed));
  }

  async moveNode(principal: Principal, input: unknown): Promise<MovedNode> {
    const parsed = moveNodeInputSchema.parse(input);
    return this.transaction(principal, (ctx) => moveNode(ctx, parsed));
  }

  async renameNode(principal: Principal, input: unknown): Promise<MovedNode> {
    const parsed = renameNodeInputSchema.parse(input);
    return this.transaction(principal, (ctx) => renameNode(ctx, parsed));
  }

  async archiveNode(principal: Principal, input: unknown): Promise<ArchivedNodes> {
    const parsed = archiveNodeInputSchema.parse(input);
    return this.transaction(principal, (ctx) => archiveNode(ctx, parsed));
  }

  /** Undo an archive: restores exactly the rows that one archive call archived. */
  async unarchiveNode(principal: Principal, input: unknown): Promise<UnarchivedNodes> {
    const parsed = unarchiveNodeInputSchema.parse(input);
    return this.transaction(principal, (ctx) => unarchiveNode(ctx, parsed));
  }

  async setState(principal: Principal, input: unknown): Promise<StateChange> {
    const parsed = setStateInputSchema.parse(input);
    return this.transaction(principal, (ctx) => setState(ctx, parsed));
  }

  /** Title, objective, body, assignee, progress, `ext`, state, and slug — in one transaction. */
  async patchNode(principal: Principal, ref: NodeRef, patch: unknown): Promise<PatchedNode> {
    const parsedRef = nodeRefSchema.parse(ref);
    const parsed = patchNodeInputSchema.parse(patch);
    return this.transaction(principal, (ctx) => patchNode(ctx, parsedRef, parsed));
  }

  // -------------------------------------------------------------------------
  // Facets
  // -------------------------------------------------------------------------

  async setFacet(principal: Principal, input: unknown): Promise<FacetChange> {
    const parsed = setFacetInputSchema.parse(input);
    return this.transaction(principal, (ctx) => setFacet(ctx, parsed));
  }

  async removeFacet(principal: Principal, input: unknown): Promise<{ eventSeq: bigint }> {
    const parsed = removeFacetInputSchema.parse(input);
    return this.transaction(principal, (ctx) => removeFacet(ctx, parsed));
  }

  async listFacets(principal: Principal, ref: NodeRef): Promise<NodeFacet[]> {
    return listFacets(this.context(principal), nodeRefSchema.parse(ref));
  }

  // -------------------------------------------------------------------------
  // Edges
  // -------------------------------------------------------------------------

  async createEdge(principal: Principal, input: unknown): Promise<CreatedEdge> {
    const parsed = createEdgeInputSchema.parse(input);
    return this.transaction(principal, (ctx) => createEdge(ctx, parsed));
  }

  async deleteEdge(principal: Principal, id: string): Promise<{ eventSeq: bigint }> {
    const parsed = uuidSchema.parse(id);
    return this.transaction(principal, (ctx) => deleteEdge(ctx, parsed));
  }

  async listEdges(principal: Principal, ref: NodeRef, options?: ListEdgesOptions): Promise<Edge[]> {
    return listEdges(this.context(principal), nodeRefSchema.parse(ref), options);
  }

  // -------------------------------------------------------------------------
  // Workflows
  // -------------------------------------------------------------------------

  async getWorkflow(principal: Principal, id: string): Promise<Workflow> {
    authorize(this.context(principal), 'read', null);
    return loadWorkflow(this.#db, id);
  }

  async getWorkflowByKey(principal: Principal, key: string): Promise<Workflow> {
    authorize(this.context(principal), 'read', null);
    return loadWorkflowByKey(this.#db, key);
  }

  async listWorkflows(principal: Principal): Promise<Workflow[]> {
    authorize(this.context(principal), 'read', null);
    return listWorkflows(this.#db);
  }

  async createWorkflow(principal: Principal, input: unknown): Promise<Workflow> {
    const parsed = createWorkflowInputSchema.parse(input);
    return this.transaction(principal, (ctx) => createWorkflow(ctx, parsed));
  }

  async updateWorkflow(principal: Principal, id: string, input: unknown): Promise<Workflow> {
    const workflowId = uuidSchema.parse(id);
    const parsed = updateWorkflowInputSchema.parse(input);
    return this.transaction(principal, (ctx) => updateWorkflow(ctx, workflowId, parsed));
  }

  // -------------------------------------------------------------------------
  // Node kinds and the facet vocabulary
  // -------------------------------------------------------------------------

  async listNodeKinds(principal: Principal): Promise<NodeKind[]> {
    authorize(this.context(principal), 'read', null);
    return listNodeKinds(this.#db);
  }

  async createNodeKind(principal: Principal, input: unknown): Promise<NodeKind> {
    const parsed = createNodeKindInputSchema.parse(input);
    return this.transaction(principal, (ctx) => createNodeKind(ctx, parsed));
  }

  /**
   * The principal directory.
   *
   * Assignment is by UUID and humans pick by name, so every client that can set an assignee
   * needs this list. It is a read like any other and goes through the same authorization seam.
   */
  async listPrincipals(principal: Principal): Promise<Principal[]> {
    authorize(this.context(principal), 'read', null);
    return listPrincipals(this.#db);
  }

  async listFacetVocabulary(principal: Principal): Promise<FacetVocabularyEntry[]> {
    authorize(this.context(principal), 'read', null);
    return listFacetVocabulary(this.#db);
  }

  async createFacetKey(principal: Principal, input: unknown): Promise<FacetVocabularyEntry> {
    const parsed = createFacetKeyInputSchema.parse(input);
    return this.transaction(principal, (ctx) => createFacetKey(ctx, parsed));
  }

  async addFacetValues(
    principal: Principal,
    key: string,
    input: unknown,
  ): Promise<FacetVocabularyEntry> {
    const parsed = addFacetValuesInputSchema.parse(input);
    return this.transaction(principal, (ctx) => addFacetValues(ctx, key, parsed));
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  /**
   * The change feed. Ascending by `seq`, which is the cursor the WebSocket adapter, the
   * `/events` endpoint, and an agent's `changelog` tool all resume from.
   */
  async listEvents(principal: Principal, options?: ListEventsFilter): Promise<Event[]> {
    authorize(this.context(principal), 'read', null);
    return listEvents(this.#db, options ?? {});
  }

  /** Hydration for the realtime adapter, whose `NOTIFY` payloads carry an envelope only. */
  async getEventsBySeq(principal: Principal, seqs: readonly bigint[]): Promise<Event[]> {
    authorize(this.context(principal), 'read', null);
    return getEventsBySeq(this.#db, seqs);
  }

  /** Highest issued `seq`, or null on an empty log. */
  async maxEventSeq(principal: Principal): Promise<bigint | null> {
    authorize(this.context(principal), 'read', null);
    return maxEventSeq(this.#db);
  }
}
