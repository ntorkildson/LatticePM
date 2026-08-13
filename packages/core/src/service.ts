import type { Database, Executor } from '@lattice/db';
import {
  addFacetValuesInputSchema,
  archiveNodeInputSchema,
  createEdgeInputSchema,
  createFacetKeyInputSchema,
  createLensInputSchema,
  evaluateLensQuerySchema,
  listLensesQuerySchema,
  updateLensInputSchema,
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
  changePasswordInputSchema,
  createInviteInputSchema,
  createPathGrantInputSchema,
  listInvitesQuerySchema,
  listPathGrantsQuerySchema,
  listPrincipalsQuerySchema,
  loginInputSchema,
  logoutInputSchema,
  registerInputSchema,
  revokeInviteInputSchema,
  revokePathGrantInputSchema,
  setPrincipalDisabledInputSchema,
  setPrincipalRoleInputSchema,
  approveProposalInputSchema,
  listProposalsQuerySchema,
  rejectProposalInputSchema,
  withdrawProposalInputSchema,
  channelDigestQuerySchema,
  decideMessageInputSchema,
  deleteMessageInputSchema,
  editMessageInputSchema,
  listChannelMessagesQuerySchema,
  listDecisionsQuerySchema,
  listInboundReferencesQuerySchema,
  listUnreadQuerySchema,
  markChannelReadInputSchema,
  postMessageInputSchema,
  setChannelDigestInputSchema,
  undecideMessageInputSchema,
  type ChannelSettings,
  type ChannelUnread,
  type DecisionPage,
  type DigestPage,
  type InboundReferencePage,
  type Message,
  type MessagePage,
  type OutboundReference,
  type CreatedInvite,
  type Event,
  type Invite,
  type PathGrant,
  type Proposal,
  type Session,
  type FacetVocabularyEntry,
  type Lens,
  type LensEvaluation,
  type Node,
  type ResolvedFacet,
  type NodeKind,
  type NodeRef,
  type Edge,
  type Principal,
  type ResolvedNode,
  type SubtreeNode,
} from '@lattice/schema';
import { rolePolicy, scopedAuthorizer, type Authorizer, type LiveGrant } from './authorize.js';
import {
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
  type LoginResult,
  type RegisteredPrincipal,
  type SessionMeta,
} from './accounts.js';
import {
  createPathGrant,
  listPathGrants,
  loadLiveGrants,
  revokePathGrant,
  type GrantChange,
} from './grants.js';
import { createInvite, listInvites, revokeInvite } from './invites.js';
import {
  getChannelDigest,
  getChannelSettings,
  listUnread,
  markChannelRead,
  setChannelDigest,
  type ReadReceipt,
} from './channels.js';
import {
  decideMessage,
  deleteMessage,
  editMessage,
  getMessage,
  listChannelMessages,
  listDecisions,
  listInboundReferences,
  listOutboundReferences,
  postMessage,
  undecideMessage,
  type DecidedMessage,
  type EditedMessage,
  type PostedMessage,
} from './messages.js';
import { getNodeBrief, type NodeBrief, type NodeBriefOptions } from './brief.js';
import { authorize, toCaller, type Actor, type OperationContext } from './context.js';
import {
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
import { ProposalRequiredError } from './proposal-gate.js';
import { readNodeCorpus, type NodeCorpus } from './corpus.js';
import {
  createEdge,
  deleteEdge,
  listEdges,
  type CreatedEdge,
  type ListEdgesOptions,
} from './edges.js';
import {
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
  resolveNodeRef,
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
   * Override the policy.
   *
   * Omitted — which is what production does — every operation gets `rolePolicy()` bound to the
   * calling principal's live path grants. Supplied, the given authorizer is used verbatim for
   * every operation and no grants are loaded: that is how the deny-all sweep in
   * `test/authorize.test.ts` proves the seam is consulted, and how a deployment that has never
   * invited anybody can ask for `allowAllAuthenticated` by name.
   */
  authorizer?: Authorizer;
}

export class LatticeService {
  readonly #db: Database;
  /** Null means "build the real policy per operation". See `LatticeServiceOptions.authorizer`. */
  readonly #authorizer: Authorizer | null;
  /**
   * Per-instance, in-process, and therefore per-server-process. See `LoginThrottle` for what
   * that does and does not protect.
   */
  readonly #loginThrottle = new LoginThrottle();

  constructor(options: LatticeServiceOptions) {
    this.#db = options.db;
    this.#authorizer = options.authorizer ?? null;
  }

  /**
   * Build the context an operation runs in, loading the policy's inputs once.
   *
   * Async because a contractor's decision depends on their live `path_grant` rows and
   * `Authorizer` is synchronous by design — the call sites inside this package call it in the
   * middle of transactions, and an async seam would put a round trip on every read in the
   * system. So the grants are loaded here, once, and bound into the authorizer. An admin or a
   * member never causes that query: their decisions do not read a grant.
   *
   * TWO LAYERS, IN THIS ORDER. First the principal's policy — role plus grants, or the injected
   * override — and then, if the credential carried one, the token scope wrapped around it. The
   * wrapping is what makes attenuation unconditional: `scopedAuthorizer` can only turn an allow
   * into a denial, so there is no base policy and no override that a scope can widen. That is
   * why the scope is applied even when `options.authorizer` was supplied — a test that injects
   * `allowAllAuthenticated` and presents a scoped token still gets a restricted authorizer, and
   * a deployment cannot accidentally configure attenuation away.
   */
  async context(actor: Actor, exec: Executor = this.#db): Promise<OperationContext> {
    const { principal, scope } = toCaller(actor);
    if (this.#authorizer !== null) {
      return { exec, principal, authorizer: scopedAuthorizer(this.#authorizer, scope) };
    }
    const grants =
      principal.role === 'contractor' ? await loadLiveGrants(exec, principal.id) : EMPTY_GRANTS;
    return { exec, principal, authorizer: scopedAuthorizer(rolePolicy(grants), scope) };
  }

  /**
   * Run an operation in one transaction, and turn a gated one into a proposal.
   *
   * The proposal handling is here rather than in the gate for a reason the gate's header spells
   * out: the proposal has to OUTLIVE the transaction it prevented. `requireProposal` throws
   * before the operation's first write, this lets that transaction roll back, and then a second
   * transaction persists the proposal, announces it in the target node's channel, and re-throws
   * the same refusal now carrying the row. `ProposalApplyFailure` gets the mirror treatment: an
   * approved proposal whose operation raised must leave `status = 'failed'` and the message
   * behind, which the doomed transaction cannot do.
   *
   * Both branches are no-ops for every human caller and for every non-destructive operation, so
   * the ordinary path is exactly the M2 one plus a `catch` that never fires.
   */
  async transaction<T>(actor: Actor, fn: (ctx: OperationContext) => Promise<T>): Promise<T> {
    try {
      // The grants are loaded inside the transaction, so a decision and the write it permits see
      // the same snapshot of `path_grant`.
      return await this.#db.transaction(async (tx) => fn(await this.context(actor, tx)));
    } catch (error) {
      if (error instanceof ProposalRequiredError && error.proposal === null) {
        throw await this.#persistProposal(actor, error);
      }
      if (error instanceof ProposalApplyFailure) {
        await this.#db.transaction(async (tx) =>
          recordProposalFailure(await this.context(actor, tx), error),
        );
        throw error.cause;
      }
      throw error;
    }
  }

  /** Write the proposal a gate refused to perform, and return the refusal that carries it. */
  async #persistProposal(
    actor: Actor,
    refusal: ProposalRequiredError,
  ): Promise<ProposalRequiredError> {
    const proposal = await this.#db.transaction(async (tx) => {
      const ctx = await this.context(actor, tx);
      const target = (await resolveNodeRef(tx, { id: refusal.targetNodeId })).node;
      return createProposal(ctx, {
        operation: refusal.operation,
        params: refusal.params,
        target,
      });
    });
    return refusal.withProposal(proposal);
  }

  // -------------------------------------------------------------------------
  // Nodes — reads
  // -------------------------------------------------------------------------

  /** By id, or by path with alias resolution (§7.3). */
  async getNode(actor: Actor, ref: NodeRef): Promise<ResolvedNode> {
    return getNode(await this.context(actor), nodeRefSchema.parse(ref));
  }

  async listChildren(
    actor: Actor,
    ref: NodeRef,
    options?: Partial<{ includeArchived: boolean }>,
  ): Promise<Node[]> {
    return listChildren(
      await this.context(actor),
      nodeRefSchema.parse(ref),
      listChildrenOptionsSchema.parse(options ?? {}),
    );
  }

  async listRoots(actor: Actor, options?: Partial<{ includeArchived: boolean }>): Promise<Node[]> {
    return listRoots(await this.context(actor), listChildrenOptionsSchema.parse(options ?? {}));
  }

  async getSubtree(
    actor: Actor,
    ref: NodeRef,
    options?: Partial<{ depth: number; includeArchived: boolean }>,
  ): Promise<SubtreeNode[]> {
    return getSubtree(
      await this.context(actor),
      nodeRefSchema.parse(ref),
      getSubtreeOptionsSchema.parse(options ?? {}),
    );
  }

  /**
   * The orienting read (§8.4): objective, state, assignee, facets, children by category, open
   * blockers, and recent activity, in one call. Shaped and capped, never a dump.
   */
  async getNodeBrief(actor: Actor, ref: NodeRef, options?: NodeBriefOptions): Promise<NodeBrief> {
    return getNodeBrief(await this.context(actor), nodeRefSchema.parse(ref), options ?? {});
  }

  /**
   * The whole node corpus and the `event.seq` it was read at, for a search index (§6.3).
   *
   * Not a query: it takes no filter and returns everything, because the thing that filters is
   * `@lattice/search` and it does so over documents, not over SQL. Authorised as an ordinary
   * read, so an index built from it inherits the same door every other read passes through.
   */
  async readNodeCorpus(actor: Actor): Promise<NodeCorpus> {
    return readNodeCorpus(await this.context(actor));
  }

  // -------------------------------------------------------------------------
  // Nodes — writes
  // -------------------------------------------------------------------------

  async createNode(actor: Actor, input: unknown): Promise<CreatedNode> {
    const parsed = createNodeInputSchema.parse(input);
    return this.transaction(actor, (ctx) => createNode(ctx, parsed));
  }

  async moveNode(actor: Actor, input: unknown): Promise<MovedNode> {
    const parsed = moveNodeInputSchema.parse(input);
    return this.transaction(actor, (ctx) => moveNode(ctx, parsed));
  }

  async renameNode(actor: Actor, input: unknown): Promise<MovedNode> {
    const parsed = renameNodeInputSchema.parse(input);
    return this.transaction(actor, (ctx) => renameNode(ctx, parsed));
  }

  async archiveNode(actor: Actor, input: unknown): Promise<ArchivedNodes> {
    const parsed = archiveNodeInputSchema.parse(input);
    return this.transaction(actor, (ctx) => archiveNode(ctx, parsed));
  }

  /** Undo an archive: restores exactly the rows that one archive call archived. */
  async unarchiveNode(actor: Actor, input: unknown): Promise<UnarchivedNodes> {
    const parsed = unarchiveNodeInputSchema.parse(input);
    return this.transaction(actor, (ctx) => unarchiveNode(ctx, parsed));
  }

  async setState(actor: Actor, input: unknown): Promise<StateChange> {
    const parsed = setStateInputSchema.parse(input);
    return this.transaction(actor, (ctx) => setState(ctx, parsed));
  }

  /** Title, objective, body, assignee, progress, `ext`, state, and slug — in one transaction. */
  async patchNode(actor: Actor, ref: NodeRef, patch: unknown): Promise<PatchedNode> {
    const parsedRef = nodeRefSchema.parse(ref);
    const parsed = patchNodeInputSchema.parse(patch);
    return this.transaction(actor, (ctx) => patchNode(ctx, parsedRef, parsed));
  }

  // -------------------------------------------------------------------------
  // Facets
  // -------------------------------------------------------------------------

  async setFacet(actor: Actor, input: unknown): Promise<FacetChange> {
    const parsed = setFacetInputSchema.parse(input);
    return this.transaction(actor, (ctx) => setFacet(ctx, parsed));
  }

  async removeFacet(actor: Actor, input: unknown): Promise<{ eventSeq: bigint }> {
    const parsed = removeFacetInputSchema.parse(input);
    return this.transaction(actor, (ctx) => removeFacet(ctx, parsed));
  }

  /** Every facet that applies to a node — authored, inherited, and negated — with its origin. */
  async listFacets(actor: Actor, ref: NodeRef): Promise<ResolvedFacet[]> {
    return listFacets(await this.context(actor), nodeRefSchema.parse(ref));
  }

  // -------------------------------------------------------------------------
  // Edges
  // -------------------------------------------------------------------------

  async createEdge(actor: Actor, input: unknown): Promise<CreatedEdge> {
    const parsed = createEdgeInputSchema.parse(input);
    return this.transaction(actor, (ctx) => createEdge(ctx, parsed));
  }

  async deleteEdge(actor: Actor, id: string): Promise<{ eventSeq: bigint }> {
    const parsed = uuidSchema.parse(id);
    return this.transaction(actor, (ctx) => deleteEdge(ctx, parsed));
  }

  async listEdges(actor: Actor, ref: NodeRef, options?: ListEdgesOptions): Promise<Edge[]> {
    return listEdges(await this.context(actor), nodeRefSchema.parse(ref), options);
  }

  // -------------------------------------------------------------------------
  // Lenses (§4)
  // -------------------------------------------------------------------------
  //
  // A lens IS a node, so most of what a client wants to do to one is already a node method:
  // renaming it is `renameNode`, moving it is `moveNode`, editing its title or objective is
  // `patchNode`, and talking about it is `postMessage` on its channel. What is here is the four
  // things that are about the *query*, plus the evaluation.
  //
  // There is deliberately no `deleteLens`. `archiveLens` goes straight to `archiveNode`, gate
  // and undo included; a second removal path with its own rules is exactly the drift the node
  // operations exist to prevent.

  async createLens(actor: Actor, input: unknown): Promise<CreatedLens> {
    const parsed = createLensInputSchema.parse(input);
    return this.transaction(actor, (ctx) => createLens(ctx, parsed));
  }

  async updateLens(actor: Actor, ref: NodeRef, input: unknown): Promise<UpdatedLens> {
    const parsedRef = nodeRefSchema.parse(ref);
    const parsed = updateLensInputSchema.parse(input);
    return this.transaction(actor, (ctx) => updateLens(ctx, parsedRef, parsed));
  }

  /** Archive a lens. The node archive path, so an agent gets a proposal exactly as elsewhere. */
  async archiveLens(actor: Actor, ref: NodeRef): Promise<ArchivedNodes> {
    const parsedRef = nodeRefSchema.parse(ref);
    return this.transaction(actor, (ctx) => archiveLens(ctx, parsedRef));
  }

  async getLens(actor: Actor, ref: NodeRef): Promise<Lens> {
    return getLens(await this.context(actor), nodeRefSchema.parse(ref));
  }

  async listLenses(actor: Actor, query?: unknown): Promise<Lens[]> {
    const parsed = listLensesQuerySchema.parse(query ?? {});
    return listLenses(await this.context(actor), parsed);
  }

  /**
   * Run a lens: matching nodes with their state, cross-discipline rollups, and groups.
   *
   * Takes a saved lens or an inline query, because `lens_eval` over MCP accepts both and an
   * agent that has to save a lens before it can ask a question would save a lot of lenses. The
   * two go through identical machinery — expansion, the lens-exclusion rule, the planner, the
   * same three queries — so an inline query is a lens that was never written down rather than a
   * second evaluator.
   */
  async evaluateLens(actor: Actor, target: LensTarget, query?: unknown): Promise<LensEvaluation> {
    const parsed = evaluateLensQuerySchema.parse(query ?? {});
    return evaluateLens(await this.context(actor), target, parsed);
  }

  // -------------------------------------------------------------------------
  // Workflows
  // -------------------------------------------------------------------------

  async getWorkflow(actor: Actor, id: string): Promise<Workflow> {
    authorize(await this.context(actor), 'read', null);
    return loadWorkflow(this.#db, id);
  }

  async getWorkflowByKey(actor: Actor, key: string): Promise<Workflow> {
    authorize(await this.context(actor), 'read', null);
    return loadWorkflowByKey(this.#db, key);
  }

  async listWorkflows(actor: Actor): Promise<Workflow[]> {
    authorize(await this.context(actor), 'read', null);
    return listWorkflows(this.#db);
  }

  async createWorkflow(actor: Actor, input: unknown): Promise<Workflow> {
    const parsed = createWorkflowInputSchema.parse(input);
    return this.transaction(actor, (ctx) => createWorkflow(ctx, parsed));
  }

  async updateWorkflow(actor: Actor, id: string, input: unknown): Promise<Workflow> {
    const workflowId = uuidSchema.parse(id);
    const parsed = updateWorkflowInputSchema.parse(input);
    return this.transaction(actor, (ctx) => updateWorkflow(ctx, workflowId, parsed));
  }

  // -------------------------------------------------------------------------
  // Node kinds and the facet vocabulary
  // -------------------------------------------------------------------------

  async listNodeKinds(actor: Actor): Promise<NodeKind[]> {
    authorize(await this.context(actor), 'read', null);
    return listNodeKinds(this.#db);
  }

  async createNodeKind(actor: Actor, input: unknown): Promise<NodeKind> {
    const parsed = createNodeKindInputSchema.parse(input);
    return this.transaction(actor, (ctx) => createNodeKind(ctx, parsed));
  }

  /**
   * The principal directory.
   *
   * Assignment is by UUID and humans pick by name, so every client that can set an assignee
   * needs this list. It is a read like any other and goes through the same authorization seam.
   */
  async listPrincipals(actor: Actor, query?: unknown): Promise<Principal[]> {
    authorize(await this.context(actor), 'read', null);
    const parsed = listPrincipalsQuerySchema.parse(query ?? {});
    return listPrincipals(this.#db, {
      includeDisabled: parsed.includeDisabled,
      ...(parsed.role === undefined ? {} : { role: parsed.role }),
    });
  }

  async listFacetVocabulary(actor: Actor): Promise<FacetVocabularyEntry[]> {
    authorize(await this.context(actor), 'read', null);
    return listFacetVocabulary(this.#db);
  }

  async createFacetKey(actor: Actor, input: unknown): Promise<FacetVocabularyEntry> {
    const parsed = createFacetKeyInputSchema.parse(input);
    return this.transaction(actor, (ctx) => createFacetKey(ctx, parsed));
  }

  async addFacetValues(actor: Actor, key: string, input: unknown): Promise<FacetVocabularyEntry> {
    const parsed = addFacetValuesInputSchema.parse(input);
    return this.transaction(actor, (ctx) => addFacetValues(ctx, key, parsed));
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  /**
   * The change feed. Ascending by `seq`, which is the cursor the WebSocket adapter, the
   * `/events` endpoint, and an agent's `changelog` tool all resume from.
   */
  async listEvents(actor: Actor, options?: ListEventsFilter): Promise<Event[]> {
    authorize(await this.context(actor), 'read', null);
    return listEvents(this.#db, options ?? {});
  }

  /** Hydration for the realtime adapter, whose `NOTIFY` payloads carry an envelope only. */
  async getEventsBySeq(actor: Actor, seqs: readonly bigint[]): Promise<Event[]> {
    authorize(await this.context(actor), 'read', null);
    return getEventsBySeq(this.#db, seqs);
  }

  /** Highest issued `seq`, or null on an empty log. */
  async maxEventSeq(actor: Actor): Promise<bigint | null> {
    authorize(await this.context(actor), 'read', null);
    return maxEventSeq(this.#db);
  }

  // -------------------------------------------------------------------------
  // Auth — the two methods with no actor
  // -------------------------------------------------------------------------
  //
  // `register` and `login` take no `Principal`, unlike every other method on this class. That is
  // not an omission to be tidied up later: they are the operations that PRODUCE a principal, and
  // giving them a caller would mean inventing one. Every other method below them takes an actor
  // and authorizes.

  /** Has anybody claimed this instance? The one fact an unauthenticated client may learn. */
  async isInstanceClaimed(): Promise<boolean> {
    return isInstanceClaimed(this.#db);
  }

  /**
   * Create an account and sign it in.
   *
   * With `instance_claim` empty this needs no invite and produces an admin; after that it needs
   * a live invite and takes its role from it. One transaction either way.
   */
  async register(input: unknown, meta: SessionMeta = {}): Promise<RegisteredPrincipal> {
    const parsed = registerInputSchema.parse(input);
    return this.#db.transaction(async (tx) => registerPrincipal(tx, parsed, meta));
  }

  /**
   * Verify a handle and password and open a session.
   *
   * Returns a result rather than throwing, because the refusal belongs to the adapter: a 401
   * with an envelope over HTTP, something else anywhere else. The throttle is this service
   * instance's, and is in-process only — see `LoginThrottle`.
   */
  async login(input: unknown, meta: SessionMeta = {}): Promise<LoginResult> {
    const parsed = loginInputSchema.parse(input);
    return login(this.#db, parsed, this.#loginThrottle, meta);
  }

  // -------------------------------------------------------------------------
  // Auth — your own account
  // -------------------------------------------------------------------------

  async logout(
    actor: Actor,
    input: unknown,
    currentSessionId: string | null,
  ): Promise<{ revoked: number }> {
    const parsed = logoutInputSchema.parse(input);
    return this.transaction(actor, (ctx) => logout(ctx, parsed, currentSessionId));
  }

  async listSessions(actor: Actor): Promise<Session[]> {
    return listOwnSessions(await this.context(actor));
  }

  async revokeSession(actor: Actor, id: string): Promise<{ revoked: boolean }> {
    const parsed = uuidSchema.parse(id);
    return this.transaction(actor, (ctx) => revokeOwnSession(ctx, parsed));
  }

  async changePassword(
    actor: Actor,
    input: unknown,
    currentSessionId: string | null,
  ): Promise<{ sessionsRevoked: number }> {
    const parsed = changePasswordInputSchema.parse(input);
    return this.transaction(actor, (ctx) => changePassword(ctx, parsed, currentSessionId));
  }

  // -------------------------------------------------------------------------
  // Auth — invites, roles, and grants. All `admin`.
  // -------------------------------------------------------------------------

  async createInvite(actor: Actor, input: unknown): Promise<CreatedInvite> {
    const parsed = createInviteInputSchema.parse(input);
    return this.transaction(actor, (ctx) => createInvite(ctx, parsed));
  }

  async listInvites(actor: Actor, query?: unknown): Promise<Invite[]> {
    const parsed = listInvitesQuerySchema.parse(query ?? {});
    return listInvites(await this.context(actor), parsed);
  }

  async revokeInvite(actor: Actor, input: unknown): Promise<{ invite: Invite; eventSeq: bigint }> {
    const parsed = revokeInviteInputSchema.parse(input);
    return this.transaction(actor, (ctx) => revokeInvite(ctx, parsed));
  }

  async setPrincipalRole(
    actor: Actor,
    input: unknown,
  ): Promise<{ principal: Principal; eventSeq: bigint }> {
    const parsed = setPrincipalRoleInputSchema.parse(input);
    return this.transaction(actor, (ctx) => setPrincipalRole(ctx, parsed));
  }

  async setPrincipalDisabled(
    actor: Actor,
    input: unknown,
  ): Promise<{ principal: Principal; sessionsRevoked: number; eventSeq: bigint }> {
    const parsed = setPrincipalDisabledInputSchema.parse(input);
    return this.transaction(actor, (ctx) => setPrincipalDisabled(ctx, parsed));
  }

  // -------------------------------------------------------------------------
  // Chat
  // -------------------------------------------------------------------------
  //
  // Every write here is one transaction: the message, its `message_reference` rows, and every
  // event they emit commit together or not at all. That matters more for chat than it does
  // elsewhere, because a reference row that outlived its message would put a mention on a node
  // page pointing at nothing, and a `reference.created` without its row would light up a
  // notification for a mention that does not exist.

  async postMessage(actor: Actor, input: unknown): Promise<PostedMessage> {
    const parsed = postMessageInputSchema.parse(input);
    return this.transaction(actor, (ctx) => postMessage(ctx, parsed));
  }

  async editMessage(actor: Actor, input: unknown): Promise<EditedMessage> {
    const parsed = editMessageInputSchema.parse(input);
    return this.transaction(actor, (ctx) => editMessage(ctx, parsed));
  }

  async deleteMessage(
    actor: Actor,
    input: unknown,
  ): Promise<{ message: Message; eventSeq: bigint }> {
    const parsed = deleteMessageInputSchema.parse(input);
    return this.transaction(actor, (ctx) => deleteMessage(ctx, parsed));
  }

  /** Promote a message to a pinned Decision. `write` on the channel's node — see `messages.ts`. */
  async decideMessage(actor: Actor, input: unknown): Promise<DecidedMessage> {
    const parsed = decideMessageInputSchema.parse(input);
    return this.transaction(actor, (ctx) => decideMessage(ctx, parsed));
  }

  async undecideMessage(actor: Actor, input: unknown): Promise<DecidedMessage> {
    const parsed = undecideMessageInputSchema.parse(input);
    return this.transaction(actor, (ctx) => undecideMessage(ctx, parsed));
  }

  async getMessage(actor: Actor, id: string): Promise<Message> {
    return getMessage(await this.context(actor), uuidSchema.parse(id));
  }

  async listChannelMessages(actor: Actor, ref: NodeRef, query?: unknown): Promise<MessagePage> {
    const parsed = listChannelMessagesQuerySchema.parse(query ?? {});
    return listChannelMessages(await this.context(actor), nodeRefSchema.parse(ref), parsed);
  }

  async listDecisions(actor: Actor, ref: NodeRef, query?: unknown): Promise<DecisionPage> {
    const parsed = listDecisionsQuerySchema.parse(query ?? {});
    return listDecisions(await this.context(actor), nodeRefSchema.parse(ref), parsed);
  }

  /** Mentions pointing AT a node, from any channel in the tree. */
  async listInboundReferences(
    actor: Actor,
    ref: NodeRef,
    query?: unknown,
  ): Promise<InboundReferencePage> {
    const parsed = listInboundReferencesQuerySchema.parse(query ?? {});
    return listInboundReferences(await this.context(actor), nodeRefSchema.parse(ref), parsed);
  }

  /** Mentions made BY one message. */
  async listOutboundReferences(actor: Actor, messageId: string): Promise<OutboundReference[]> {
    return listOutboundReferences(await this.context(actor), uuidSchema.parse(messageId));
  }

  async getChannelSettings(actor: Actor, ref: NodeRef): Promise<ChannelSettings> {
    return getChannelSettings(await this.context(actor), nodeRefSchema.parse(ref));
  }

  async setChannelDigest(
    actor: Actor,
    input: unknown,
  ): Promise<{ settings: ChannelSettings; eventSeq: bigint }> {
    const parsed = setChannelDigestInputSchema.parse(input);
    return this.transaction(actor, (ctx) => setChannelDigest(ctx, parsed));
  }

  /** A read-side rollup over a node's descendant channels. Never a merge of message rows. */
  async getChannelDigest(actor: Actor, ref: NodeRef, query?: unknown): Promise<DigestPage> {
    const parsed = channelDigestQuerySchema.parse(query ?? {});
    return getChannelDigest(await this.context(actor), nodeRefSchema.parse(ref), parsed);
  }

  async markChannelRead(actor: Actor, input: unknown): Promise<ReadReceipt> {
    const parsed = markChannelReadInputSchema.parse(input);
    return this.transaction(actor, (ctx) => markChannelRead(ctx, parsed));
  }

  async listUnread(actor: Actor, query?: unknown): Promise<ChannelUnread[]> {
    const parsed = listUnreadQuerySchema.parse(query ?? {});
    return listUnread(await this.context(actor), parsed);
  }

  // -------------------------------------------------------------------------
  // Grants
  // -------------------------------------------------------------------------

  async createPathGrant(actor: Actor, input: unknown): Promise<GrantChange> {
    const parsed = createPathGrantInputSchema.parse(input);
    return this.transaction(actor, (ctx) => createPathGrant(ctx, parsed));
  }

  async revokePathGrant(actor: Actor, input: unknown): Promise<GrantChange> {
    const parsed = revokePathGrantInputSchema.parse(input);
    return this.transaction(actor, (ctx) => revokePathGrant(ctx, parsed));
  }

  async listPathGrants(actor: Actor, query?: unknown): Promise<PathGrant[]> {
    const parsed = listPathGrantsQuerySchema.parse(query ?? {});
    return listPathGrants(await this.context(actor), parsed);
  }

  // -------------------------------------------------------------------------
  // Proposals — the human-confirmation gate (§8.5)
  // -------------------------------------------------------------------------
  //
  // There is deliberately no `createProposal` here. A proposal is not something a caller asks
  // for: it is what an agent's destructive call BECOMES, produced by the gate inside the
  // operation functions and persisted by `transaction()` above. Exposing a way to create one
  // directly would be a second door into the same table, with none of the authorization the
  // first one performs on the way through.

  /**
   * Approve a pending proposal and execute it, as the approver.
   *
   * Only a human may. The underlying action is authorized against the approver — not "may you
   * approve", but "may you do this" — and a proposal whose target has moved or been archived
   * since it was written fails loudly rather than applying something the approver did not read.
   */
  async approveProposal(actor: Actor, input: unknown): Promise<DecidedProposal> {
    const parsed = approveProposalInputSchema.parse(input);
    return this.transaction(actor, (ctx) => approveProposal(ctx, parsed));
  }

  /** Refuse one. Same decider rule and same authority check as approving it. */
  async rejectProposal(actor: Actor, input: unknown): Promise<DecidedProposal> {
    const parsed = rejectProposalInputSchema.parse(input);
    return this.transaction(actor, (ctx) => rejectProposal(ctx, parsed));
  }

  /** Take back your own pending proposal. The one decision path an agent may walk. */
  async withdrawProposal(actor: Actor, input: unknown): Promise<DecidedProposal> {
    const parsed = withdrawProposalInputSchema.parse(input);
    return this.transaction(actor, (ctx) => withdrawProposal(ctx, parsed));
  }

  async getProposal(actor: Actor, id: string): Promise<Proposal> {
    return getProposal(await this.context(actor), uuidSchema.parse(id));
  }

  /** Pending proposals under a node by default: "what is waiting on me in this branch". */
  async listProposals(actor: Actor, query?: unknown): Promise<Proposal[]> {
    const parsed = listProposalsQuerySchema.parse(query ?? {});
    return listProposals(await this.context(actor), parsed);
  }
}

/** Shared empty list, so the common path allocates nothing. */
const EMPTY_GRANTS: readonly LiveGrant[] = Object.freeze([]);
