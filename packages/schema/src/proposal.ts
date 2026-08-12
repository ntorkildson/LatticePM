import { z } from 'zod';
import { nodeRefSchema, pathSchema, queryFlagSchema, uuidSchema } from './primitives.js';

/**
 * Proposals: the human-confirmation gate (§8.5, M3 ask #3).
 *
 * When a principal whose `kind` is `agent` calls a destructive operation, the service does not
 * execute it. It writes a `proposal` row describing exactly what was asked for, announces it in
 * the target node's channel, and raises `ProposalRequiredError`. A human then approves it — at
 * which point the ordinary service path runs, with the approver as the actor — or rejects it.
 *
 * Four things about that are decisions rather than mechanics, and each one is load-bearing:
 *
 *   P1  THE GATE IS IN THE SERVICE LAYER, KEYED ON `principal.kind`. Not in the MCP adapter, not
 *       in a tool annotation, not in a prompt. The standing instruction at the top of
 *       `apps/mcp/src/server.ts` is explicit that an MCP-only confirmation is "a second behaviour
 *       and a bypass waiting to happen"; in this codebase the gate sits inside the operation
 *       functions themselves, so a composite call path — `patchNode` reaching `setState`, a
 *       template applying a move — inherits it too, not just the top-level method.
 *
 *   P2  PROPOSING IS NOT A WAY TO ASK FOR MORE THAN YOU HAVE. The underlying action is authorized
 *       BEFORE the proposal row is written, against the proposing agent, through the same seam
 *       and with the same scoped authorizer its token produced. An agent may not propose what it
 *       could never do, and a path-scoped token cannot propose its way out of its scope.
 *
 *   P3  ONLY A HUMAN MAY APPROVE OR REJECT. An agent approving an agent's proposal defeats the
 *       entire mechanism, so `kind === 'human'` is checked on the decision path — a `service`
 *       principal cannot decide either. Withdrawal is different: the proposer takes back its own
 *       pending proposal, which removes rather than applies, so an agent may withdraw its own.
 *
 *   P4  NON-DESTRUCTIVE WRITES STAY DIRECT. Editing a body, posting a message, setting a facet,
 *       creating a node, moving work into an active state: none of these are gated. An agent that
 *       has to ask permission to do ordinary work is an agent nobody switches on. Migration
 *       0006's header states the principle the registry applies and the current list.
 */

/**
 * The lifecycle.
 *
 * `approved` is transient — approval and execution are one transaction, so a proposal that was
 * approved has already become `applied` or `failed` by the time anybody reads it. It exists as a
 * value because a future asynchronous applier would need somewhere to stand, and because a row
 * that failed to reach either terminal state should be legible rather than impossible.
 */
export const PROPOSAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'withdrawn',
  'applied',
  'failed',
] as const;
export const proposalStatusSchema = z.enum(PROPOSAL_STATUSES);
export type ProposalStatus = z.infer<typeof proposalStatusSchema>;

/**
 * The gated operations.
 *
 * A closed list HERE and open text in the database, which is the same split `event.kind` uses: a
 * plugin can add a gated operation without a migration, and a client that meets an unknown one
 * must stay forward-compatible rather than erroring. The registry in
 * `packages/core/src/proposals.ts` is the authority for what each one does.
 *
 * The principle, restated from migration 0006 so it is readable from the contract: an operation
 * is gated when a human cannot cheaply tell by looking that it happened, or cannot cheaply undo
 * it. `setState` is on the list conditionally — only a transition INTO a terminal category
 * (`done` / `dropped`) is gated, because taking work off the board is the destructive half and
 * moving it back on is not.
 */
export const PROPOSAL_OPERATIONS = [
  'archiveNode',
  'unarchiveNode',
  'moveNode',
  'deleteEdge',
  'setState',
  'deleteMessage',
] as const;
export const proposalOperationSchema = z.enum(PROPOSAL_OPERATIONS);
export type ProposalOperation = z.infer<typeof proposalOperationSchema>;

export const proposalSchema = z.object({
  id: uuidSchema,
  /** The node the operation targets — an edge's destination, a message's channel, or the node. */
  nodeId: uuidSchema,
  /**
   * Text rather than the enum above, on purpose. A client reading a proposal written by a
   * plugin's operation must render it, not reject it.
   */
  operation: z.string().min(1),
  /** The verbatim service input. Re-parsed through the operation's own schema before it applies. */
  params: z.record(z.unknown()),
  status: proposalStatusSchema,
  proposedBy: uuidSchema,
  createdAt: z.date(),
  /**
   * The target's path when the proposal was made, and whether it was archived.
   *
   * A snapshot of what the human read, and the reason approval can fail loudly rather than apply
   * something other than what was described. Not a general concurrency token: a title edit does
   * not invalidate a proposal, a move does.
   */
  targetPath: pathSchema,
  targetArchived: z.boolean(),
  decidedBy: uuidSchema.nullable(),
  decidedAt: z.date().nullable(),
  decisionNote: z.string().nullable(),
  appliedAt: z.date().nullable(),
  /** Whatever the underlying call returned. Null until it has run. */
  result: z.record(z.unknown()).nullable(),
  /** Set only on `failed`. */
  error: z.string().nullable(),
  /** The announcement in the target node's channel. Null when it could not be posted. */
  messageId: uuidSchema.nullable(),
  /**
   * A one-line, human-readable rendering of the operation, derived in code and never stored.
   *
   * Not a column: improving the wording of "move Game.Audio.Mixer under Game.Tech" should not be
   * a data migration, and a stored description could disagree with the params it describes.
   */
  summary: z.string().min(1),
});
export type Proposal = z.infer<typeof proposalSchema>;

export const approveProposalInputSchema = z.object({
  id: uuidSchema,
  /** Why. Recorded on the proposal and carried on the event, so a decision has a reason. */
  note: z.string().max(2000).optional(),
});
export type ApproveProposalInput = z.infer<typeof approveProposalInputSchema>;

export const rejectProposalInputSchema = approveProposalInputSchema;
export type RejectProposalInput = z.infer<typeof rejectProposalInputSchema>;

/** No note: withdrawing is the proposer changing its mind, and there is nobody to explain it to. */
export const withdrawProposalInputSchema = z.object({ id: uuidSchema });
export type WithdrawProposalInput = z.infer<typeof withdrawProposalInputSchema>;

/**
 * Listing.
 *
 * Defaults to `pending`, because the question anybody actually has is "what is waiting on me".
 * `node` plus `includeSubtree` is how a person asks it about a branch: proposals are scoped by
 * the node they target, and a lead watching `Game.Audio` wants everything beneath it.
 *
 * `queryFlagSchema`, never `z.coerce.boolean()` — `Boolean('false')` is `true`, which is how
 * `includeArchived=false` once meant the opposite of itself.
 */
export const listProposalsQuerySchema = z.object({
  node: nodeRefSchema.optional(),
  includeSubtree: queryFlagSchema.default(true),
  /** `all` for every status. Anything else filters to exactly that one. */
  status: z.union([proposalStatusSchema, z.literal('all')]).default('pending'),
  proposedBy: uuidSchema.optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export type ListProposalsQuery = z.infer<typeof listProposalsQuerySchema>;
