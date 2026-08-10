import {
  archivedNodesWireSchema,
  createdEdgeWireSchema,
  createdNodeWireSchema,
  decodeEdge,
  decodeEvent,
  decodeNode,
  decodeNodeBrief,
  decodeNodeFacet,
  decodePrincipal,
  edgeListWireSchema,
  eventAckWireSchema,
  eventPageWireSchema,
  facetChangeWireSchema,
  facetListWireSchema,
  facetVocabularyEntrySchema,
  facetVocabularyWireSchema,
  healthSchema,
  movedNodeWireSchema,
  nodeKindListWireSchema,
  nodeKindSchema,
  nodeBriefWireSchema,
  nodeDeltaPageSchema,
  nodeListWireSchema,
  nodeSnapshotSchema,
  patchedNodeWireSchema,
  principalListWireSchema,
  principalWireSchema,
  resolvedNodeWireSchema,
  searchResponseSchema,
  subtreeWireSchema,
  unarchivedNodesWireSchema,
  workflowListWireSchema,
  workflowSchema,
  type AddFacetValuesInput,
  type CreateEdgeInput,
  type CreateFacetKeyInput,
  type CreateNodeInput,
  type CreateNodeKindInput,
  type CreateWorkflowInput,
  type Edge,
  type EdgeKind,
  type Event,
  type FacetVocabularyEntry,
  type Health,
  type Node,
  type NodeBriefDecoded,
  type NodeDeltaPage,
  type NodeFacet,
  type NodeKind,
  type NodeRef,
  type NodeSnapshot,
  type PatchNodeInput,
  type Principal,
  type SearchResponse,
  type StateRollup,
  type UpdateWorkflowInput,
  type Workflow,
} from '@lattice/schema';
import { HttpClient, type HttpClientOptions, type RequestOptions } from './http.js';
import { subscribe, type SubscribeOptions, type Subscription } from './subscribe.js';

/** Alias so callers configure the client, not "the http client inside the client". */
export type LatticeClientOptions = HttpClientOptions;

/** A UUID, a dot path, or an explicit ref. `'Game.Inventory'` and `'9f3c…'` both work. */
export type NodeRefLike = string | NodeRef;

function refSegment(ref: NodeRefLike): string {
  if (typeof ref === 'string') return encodeURIComponent(ref);
  return encodeURIComponent('id' in ref ? ref.id : ref.path);
}

export interface SubtreeEntry {
  node: Node;
  depth: number;
  childCount: number;
  rollup: StateRollup;
}

export interface ResolvedNodeResult {
  node: Node;
  /** True when the path used was an alias. The server answered `308`. */
  viaAlias: boolean;
  requestedPath: string | null;
}

export interface EventPage {
  events: Event[];
  /** Pass back as `afterSeq`. Null when the log has been read to its end. */
  nextCursor: bigint | null;
}

/**
 * The typed client for the Lattice HTTP API.
 *
 * Three later workstreams — the web app, the CLI, and the MCP server — are built on this, so it
 * optimises for being obvious rather than for being clever:
 *
 *   - Types come from `@lattice/schema`, the same Zod schemas the server validates with. There
 *     are no hand-written interfaces here to drift.
 *   - Dates are `Date` and `event.seq` is `bigint` on both sides of the wire. The JSON encoding
 *     is decoded on arrival, so no caller ever parses a timestamp or wonders whether a cursor is
 *     a string this time.
 *   - Anything that takes a node takes a UUID string, a dot path string, or a `NodeRef`.
 *   - Every write takes an optional `idempotencyKey`.
 *   - Errors are `LatticeApiError` with the domain `code` on them, never a bare status.
 */
export class LatticeClient {
  readonly http: HttpClient;

  constructor(options: LatticeClientOptions) {
    this.http = new HttpClient(options);
  }

  setToken(token: string | undefined): void {
    this.http.setToken(token);
  }

  // -------------------------------------------------------------------------
  // System
  // -------------------------------------------------------------------------

  async health(): Promise<Health> {
    const response = await this.http.request('GET', '/health', healthSchema);
    return response.data;
  }

  async ready(): Promise<Health> {
    const response = await this.http.request('GET', '/ready', healthSchema, {
      acceptStatuses: [503],
    });
    return response.data;
  }

  // -------------------------------------------------------------------------
  // Nodes
  // -------------------------------------------------------------------------

  readonly nodes = {
    listRoots: async (options: { includeArchived?: boolean } = {}): Promise<Node[]> => {
      const response = await this.http.request('GET', '/nodes', nodeListWireSchema, {
        query: { includeArchived: options.includeArchived },
      });
      return response.data.nodes.map(decodeNode);
    },

    get: async (ref: NodeRefLike): Promise<ResolvedNodeResult> => {
      const response = await this.http.request(
        'GET',
        `/nodes/${refSegment(ref)}`,
        resolvedNodeWireSchema,
      );
      return { ...response.data, node: decodeNode(response.data.node) };
    },

    /**
     * Resolve a dot path, following aliases.
     *
     * A stale path answers `308` and this returns it as data — `viaAlias: true` with the
     * canonical path on the node — rather than as an error or a silent second request. A caller
     * that stores paths should write the canonical one back when it sees this.
     */
    getByPath: async (path: string): Promise<ResolvedNodeResult> => {
      const response = await this.http.request(
        'GET',
        `/nodes/by-path/${path}`,
        resolvedNodeWireSchema,
        { acceptStatuses: [308] },
      );
      return { ...response.data, node: decodeNode(response.data.node) };
    },

    children: async (
      ref: NodeRefLike,
      options: { includeArchived?: boolean } = {},
    ): Promise<Node[]> => {
      const response = await this.http.request(
        'GET',
        `/nodes/${refSegment(ref)}/children`,
        nodeListWireSchema,
        { query: { includeArchived: options.includeArchived } },
      );
      return response.data.nodes.map(decodeNode);
    },

    tree: async (
      ref: NodeRefLike,
      options: { depth?: number; includeArchived?: boolean } = {},
    ): Promise<SubtreeEntry[]> => {
      const response = await this.http.request(
        'GET',
        `/nodes/${refSegment(ref)}/tree`,
        subtreeWireSchema,
        { query: { depth: options.depth, includeArchived: options.includeArchived } },
      );
      return response.data.nodes.map((entry) => ({ ...entry, node: decodeNode(entry.node) }));
    },

    /**
     * Everything needed to act on a node, in one read (§8.4).
     *
     * The same computation the MCP `node_brief` tool returns, because it is one service method
     * in `packages/core` and both surfaces are serialisations of it. A client that renders a node
     * page wants this rather than five requests it then has to stitch: objective, state, facets,
     * children rolled up by category, live blockers, recent activity, and the `event.seq` the
     * whole thing was taken at.
     */
    brief: async (
      ref: NodeRefLike,
      options: { activityLimit?: number; notableLimit?: number; includeArchived?: boolean } = {},
    ): Promise<NodeBriefDecoded> => {
      const response = await this.http.request(
        'GET',
        `/nodes/${refSegment(ref)}/brief`,
        nodeBriefWireSchema,
        {
          query: {
            activityLimit: options.activityLimit,
            notableLimit: options.notableLimit,
            includeArchived: options.includeArchived,
          },
        },
      );
      return decodeNodeBrief(response.data);
    },

    create: async (
      input: CreateNodeInput,
      options?: RequestOptions,
    ): Promise<{ node: Node; channelId: string; eventSeq: bigint }> => {
      const response = await this.http.request('POST', '/nodes', createdNodeWireSchema, {
        body: input,
        ...(options === undefined ? {} : { options }),
      });
      return {
        node: decodeNode(response.data.node),
        channelId: response.data.channelId,
        eventSeq: BigInt(response.data.eventSeq),
      };
    },

    patch: async (
      ref: NodeRefLike,
      patch: PatchNodeInput,
      options?: RequestOptions,
    ): Promise<{ node: Node; eventSeqs: bigint[] }> => {
      const response = await this.http.request(
        'PATCH',
        `/nodes/${refSegment(ref)}`,
        patchedNodeWireSchema,
        { body: patch, ...(options === undefined ? {} : { options }) },
      );
      return {
        node: decodeNode(response.data.node),
        eventSeqs: response.data.eventSeqs.map((seq) => BigInt(seq)),
      };
    },

    move: async (
      ref: NodeRefLike,
      input: { newParent?: NodeRef | null; newSlug?: string; sortKey?: string },
      options?: RequestOptions,
    ): Promise<MoveResult> => {
      const response = await this.http.request(
        'POST',
        `/nodes/${refSegment(ref)}/move`,
        movedNodeWireSchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return decodeMove(response.data);
    },

    rename: async (
      ref: NodeRefLike,
      input: { title?: string; newSlug?: string },
      options?: RequestOptions,
    ): Promise<MoveResult> => {
      const response = await this.http.request(
        'POST',
        `/nodes/${refSegment(ref)}/rename`,
        movedNodeWireSchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return decodeMove(response.data);
    },

    archive: async (
      ref: NodeRefLike,
      input: { includeDescendants?: boolean } = {},
      options?: RequestOptions,
    ): Promise<{ node: Node; archived: number; eventSeq: bigint }> => {
      const response = await this.http.request(
        'POST',
        `/nodes/${refSegment(ref)}/archive`,
        archivedNodesWireSchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return {
        node: decodeNode(response.data.node),
        archived: response.data.archived,
        eventSeq: BigInt(response.data.eventSeq),
      };
    },

    /**
     * Undo an archive.
     *
     * Restores exactly what one archive call archived — the subtree rows sharing that call's
     * `archived_at` — so an undo cannot resurrect work somebody archived last month.
     */
    unarchive: async (
      ref: NodeRefLike,
      options?: RequestOptions,
    ): Promise<{ node: Node; restored: number; eventSeq: bigint }> => {
      const response = await this.http.request(
        'POST',
        `/nodes/${refSegment(ref)}/unarchive`,
        unarchivedNodesWireSchema,
        { body: {}, ...(options === undefined ? {} : { options }) },
      );
      return {
        node: decodeNode(response.data.node),
        restored: response.data.restored,
        eventSeq: BigInt(response.data.eventSeq),
      };
    },
  };

  // -------------------------------------------------------------------------
  // Principals
  // -------------------------------------------------------------------------

  readonly principals = {
    /**
     * Who this credential is.
     *
     * The cheapest way to answer "is my token still good, and whose is it" without guessing from
     * the status code of an unrelated call. A client in dev mode gets the dev principal back,
     * which is how it can say so out loud rather than pretending it is signed in.
     */
    me: async (): Promise<Principal> => {
      const response = await this.http.request('GET', '/principals/me', principalWireSchema);
      return decodePrincipal(response.data);
    },

    /** The directory, for an assignee picker. Disabled principals included; filter them yourself. */
    list: async (): Promise<Principal[]> => {
      const response = await this.http.request('GET', '/principals', principalListWireSchema);
      return response.data.principals.map(decodePrincipal);
    },
  };

  // -------------------------------------------------------------------------
  // Facets
  // -------------------------------------------------------------------------

  readonly facets = {
    list: async (ref: NodeRefLike): Promise<NodeFacet[]> => {
      const response = await this.http.request(
        'GET',
        `/nodes/${refSegment(ref)}/facets`,
        facetListWireSchema,
      );
      return response.data.facets.map(decodeNodeFacet);
    },

    set: async (
      ref: NodeRefLike,
      input: { key: string; value: string; negated?: boolean },
      options?: RequestOptions,
    ): Promise<{ facet: NodeFacet; eventSeq: bigint }> => {
      const response = await this.http.request(
        'PUT',
        `/nodes/${refSegment(ref)}/facets`,
        facetChangeWireSchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return {
        facet: decodeNodeFacet(response.data.facet),
        eventSeq: BigInt(response.data.eventSeq),
      };
    },

    remove: async (
      ref: NodeRefLike,
      input: { key: string; value: string },
      options?: RequestOptions,
    ): Promise<bigint> => {
      const response = await this.http.request(
        'DELETE',
        `/nodes/${refSegment(ref)}/facets`,
        eventAckWireSchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return BigInt(response.data.eventSeq);
    },

    /** The registry: every key with its enumerable values. Read this before tagging. */
    vocabulary: async (): Promise<FacetVocabularyEntry[]> => {
      const response = await this.http.request('GET', '/facet-keys', facetVocabularyWireSchema);
      return response.data.facets;
    },

    createKey: async (
      input: CreateFacetKeyInput,
      options?: RequestOptions,
    ): Promise<FacetVocabularyEntry> => {
      const response = await this.http.request('POST', '/facet-keys', facetVocabularyEntrySchema, {
        body: input,
        ...(options === undefined ? {} : { options }),
      });
      return response.data;
    },

    addValues: async (
      key: string,
      input: AddFacetValuesInput,
      options?: RequestOptions,
    ): Promise<FacetVocabularyEntry> => {
      const response = await this.http.request(
        'POST',
        `/facet-keys/${encodeURIComponent(key)}/values`,
        facetVocabularyEntrySchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return response.data;
    },
  };

  // -------------------------------------------------------------------------
  // Edges
  // -------------------------------------------------------------------------

  readonly edges = {
    create: async (
      input: CreateEdgeInput,
      options?: RequestOptions,
    ): Promise<{ edge: Edge; eventSeq: bigint }> => {
      const response = await this.http.request('POST', '/edges', createdEdgeWireSchema, {
        body: input,
        ...(options === undefined ? {} : { options }),
      });
      return { edge: decodeEdge(response.data.edge), eventSeq: BigInt(response.data.eventSeq) };
    },

    delete: async (id: string, options?: RequestOptions): Promise<bigint> => {
      const response = await this.http.request(
        'DELETE',
        `/edges/${encodeURIComponent(id)}`,
        eventAckWireSchema,
        options === undefined ? {} : { options },
      );
      return BigInt(response.data.eventSeq);
    },

    listForNode: async (
      ref: NodeRefLike,
      query: { kind?: EdgeKind; direction?: 'in' | 'out' | 'both' } = {},
    ): Promise<Edge[]> => {
      const response = await this.http.request(
        'GET',
        `/nodes/${refSegment(ref)}/edges`,
        edgeListWireSchema,
        { query: { kind: query.kind, direction: query.direction } },
      );
      return response.data.edges.map(decodeEdge);
    },
  };

  // -------------------------------------------------------------------------
  // Workflows and node kinds
  // -------------------------------------------------------------------------

  readonly workflows = {
    list: async (): Promise<Workflow[]> => {
      const response = await this.http.request('GET', '/workflows', workflowListWireSchema);
      return response.data.workflows;
    },

    /** By UUID or by key (`'art-asset'`). */
    get: async (idOrKey: string): Promise<Workflow> => {
      const response = await this.http.request(
        'GET',
        `/workflows/${encodeURIComponent(idOrKey)}`,
        workflowSchema,
      );
      return response.data;
    },

    create: async (input: CreateWorkflowInput, options?: RequestOptions): Promise<Workflow> => {
      const response = await this.http.request('POST', '/workflows', workflowSchema, {
        body: input,
        ...(options === undefined ? {} : { options }),
      });
      return response.data;
    },

    update: async (
      id: string,
      input: UpdateWorkflowInput,
      options?: RequestOptions,
    ): Promise<Workflow> => {
      const response = await this.http.request(
        'PATCH',
        `/workflows/${encodeURIComponent(id)}`,
        workflowSchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return response.data;
    },
  };

  readonly nodeKinds = {
    list: async (): Promise<NodeKind[]> => {
      const response = await this.http.request('GET', '/node-kinds', nodeKindListWireSchema);
      return response.data.nodeKinds;
    },

    create: async (input: CreateNodeKindInput, options?: RequestOptions): Promise<NodeKind> => {
      const response = await this.http.request('POST', '/node-kinds', nodeKindSchema, {
        body: input,
        ...(options === undefined ? {} : { options }),
      });
      return response.data;
    },
  };

  // -------------------------------------------------------------------------
  // Events and search
  // -------------------------------------------------------------------------

  readonly events = {
    list: async (
      query: {
        afterSeq?: bigint;
        limit?: number;
        nodeId?: string;
        includeSubtree?: boolean;
      } = {},
    ): Promise<EventPage> => {
      const response = await this.http.request('GET', '/events', eventPageWireSchema, {
        query: {
          afterSeq: query.afterSeq?.toString(),
          limit: query.limit,
          nodeId: query.nodeId,
          includeSubtree: query.includeSubtree,
        },
      });
      return {
        events: response.data.events.map(decodeEvent),
        nextCursor: response.data.nextCursor === null ? null : BigInt(response.data.nextCursor),
      };
    },
  };

  /**
   * Search (§6.4).
   *
   * Server-side this searches messages; node hits come from the client-side index, which is fed
   * by `searchSnapshot` and `searchDeltas` below. A UI merges the two through `SearchService`
   * from `@lattice/search` — the same merge layer the server uses — so the hybrid is one ranked
   * list rather than two.
   *
   * A term the parser cannot understand is dropped and reported in `errors`, never fatal: a typo
   * narrows the results instead of erasing them. `unavailable: true` means the server was built
   * without a search engine at all, which stays distinguishable from "no results".
   */
  async search(
    q: string,
    options: {
      limit?: number;
      cursor?: string;
      kind?: 'node' | 'message';
      includeArchived?: boolean;
    } = {},
  ): Promise<SearchResponse> {
    const response = await this.http.request('GET', '/search', searchResponseSchema, {
      query: {
        q,
        limit: options.limit,
        cursor: options.cursor,
        kind: options.kind,
        includeArchived: options.includeArchived,
      },
    });
    return response.data;
  }

  /**
   * The whole node corpus, for a client-side index (§6.3).
   *
   * ```ts
   * const provider = new LocalNodeProvider();
   * provider.loadSnapshot(await client.searchSnapshot());
   * ```
   *
   * Then keep it current with `searchDeltas` after a gap, and `onNodeDelta` on `subscribe()`
   * while the socket is up. `SnapshotSync` from `@lattice/search` wires all three together if
   * you would rather not.
   */
  async searchSnapshot(): Promise<NodeSnapshot> {
    const response = await this.http.request('GET', '/search/snapshot', nodeSnapshotSchema);
    return response.data;
  }

  /**
   * Corpus changes since a version.
   *
   * The cursor is a `bigint` here and a decimal string on the wire, because it is an `event.seq`
   * and `Number` loses it past 2^53.
   */
  async searchDeltas(afterSeq: bigint, options: { limit?: number } = {}): Promise<NodeDeltaPage> {
    const response = await this.http.request('GET', '/search/deltas', nodeDeltaPageSchema, {
      query: { after: afterSeq.toString(), limit: options.limit },
    });
    return response.data;
  }

  /** The generated OpenAPI 3.1 document. */
  async openApi(): Promise<Record<string, unknown>> {
    const response = await this.http.request('GET', '/openapi.json', passthroughSchema as never);
    return response.data as Record<string, unknown>;
  }

  /**
   * Subscribe to the change feed over WebSocket, with catch-up by `seq` on reconnect.
   *
   * ```ts
   * const sub = client.subscribe({
   *   scope: { mode: 'subtree', path: 'Game.Inventory' },
   *   afterSeq: cursorFromLastRun,
   *   onEvent: (event) => apply(event),
   * });
   * await sub.ready();
   * ```
   */
  subscribe(options: SubscribeOptions): Subscription {
    return subscribe(this.http, options);
  }
}

export interface MoveResult {
  node: Node;
  fromPath: string;
  toPath: string;
  rewritten: number;
  eventSeq: bigint;
}

function decodeMove(wire: {
  node: Parameters<typeof decodeNode>[0];
  fromPath: string;
  toPath: string;
  rewritten: number;
  eventSeq: string;
}): MoveResult {
  return {
    node: decodeNode(wire.node),
    fromPath: wire.fromPath,
    toPath: wire.toPath,
    rewritten: wire.rewritten,
    eventSeq: BigInt(wire.eventSeq),
  };
}

/** The OpenAPI document is not modelled as a Zod schema; it is passed through unvalidated. */
const passthroughSchema = {
  parse: (value: unknown): unknown => value,
};
