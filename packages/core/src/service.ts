import type { Database, Executor } from '@lattice/db';
import {
  archiveNodeInputSchema,
  createEdgeInputSchema,
  createNodeInputSchema,
  getSubtreeOptionsSchema,
  listChildrenOptionsSchema,
  moveNodeInputSchema,
  removeFacetInputSchema,
  renameNodeInputSchema,
  setFacetInputSchema,
  setStateInputSchema,
  nodeRefSchema,
  type Event,
  type Node,
  type NodeFacet,
  type NodeRef,
  type Edge,
  type Principal,
  type ResolvedNode,
  type SubtreeNode,
} from '@lattice/schema';
import { allowAllAuthenticated, type Authorizer } from './authorize.js';
import { authorize, type OperationContext } from './context.js';
import { createEdge, listEdges, type CreatedEdge, type ListEdgesOptions } from './edges.js';
import { listFacets, removeFacet, setFacet, type FacetChange } from './facets.js';
import { listEvents, type ListEventsFilter } from './events.js';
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
  type ArchivedNodes,
  type CreatedNode,
  type MovedNode,
  type StateChange,
} from './nodes.js';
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

  async setState(principal: Principal, input: unknown): Promise<StateChange> {
    const parsed = setStateInputSchema.parse(input);
    return this.transaction(principal, (ctx) => setState(ctx, parsed));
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
}
