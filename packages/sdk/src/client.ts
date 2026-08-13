import { z } from 'zod';
import {
  archivedNodesWireSchema,
  authSessionWireSchema,
  authStatusSchema,
  createdEdgeWireSchema,
  createdInviteWireSchema,
  createdNodeWireSchema,
  decodeEdge,
  decodeEvent,
  decodeLens,
  decodeLensEvaluation,
  decodeInvite,
  decodeNode,
  decodeNodeBrief,
  decodeNodeFacet,
  decodeResolvedFacet,
  decodeApiToken,
  decodePathGrant,
  decodePrincipal,
  decodeProposal,
  decodeSession,
  channelSettingsChangeWireSchema,
  channelSettingsWireSchema,
  decidedMessageWireSchema,
  decisionPageWireSchema,
  decodeChannelSettings,
  decodeChannelUnread,
  decodeDigestEntry,
  decodeInboundReference,
  decodeMessage,
  decodeOutboundReference,
  digestPageWireSchema,
  editedMessageWireSchema,
  inboundReferencePageWireSchema,
  messagePageWireSchema,
  messageWireSchema,
  outboundReferenceListWireSchema,
  postedMessageWireSchema,
  readReceiptWireSchema,
  unreadListWireSchema,
  type ChannelSettings,
  type ChannelUnread,
  type DecisionPage,
  type DigestPage,
  type InboundReferencePage,
  type MarkChannelReadInput,
  type Message,
  type MessageBody,
  type MessagePage,
  type OutboundReference,
  type PageOrder,
  type PostMessageInput,
  type SetChannelDigestInput,
  type MessageWire,
  apiTokenListWireSchema,
  decidedProposalWireSchema,
  edgeListWireSchema,
  createdLensWireSchema,
  lensEvaluationWireSchema,
  lensListWireSchema,
  lensWireSchema,
  updatedLensWireSchema,
  inviteListWireSchema,
  issuedTokenWireSchema,
  proposalListWireSchema,
  proposalWireSchema,
  revokedTokenWireSchema,
  pathGrantListWireSchema,
  pathGrantWireSchema,
  registeredPrincipalWireSchema,
  sessionListWireSchema,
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
  type changePasswordInputSchema,
  type createInviteInputSchema,
  type AuthSession,
  type AuthSessionWire,
  type AuthStatus,
  type CreatePathGrantInput,
  type CreatedInvite,
  type Invite,
  type InviteStatus,
  type LoginInput,
  type LogoutInput,
  type ApiToken,
  type DecidedProposalWire,
  type IssueTokenRequest,
  type ListTokensQuery,
  type PathGrant,
  type PrincipalRole,
  type Proposal,
  type ProposalStatus,
  type RegisterInput,
  type Session,
  type SetPrincipalDisabledInput,
  type SetPrincipalRoleInput,
  type CreateEdgeInput,
  type CreateFacetKeyInput,
  type CreateNodeInput,
  type CreateNodeKindInput,
  type CreateWorkflowInput,
  type Edge,
  type EdgeKind,
  type Event,
  type CreateLensInput,
  type FacetVocabularyEntry,
  type Health,
  type Lens,
  type LensEvaluation,
  type UpdateLensInput,
  type Node,
  type NodeBriefDecoded,
  type NodeDeltaPage,
  type NodeFacet,
  type NodeKind,
  type NodeRef,
  type NodeSnapshot,
  type PatchNodeInput,
  type Principal,
  type ResolvedFacet,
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

/**
 * A `NodeRefLike` as the object shape a request BODY carries.
 *
 * `refSegment` is the same idea for a URL segment, where the server discriminates. In a body the
 * shape has to be discriminated here, by the same rule the server uses: a UUID contains hyphens
 * and no dots, a path is dot-separated and its segments may not begin with a hyphen, and no
 * string is both.
 */
function toNodeRef(ref: NodeRefLike): NodeRef {
  if (typeof ref !== 'string') return ref;
  return UUID_PATTERN.test(ref) ? { id: ref } : { path: ref };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A `NodeRefLike` as a QUERY-STRING value.
 *
 * The third of the three places a ref appears, and the plainest: `URLSearchParams` does the
 * escaping, and the server discriminates the raw string with the same `nodeRefFromParam` it uses
 * on a path segment. So `?node=Game.Audio` and `?node=9f3c…` are interchangeable, exactly as
 * `/nodes/:ref` is.
 */
function refQuery(ref: NodeRefLike): string {
  if (typeof ref === 'string') return ref;
  return 'id' in ref ? ref.id : ref.path;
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
 * What posting returns.
 *
 * `unresolvedReferences` is the half nobody expects and the half that matters: `#path` tokens
 * that parsed but named no node. The message still posted — a mention of something that does not
 * exist yet is a normal thing to type — and the composer renders those as plain text and says so.
 */
export interface PostedMessage {
  message: Message;
  references: OutboundReference[];
  unresolvedReferences: string[];
  eventSeq: bigint;
}

export interface EditedMessage {
  message: Message;
  references: OutboundReference[];
  unresolvedReferences: string[];
  /** The edit itself, then one per reference added or removed. */
  eventSeqs: bigint[];
}

export interface DecidedMessage {
  message: Message;
  /** The decision this one replaced, already carrying its `supersededBy`. */
  superseded: Message | null;
  eventSeq: bigint;
}

/**
 * A decided proposal and the events the decision emitted.
 *
 * `eventSeqs` is plural because approving is at least two — `proposal.approved`, then whatever
 * the underlying operation wrote, then `proposal.applied` — and a client resuming from the feed
 * wants the highest, not the first.
 */
export interface DecidedProposal {
  proposal: Proposal;
  eventSeqs: bigint[];
}

export interface ReadReceipt {
  channelId: string;
  lastReadAt: Date;
  lastReadMessageId: string | null;
  unread: number;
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
    list: async (
      options: { includeDisabled?: boolean; role?: PrincipalRole } = {},
    ): Promise<Principal[]> => {
      const response = await this.http.request('GET', '/principals', principalListWireSchema, {
        query: { includeDisabled: options.includeDisabled, role: options.role },
      });
      return response.data.principals.map(decodePrincipal);
    },

    /** Admin. Refused if it would remove the last admin — there is no other way back in. */
    setRole: async (input: SetPrincipalRoleInput, options?: RequestOptions): Promise<Principal> => {
      const response = await this.http.request('POST', '/principals/role', principalWireSchema, {
        body: input,
        ...(options === undefined ? {} : { options }),
      });
      return decodePrincipal(response.data);
    },

    /** Admin. Disabling revokes every live session for that account in the same transaction. */
    setDisabled: async (
      input: SetPrincipalDisabledInput,
      options?: RequestOptions,
    ): Promise<Principal> => {
      const response = await this.http.request(
        'POST',
        '/principals/disabled',
        principalWireSchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return decodePrincipal(response.data);
    },
  };

  // -------------------------------------------------------------------------
  // Auth
  // -------------------------------------------------------------------------

  /**
   * Sign in, sign out, and manage your own account.
   *
   * The session token is never visible here. It arrives as an httpOnly cookie, which a browser
   * stores itself and a Node process stores in `HttpClient`'s small jar — either way nothing in
   * this file ever holds the secret, which is the point of a cookie over a bearer token.
   *
   * `api_token` bearer credentials are untouched and still work everywhere: `setToken()` and
   * these methods are two doors into the same API, not alternatives.
   */
  readonly auth = {
    /**
     * What a sign-in screen needs before anybody has signed in. Unauthenticated.
     *
     * `instanceClaimed: false` means `register()` needs no invite token and will produce an
     * admin. Deliberately not "does this handle exist" — that would be an enumeration oracle.
     */
    status: async (): Promise<AuthStatus> => {
      const response = await this.http.request('GET', '/auth/status', authStatusSchema);
      return response.data;
    },

    register: async (
      input: RegisterInput,
      options?: RequestOptions,
    ): Promise<{ principal: Principal; claimedInstance: boolean; eventSeq: bigint }> => {
      const response = await this.http.request(
        'POST',
        '/auth/register',
        registeredPrincipalWireSchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return {
        principal: decodePrincipal(response.data.principal),
        claimedInstance: response.data.claimedInstance,
        eventSeq: BigInt(response.data.eventSeq),
      };
    },

    login: async (input: LoginInput): Promise<AuthSession> => {
      const response = await this.http.request('POST', '/auth/login', authSessionWireSchema, {
        body: input,
      });
      return decodeAuthSession(response.data);
    },

    /** `everywhere: true` revokes every live session for this principal. */
    logout: async (input: Partial<LogoutInput> = {}): Promise<{ revoked: number }> => {
      const response = await this.http.request('POST', '/auth/logout', logoutResultSchema, {
        body: { everywhere: input.everywhere ?? false },
      });
      this.http.clearCookies();
      return response.data;
    },

    /** Who you are and on what. `session` is null for a bearer token and in dev mode. */
    session: async (): Promise<AuthSession> => {
      const response = await this.http.request('GET', '/auth/session', authSessionWireSchema);
      return decodeAuthSession(response.data);
    },

    sessions: async (): Promise<{ sessions: Session[]; currentSessionId: string | null }> => {
      const response = await this.http.request('GET', '/auth/sessions', sessionListWireSchema);
      return {
        sessions: response.data.sessions.map(decodeSession),
        currentSessionId: response.data.currentSessionId,
      };
    },

    revokeSession: async (id: string, options?: RequestOptions): Promise<{ revoked: boolean }> => {
      const response = await this.http.request(
        'DELETE',
        `/auth/sessions/${encodeURIComponent(id)}`,
        revokeSessionResultSchema,
        options === undefined ? {} : { options },
      );
      return response.data;
    },

    changePassword: async (input: ChangePasswordArgs): Promise<{ sessionsRevoked: number }> => {
      const response = await this.http.request(
        'POST',
        '/auth/password',
        changePasswordResultSchema,
        { body: input },
      );
      return response.data;
    },
  };

  // -------------------------------------------------------------------------
  // Invites and grants — admin
  // -------------------------------------------------------------------------

  readonly invites = {
    /**
     * Mint one. The returned `token` is the only copy: hand it over out of band.
     *
     * There is no second way to read it, by design — `Invite` has no token field, so no list or
     * get could ever grow one.
     */
    create: async (input: CreateInviteArgs, options?: RequestOptions): Promise<CreatedInvite> => {
      const response = await this.http.request('POST', '/invites', createdInviteWireSchema, {
        body: input,
        ...(options === undefined ? {} : { options }),
      });
      return {
        invite: decodeInvite(response.data.invite),
        token: response.data.token,
        eventSeq: BigInt(response.data.eventSeq),
      };
    },

    list: async (options: { status?: InviteStatus } = {}): Promise<Invite[]> => {
      const response = await this.http.request('GET', '/invites', inviteListWireSchema, {
        query: { status: options.status },
      });
      return response.data.invites.map(decodeInvite);
    },

    revoke: async (id: string, options?: RequestOptions): Promise<{ eventSeq: bigint }> => {
      const response = await this.http.request('POST', '/invites/revoke', eventAckWireSchema, {
        body: { id },
        ...(options === undefined ? {} : { options }),
      });
      return { eventSeq: BigInt(response.data.eventSeq) };
    },
  };

  /**
   * Per-subtree grants: the only thing that widens what a contractor may change.
   *
   * Additive only. There is no deny grant and `read` is not grantable, because everyone
   * authenticated reads everything — see `packages/core/src/authorize.ts`.
   */
  readonly grants = {
    create: async (input: CreatePathGrantInput, options?: RequestOptions): Promise<PathGrant> => {
      const response = await this.http.request('POST', '/grants', pathGrantWireSchema, {
        body: input,
        ...(options === undefined ? {} : { options }),
      });
      return decodePathGrant(response.data);
    },

    list: async (
      options: { principalId?: string; includeRevoked?: boolean } = {},
    ): Promise<PathGrant[]> => {
      const response = await this.http.request('GET', '/grants', pathGrantListWireSchema, {
        query: { principalId: options.principalId, includeRevoked: options.includeRevoked },
      });
      return response.data.grants.map(decodePathGrant);
    },

    revoke: async (id: string, options?: RequestOptions): Promise<{ eventSeq: bigint }> => {
      const response = await this.http.request('POST', '/grants/revoke', eventAckWireSchema, {
        body: { id },
        ...(options === undefined ? {} : { options }),
      });
      return { eventSeq: BigInt(response.data.eventSeq) };
    },
  };

  // -------------------------------------------------------------------------
  // API tokens
  // -------------------------------------------------------------------------

  /**
   * Bearer credentials, and the path scope that narrows one.
   *
   * A scope ATTENUATES: the decision is the principal's policy AND the token's scope, so a
   * scoped token held by an admin is a restricted token and there is no combination of scope
   * values that grants something its principal could not already do. That is what makes it safe
   * to hand one to an agent. `read` is not scopable — reading is open to every authenticated
   * principal in this system by design.
   *
   * A path-scoped credential may not call `create()`: the minted token would not inherit the
   * scope, so minting would be a way to shed it. Use a session or an unscoped token to mint.
   */
  readonly tokens = {
    /**
     * Mint one. The returned `token` is the only copy — nothing recovers it afterwards.
     *
     * Deliberately NOT idempotent, and `RequestOptions.idempotencyKey` is therefore ignored by
     * the server: replaying a stored response would mean the plaintext sitting in
     * `idempotency_key.response_body` for a day. A retried mint costs an unused token that
     * `list()` shows and `revoke()` kills.
     */
    create: async (
      input: IssueTokenRequest,
      options?: RequestOptions,
    ): Promise<{ apiToken: ApiToken; token: string }> => {
      const response = await this.http.request('POST', '/tokens', issuedTokenWireSchema, {
        body: input,
        ...(options === undefined ? {} : { options }),
      });
      return { apiToken: decodeApiToken(response.data.apiToken), token: response.data.token };
    },

    /** Yours by default; somebody else's is an `admin` action. Never carries a secret. */
    list: async (options: Partial<ListTokensQuery> = {}): Promise<ApiToken[]> => {
      const response = await this.http.request('GET', '/tokens', apiTokenListWireSchema, {
        query: { principalId: options.principalId, includeRevoked: options.includeRevoked },
      });
      return response.data.tokens.map(decodeApiToken);
    },

    /** `false` when it was already revoked. Effective on the next request that presents it. */
    revoke: async (id: string, options?: RequestOptions): Promise<boolean> => {
      const response = await this.http.request(
        'DELETE',
        `/tokens/${encodeURIComponent(id)}`,
        revokedTokenWireSchema,
        { ...(options === undefined ? {} : { options }) },
      );
      return response.data.revoked;
    },
  };

  // -------------------------------------------------------------------------
  // Proposals
  // -------------------------------------------------------------------------

  /**
   * The human-confirmation gate (§8.5).
   *
   * There is no `create`, and there could not be. A proposal is what an AGENT's destructive call
   * becomes: the call answers `409` with code `proposal_required`, and the persisted proposal is
   * in the error's `details.proposal` — use `proposalFromError()` to decode it. So an agent's
   * loop is:
   *
   * ```ts
   * try {
   *   await client.nodes.archive('Game.Audio');
   * } catch (error) {
   *   const proposal = proposalFromError(error);
   *   if (proposal !== null) report(`waiting on a human: ${proposal.summary}`);
   *   else throw error;
   * }
   * ```
   *
   * `approve` and `reject` are refused for any principal whose `kind` is not `human`, including
   * the agent that proposed. `withdraw` is the one decision path an agent may walk, because it
   * removes rather than applies.
   */
  readonly proposals = {
    /**
     * What is waiting on you. Defaults to `pending`, and to the whole subtree under `node`.
     *
     * Proposals are scoped by the node the operation TARGETS, so listing under `Game.Audio`
     * answers "what has been asked of this branch".
     */
    list: async (
      options: {
        node?: NodeRefLike;
        includeSubtree?: boolean;
        status?: ProposalStatus | 'all';
        proposedBy?: string;
        limit?: number;
      } = {},
    ): Promise<Proposal[]> => {
      const response = await this.http.request('GET', '/proposals', proposalListWireSchema, {
        query: {
          node: options.node === undefined ? undefined : refQuery(options.node),
          includeSubtree: options.includeSubtree,
          status: options.status,
          proposedBy: options.proposedBy,
          limit: options.limit,
        },
      });
      return response.data.proposals.map(decodeProposal);
    },

    get: async (id: string): Promise<Proposal> => {
      const response = await this.http.request(
        'GET',
        `/proposals/${encodeURIComponent(id)}`,
        proposalWireSchema,
      );
      return decodeProposal(response.data);
    },

    /**
     * Approve, and apply, in one transaction.
     *
     * Authorized as the UNDERLYING action against you, not as a generic "may you approve":
     * somebody who could not archive `Game.Audio` themselves cannot approve an agent's request
     * to. A proposal whose target has moved or been archived since it was written answers `409`.
     */
    approve: async (
      id: string,
      input: { note?: string } = {},
      options?: RequestOptions,
    ): Promise<DecidedProposal> => {
      const response = await this.http.request(
        'POST',
        `/proposals/${encodeURIComponent(id)}/approve`,
        decidedProposalWireSchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return decodeDecidedProposal(response.data);
    },

    /** Same rules, nothing applied. The note is recorded on the proposal and on the event. */
    reject: async (
      id: string,
      input: { note?: string } = {},
      options?: RequestOptions,
    ): Promise<DecidedProposal> => {
      const response = await this.http.request(
        'POST',
        `/proposals/${encodeURIComponent(id)}/reject`,
        decidedProposalWireSchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return decodeDecidedProposal(response.data);
    },

    /** Take back your own pending proposal. Only the proposer, and only while pending. */
    withdraw: async (id: string, options?: RequestOptions): Promise<DecidedProposal> => {
      const response = await this.http.request(
        'POST',
        `/proposals/${encodeURIComponent(id)}/withdraw`,
        decidedProposalWireSchema,
        { body: {}, ...(options === undefined ? {} : { options }) },
      );
      return decodeDecidedProposal(response.data);
    },
  };

  // -------------------------------------------------------------------------
  // Facets
  // -------------------------------------------------------------------------

  readonly facets = {
    /**
     * Every facet that applies to a node, each saying where it came from.
     *
     * Authored rows, values inherited from ancestors (with the ancestor in `source`), and this
     * node's own negations, in one list. Filter on `origin` for the narrower questions: the
     * effective set is `origin !== 'negated'`, and what this node itself asserts is
     * `origin !== 'inherited'`.
     */
    list: async (ref: NodeRefLike): Promise<ResolvedFacet[]> => {
      const response = await this.http.request(
        'GET',
        `/nodes/${refSegment(ref)}/facets`,
        facetListWireSchema,
      );
      return response.data.facets.map(decodeResolvedFacet);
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
  // Lenses
  // -------------------------------------------------------------------------

  /**
   * Saved queries that are nodes (§4).
   *
   * There is no `rename`, no `move`, and no `setTitle` here on purpose: a lens IS a node, so
   * those are `client.nodes.rename`, `client.nodes.move`, and `client.nodes.patch`, and they
   * already work on one. What this namespace owns is the query, the grouping, the pinned flag,
   * and running it.
   */
  readonly lenses = {
    list: async (
      query: { pinnedOnly?: boolean; includeArchived?: boolean } = {},
    ): Promise<Lens[]> => {
      const response = await this.http.request('GET', '/lenses', lensListWireSchema, {
        query: { pinnedOnly: query.pinnedOnly, includeArchived: query.includeArchived },
      });
      return response.data.lenses.map(decodeLens);
    },

    get: async (ref: NodeRefLike): Promise<Lens> => {
      const response = await this.http.request('GET', `/lenses/${refSegment(ref)}`, lensWireSchema);
      return decodeLens(response.data);
    },

    create: async (
      input: CreateLensInput,
      options?: RequestOptions,
    ): Promise<{ lens: Lens; channelId: string; eventSeq: bigint }> => {
      const response = await this.http.request('POST', '/lenses', createdLensWireSchema, {
        body: input,
        ...(options === undefined ? {} : { options }),
      });
      return {
        lens: decodeLens(response.data.lens),
        channelId: response.data.channelId,
        eventSeq: BigInt(response.data.eventSeq),
      };
    },

    update: async (
      ref: NodeRefLike,
      input: UpdateLensInput,
      options?: RequestOptions,
    ): Promise<{ lens: Lens; eventSeq: bigint }> => {
      const response = await this.http.request(
        'PATCH',
        `/lenses/${refSegment(ref)}`,
        updatedLensWireSchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return { lens: decodeLens(response.data.lens), eventSeq: BigInt(response.data.eventSeq) };
    },

    /** Soft archive, through the node path. Undo with `client.nodes.unarchive`. */
    archive: async (
      ref: NodeRefLike,
      options?: RequestOptions,
    ): Promise<{ node: Node; archived: number; eventSeq: bigint }> => {
      const response = await this.http.request(
        'DELETE',
        `/lenses/${refSegment(ref)}`,
        archivedNodesWireSchema,
        options === undefined ? {} : { options },
      );
      return {
        node: decodeNode(response.data.node),
        archived: response.data.archived,
        eventSeq: BigInt(response.data.eventSeq),
      };
    },

    /**
     * Run it.
     *
     * `rollup` and `groups` cover the whole match set; `rows` are one page of it. Check
     * `unsupported` before presenting the result: a non-empty list means those clauses were not
     * applied and what came back is a superset of what was asked for.
     */
    evaluate: async (
      ref: NodeRefLike,
      query: { limit?: number; cursor?: string; includeArchived?: boolean } = {},
    ): Promise<LensEvaluation> => {
      const response = await this.http.request(
        'GET',
        `/lenses/${refSegment(ref)}/evaluate`,
        lensEvaluationWireSchema,
        {
          query: {
            limit: query.limit,
            cursor: query.cursor,
            includeArchived: query.includeArchived,
          },
        },
      );
      return decodeLensEvaluation(response.data);
    },
  };

  // -------------------------------------------------------------------------
  // Chat
  // -------------------------------------------------------------------------

  /**
   * A node's channel.
   *
   * Every method takes a node — a UUID, a dot path, or a `NodeRef` — because `channel.id IS
   * node.id` and there is no channel identifier to hold instead. The page-returning methods hand
   * back an opaque `nextCursor`; feed it straight back as `cursor` and never parse it (`page.ts`
   * in `@lattice/schema` says why).
   */
  readonly chat = {
    /**
     * Post a message.
     *
     * `references` comes back resolved and `unresolvedReferences` lists the `#path` tokens that
     * matched no node — the composer needs both, because a mention typo is the single most likely
     * thing to go wrong with chat and finding out on the next page load is finding out too late.
     */
    post: async (
      input: Omit<PostMessageInput, 'channel'> & { channel: NodeRefLike },
      options?: RequestOptions,
    ): Promise<PostedMessage> => {
      const response = await this.http.request('POST', '/messages', postedMessageWireSchema, {
        body: { ...input, channel: toNodeRef(input.channel) },
        ...(options === undefined ? {} : { options }),
      });
      return {
        message: decodeMessage(response.data.message),
        references: response.data.references.map(decodeOutboundReference),
        unresolvedReferences: response.data.unresolvedReferences,
        eventSeq: BigInt(response.data.eventSeq),
      };
    },

    /** Replace a message's body. The author's own only. */
    edit: async (
      id: string,
      body: MessageBody,
      options?: RequestOptions,
    ): Promise<EditedMessage> => {
      const response = await this.http.request(
        'PATCH',
        `/messages/${encodeURIComponent(id)}`,
        editedMessageWireSchema,
        { body: { body }, ...(options === undefined ? {} : { options }) },
      );
      return {
        message: decodeMessage(response.data.message),
        references: response.data.references.map(decodeOutboundReference),
        unresolvedReferences: response.data.unresolvedReferences,
        eventSeqs: response.data.eventSeqs.map((seq) => BigInt(seq)),
      };
    },

    /** Soft delete. The author's own, or an admin's call. */
    delete: async (id: string, options?: RequestOptions): Promise<bigint> => {
      const response = await this.http.request(
        'DELETE',
        `/messages/${encodeURIComponent(id)}`,
        eventAckWireSchema,
        options === undefined ? {} : { options },
      );
      return BigInt(response.data.eventSeq);
    },

    get: async (id: string): Promise<Message> => {
      const response = await this.http.request(
        'GET',
        `/messages/${encodeURIComponent(id)}`,
        messageWireSchema,
      );
      return decodeMessage(response.data);
    },

    /** Pin a message as a Decision. `write` on the node, not `post` — see the route description. */
    decide: async (
      id: string,
      input: { note?: string; supersedes?: string } = {},
      options?: RequestOptions,
    ): Promise<DecidedMessage> => {
      const response = await this.http.request(
        'POST',
        `/messages/${encodeURIComponent(id)}/decide`,
        decidedMessageWireSchema,
        { body: input, ...(options === undefined ? {} : { options }) },
      );
      return decodeDecided(response.data);
    },

    undecide: async (id: string, options?: RequestOptions): Promise<DecidedMessage> => {
      const response = await this.http.request(
        'POST',
        `/messages/${encodeURIComponent(id)}/undecide`,
        decidedMessageWireSchema,
        { body: {}, ...(options === undefined ? {} : { options }) },
      );
      return decodeDecided(response.data);
    },

    /** One page of a channel. Omit `threadTs` for the top level, supply it for that thread. */
    messages: async (
      ref: NodeRefLike,
      query: {
        limit?: number;
        cursor?: string;
        order?: PageOrder;
        threadTs?: string;
        includeDeleted?: boolean;
      } = {},
    ): Promise<MessagePage> => {
      const response = await this.http.request(
        'GET',
        `/nodes/${refSegment(ref)}/messages`,
        messagePageWireSchema,
        { query: { ...query } },
      );
      return {
        messages: response.data.messages.map(decodeMessage),
        nextCursor: response.data.nextCursor,
        hasMore: response.data.hasMore,
      };
    },

    decisions: async (
      ref: NodeRefLike,
      query: {
        limit?: number;
        cursor?: string;
        includeDescendants?: boolean;
        includeSuperseded?: boolean;
      } = {},
    ): Promise<DecisionPage> => {
      const response = await this.http.request(
        'GET',
        `/nodes/${refSegment(ref)}/decisions`,
        decisionPageWireSchema,
        {
          query: {
            limit: query.limit,
            cursor: query.cursor,
            includeDescendants: query.includeDescendants,
            includeSuperseded: query.includeSuperseded,
          },
        },
      );
      return {
        decisions: response.data.decisions.map(decodeMessage),
        nextCursor: response.data.nextCursor,
        hasMore: response.data.hasMore,
      };
    },

    /** What has been said about this node, from any channel in the tree. */
    inboundReferences: async (
      ref: NodeRefLike,
      query: { limit?: number; cursor?: string; includeDescendants?: boolean } = {},
    ): Promise<InboundReferencePage> => {
      const response = await this.http.request(
        'GET',
        `/nodes/${refSegment(ref)}/references`,
        inboundReferencePageWireSchema,
        {
          query: {
            limit: query.limit,
            cursor: query.cursor,
            includeDescendants: query.includeDescendants,
          },
        },
      );
      return {
        references: response.data.references.map(decodeInboundReference),
        nextCursor: response.data.nextCursor,
        hasMore: response.data.hasMore,
      };
    },

    /** The nodes one message mentions. */
    outboundReferences: async (id: string): Promise<OutboundReference[]> => {
      const response = await this.http.request(
        'GET',
        `/messages/${encodeURIComponent(id)}/references`,
        outboundReferenceListWireSchema,
      );
      return response.data.references.map(decodeOutboundReference);
    },

    /**
     * Recent activity across a node's subtree.
     *
     * A read-side view, never a merge: the parent's own channel stays exactly its own whether or
     * not the digest is on. `digestDescendants` on the response reports whether this node opted
     * in, which is what tells a client to merge the rollup into its channel view by default.
     */
    digest: async (
      ref: NodeRefLike,
      query: {
        limit?: number;
        cursor?: string;
        descendantsOnly?: boolean;
        includeDeleted?: boolean;
      } = {},
    ): Promise<DigestPage> => {
      const response = await this.http.request(
        'GET',
        `/nodes/${refSegment(ref)}/digest`,
        digestPageWireSchema,
        {
          query: {
            limit: query.limit,
            cursor: query.cursor,
            descendantsOnly: query.descendantsOnly,
            includeDeleted: query.includeDeleted,
          },
        },
      );
      return {
        entries: response.data.entries.map(decodeDigestEntry),
        digestDescendants: response.data.digestDescendants,
        nextCursor: response.data.nextCursor,
        hasMore: response.data.hasMore,
      };
    },

    channelSettings: async (ref: NodeRefLike): Promise<ChannelSettings> => {
      const response = await this.http.request(
        'GET',
        `/nodes/${refSegment(ref)}/channel`,
        channelSettingsWireSchema,
      );
      return decodeChannelSettings(response.data);
    },

    setDigest: async (
      input: Omit<SetChannelDigestInput, 'node'> & { node: NodeRefLike },
      options?: RequestOptions,
    ): Promise<{ settings: ChannelSettings; eventSeq: bigint }> => {
      const response = await this.http.request(
        'POST',
        '/channels/digest',
        channelSettingsChangeWireSchema,
        {
          body: { ...input, node: toNodeRef(input.node) },
          ...(options === undefined ? {} : { options }),
        },
      );
      return {
        settings: decodeChannelSettings(response.data.settings),
        eventSeq: BigInt(response.data.eventSeq),
      };
    },

    /** Move your read cursor. Omit `messageId` for "everything currently in this channel". */
    markRead: async (
      input: Omit<MarkChannelReadInput, 'channel'> & { channel: NodeRefLike },
      options?: RequestOptions,
    ): Promise<ReadReceipt> => {
      const response = await this.http.request('POST', '/channels/read', readReceiptWireSchema, {
        body: { ...input, channel: toNodeRef(input.channel) },
        ...(options === undefined ? {} : { options }),
      });
      return {
        channelId: response.data.channelId,
        lastReadAt: new Date(response.data.lastReadAt),
        lastReadMessageId: response.data.lastReadMessageId,
        unread: response.data.unread,
      };
    },

    /** Every channel you are behind on. Unpaginated and capped. */
    unread: async (query: { under?: string; limit?: number } = {}): Promise<ChannelUnread[]> => {
      const response = await this.http.request('GET', '/unread', unreadListWireSchema, {
        query: { under: query.under, limit: query.limit },
      });
      return response.data.channels.map(decodeChannelUnread);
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

/**
 * Two argument types taken as a schema's INPUT rather than its output.
 *
 * `CreateInviteInput` and `ChangePasswordInput` are `z.infer`, which is the shape AFTER Zod
 * applies defaults — so a caller would have to pass `expiresInDays` and `revokeOtherSessions`
 * explicitly to satisfy the type, which is precisely what having a default is supposed to avoid.
 * `z.input` is the shape a caller actually writes.
 */
type CreateInviteArgs = z.input<typeof createInviteInputSchema>;
type ChangePasswordArgs = z.input<typeof changePasswordInputSchema>;

/**
 * Three response shapes that exist only as a route's return value.
 *
 * They are declared here rather than in `@lattice/schema` because nothing decodes them — no
 * `Date`, no `bigint`, no domain object — so a wire schema and a codec pair would be two more
 * names for `{ revoked: number }`. Anything a client has to decode lives in the schema package.
 */
const logoutResultSchema = z.object({ revoked: z.number().int().min(0) });
const revokeSessionResultSchema = z.object({ revoked: z.boolean() });
const changePasswordResultSchema = z.object({ sessionsRevoked: z.number().int().min(0) });

/** Both decision endpoints answer with the same shape. */
function decodeDecided(wire: {
  message: MessageWire;
  superseded: MessageWire | null;
  eventSeq: string;
}): DecidedMessage {
  return {
    message: decodeMessage(wire.message),
    superseded: wire.superseded === null ? null : decodeMessage(wire.superseded),
    eventSeq: BigInt(wire.eventSeq),
  };
}

/** All three decision endpoints answer with the same shape. */
function decodeDecidedProposal(wire: DecidedProposalWire): DecidedProposal {
  return {
    proposal: decodeProposal(wire.proposal),
    eventSeqs: wire.eventSeqs.map((seq) => BigInt(seq)),
  };
}

function decodeAuthSession(wire: AuthSessionWire): AuthSession {
  return {
    principal: decodePrincipal(wire.principal),
    session: wire.session === null ? null : decodeSession(wire.session),
  };
}

/** The OpenAPI document is not modelled as a Zod schema; it is passed through unvalidated. */
const passthroughSchema = {
  parse: (value: unknown): unknown => value,
};
