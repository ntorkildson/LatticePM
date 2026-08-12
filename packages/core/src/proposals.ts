import { and, desc, eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { proposal, type Executor, type ProposalRow } from '@lattice/db';
import {
  archiveNodeInputSchema,
  deleteEdgeInputSchema,
  deleteMessageInputSchema,
  moveNodeInputSchema,
  setStateInputSchema,
  unarchiveNodeInputSchema,
  type ApproveProposalInput,
  type ListProposalsQuery,
  type Node,
  type Proposal,
  type ProposalOperation,
  type RejectProposalInput,
  type WithdrawProposalInput,
} from '@lattice/schema';
import type { Action } from './authorize.js';
import { authorize, type OperationContext } from './context.js';
import { deleteEdge } from './edges.js';
import { ConflictError, ForbiddenError, NotFoundError } from './errors.js';
import { appendEvent } from './events.js';
import { deleteMessage, postSystemMessage } from './messages.js';
import { archiveNode, moveNode, resolveNodeRef, setState, unarchiveNode } from './nodes.js';
import type { GatedOperation } from './proposal-gate.js';

/**
 * Proposals: the registry of what can be proposed, and the lifecycle of one.
 *
 * The gate itself — the check that turns an agent's destructive call into one of these — is in
 * `proposal-gate.ts`, which this file deliberately does not merge with: `nodes.ts`, `edges.ts` and
 * `messages.ts` all import the gate, and this file imports all three of them to apply what was
 * proposed. Splitting the check from the registry is what keeps that from being a cycle.
 *
 * THE REGISTRY IS NOT A SECOND IMPLEMENTATION. Every `apply` below calls the SAME function a
 * human's direct call reaches, with the same context, in the same transaction shape. There is no
 * "proposal version" of archiving a node, which means there is no way for the two to drift and no
 * second set of validations to keep in step. The registry adds exactly three things the operation
 * functions cannot supply on their own: a schema to re-parse stored params through, the `Action`
 * an approver must hold, and a sentence describing the operation to a human.
 *
 * RE-PARSING THE STORED PARAMS is not ceremony. `proposal.params` is jsonb and a row is editable
 * by anyone with a psql prompt; running it back through the operation's own Zod schema before
 * applying it means a hand-edited proposal cannot smuggle a different shape past the checks. It is
 * the same rule `LatticeService` applies to every adapter's input, applied to a value that has
 * been sitting in a table.
 */

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

/**
 * One proposable operation, with its types erased.
 *
 * The registry has to hold six operations whose params differ, so the entries are built by the
 * generic `operation()` below — which is where the types are checked — and stored in this shape,
 * which is what the lifecycle functions can actually iterate over. Nothing outside `operation()`
 * ever sees an `any`.
 *
 * `action` is what an APPROVER must hold, checked against the target node when they approve. It
 * is the same verb the operation itself authorizes, restated here because the approval path
 * decides before it applies: an approver who could not perform the operation must not be able to
 * launder it through a proposal.
 */
interface ErasedOperation {
  readonly name: ProposalOperation;
  readonly action: Action;
  /** Re-parse stored jsonb through the operation's own schema. Throws on a shape it refuses. */
  readonly parse: (value: unknown) => unknown;
  /** One line for a human, or null when the stored params do not parse. */
  readonly summarise: (value: unknown, targetPath: string) => string | null;
  /** The ordinary service path. Never a reimplementation of it. */
  readonly apply: (ctx: OperationContext, params: unknown) => Promise<Record<string, unknown>>;
}

function operation<S extends z.ZodTypeAny>(spec: {
  name: ProposalOperation;
  params: S;
  action: Action;
  describe: (params: z.infer<S>, targetPath: string) => string;
  apply: (ctx: OperationContext, params: z.infer<S>) => Promise<Record<string, unknown>>;
}): ErasedOperation {
  return {
    name: spec.name,
    action: spec.action,
    parse: (value) => spec.params.parse(value) as unknown,
    summarise: (value, targetPath) => {
      const parsed = spec.params.safeParse(value);
      return parsed.success ? spec.describe(parsed.data as z.infer<S>, targetPath) : null;
    },
    apply: (ctx, params) => spec.apply(ctx, params as z.infer<S>),
  };
}

/**
 * The gated operations, and nothing else.
 *
 * The principle, from migration 0006's header: **an operation is gated when a human cannot
 * cheaply tell, by looking, that it happened — or cannot cheaply undo it.** Editing a body,
 * posting a message, setting a facet, creating a node, renaming a title, moving work into an
 * active state: all direct, because an agent that must ask permission to do ordinary work is an
 * agent nobody switches on.
 */
const OPERATIONS: Record<ProposalOperation, ErasedOperation> = {
  archiveNode: operation({
    name: 'archiveNode',
    params: archiveNodeInputSchema,
    action: 'write',
    describe: (params, path) =>
      params.includeDescendants
        ? `archive '${path}' and everything beneath it`
        : `archive '${path}' alone`,
    apply: async (ctx, params) => {
      const result = await archiveNode(ctx, params);
      return { node_id: result.node.id, archived_count: result.archived };
    },
  }),

  unarchiveNode: operation({
    name: 'unarchiveNode',
    params: unarchiveNodeInputSchema,
    action: 'write',
    describe: (_params, path) => `restore '${path}' from the archive`,
    apply: async (ctx, params) => {
      const result = await unarchiveNode(ctx, params);
      return { node_id: result.node.id, restored_count: result.restored };
    },
  }),

  moveNode: operation({
    name: 'moveNode',
    params: moveNodeInputSchema,
    action: 'write',
    describe: (params, path) => {
      const parts: string[] = [];
      if (params.newParent !== undefined) {
        parts.push(params.newParent === null ? 'up to a root' : 'under a new parent');
      }
      if (params.newSlug !== undefined) parts.push(`renaming its segment to '${params.newSlug}'`);
      return `move '${path}'${parts.length === 0 ? '' : ` ${parts.join(', ')}`}`;
    },
    apply: async (ctx, params) => {
      const result = await moveNode(ctx, params);
      return {
        node_id: result.node.id,
        from_path: result.fromPath,
        to_path: result.toPath,
        rewritten: result.rewritten,
      };
    },
  }),

  setState: operation({
    name: 'setState',
    params: setStateInputSchema,
    action: 'write',
    describe: (params, path) => `set '${path}' to state '${params.state}', which closes it`,
    apply: async (ctx, params) => {
      const result = await setState(ctx, params);
      return {
        node_id: result.node.id,
        from: result.fromState,
        to: result.toState,
        to_category: result.toCategory,
      };
    },
  }),

  deleteEdge: operation({
    name: 'deleteEdge',
    params: deleteEdgeInputSchema,
    action: 'write',
    describe: (params, path) => `delete the edge ${params.id} pointing at '${path}'`,
    apply: async (ctx, params) => {
      const result = await deleteEdge(ctx, params.id);
      return { edge_id: params.id, event_seq: result.eventSeq.toString() };
    },
  }),

  deleteMessage: operation({
    name: 'deleteMessage',
    params: deleteMessageInputSchema,
    // `admin`, matching what `deleteMessage` itself demands for somebody else's message. An
    // approver who is not an admin cannot launder a moderation action through a proposal.
    action: 'admin',
    describe: (params, path) => `delete message ${params.id} from the channel on '${path}'`,
    apply: async (ctx, params) => {
      const result = await deleteMessage(ctx, params);
      return { message_id: result.message.id, event_seq: result.eventSeq.toString() };
    },
  }),
};

function findOperation(name: string): ErasedOperation | undefined {
  return Object.prototype.hasOwnProperty.call(OPERATIONS, name)
    ? OPERATIONS[name as ProposalOperation]
    : undefined;
}

/** Every gated operation, for a client that wants to say which calls will be deferred. */
export const PROPOSABLE_OPERATIONS: readonly ProposalOperation[] = Object.keys(
  OPERATIONS,
) as ProposalOperation[];

/**
 * The human-readable sentence for a proposal.
 *
 * Derived on every read rather than stored, so improving the wording is a code change and not a
 * data migration. An operation this build does not know about — a plugin's, or one removed since
 * the row was written — still renders, because a proposal a client cannot describe is still a
 * proposal a human has to decide about.
 */
function summarise(operationName: string, params: unknown, targetPath: string): string {
  const spec = findOperation(operationName);
  return spec?.summarise(params, targetPath) ?? `${operationName} on '${targetPath}'`;
}

function toProposal(row: ProposalRow): Proposal {
  return {
    id: row.id,
    nodeId: row.nodeId,
    operation: row.operation,
    params: row.params,
    status: row.status,
    proposedBy: row.proposedBy,
    createdAt: row.createdAt,
    targetPath: row.targetPath,
    targetArchived: row.targetArchived,
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt,
    decisionNote: row.decisionNote,
    appliedAt: row.appliedAt,
    result: row.result ?? null,
    error: row.error,
    messageId: row.messageId,
    summary: summarise(row.operation, row.params, row.targetPath),
  };
}

// ---------------------------------------------------------------------------
// Creating one
// ---------------------------------------------------------------------------

/**
 * Persist a gated operation as a proposal, and announce it.
 *
 * Called by `LatticeService` from a FRESH transaction after the operation's own transaction has
 * rolled back — see the header of `proposal-gate.ts` for why it cannot be the same one. The
 * underlying action was already authorized against the proposing agent before the gate fired, so
 * there is nothing left to decide here; what remains is to write the row, put it where humans
 * will see it, and say so in the log.
 */
export async function createProposal(
  ctx: OperationContext,
  gated: GatedOperation,
): Promise<Proposal> {
  const { exec } = ctx;
  // Re-read the target rather than trusting the one the aborted transaction resolved: it is a
  // different transaction and this is the row the snapshot columns have to describe.
  const target = (await resolveNodeRef(exec, { id: gated.target.id })).node;

  const [row] = await exec
    .insert(proposal)
    .values({
      nodeId: target.id,
      operation: gated.operation,
      params: gated.params,
      status: 'pending',
      proposedBy: ctx.principal.id,
      targetPath: target.path,
      targetArchived: target.archivedAt !== null,
    })
    .returning();
  if (!row) throw new Error('proposal insert returned no row');

  const summary = summarise(row.operation, row.params, row.targetPath);

  // The announcement (0006 G4). A `system` message in the target node's channel, so a human meets
  // the proposal where the conversation about that node already happens rather than in a queue
  // they have to remember to open.
  const announced = await postSystemMessage(exec, {
    channelId: target.id,
    authorId: ctx.principal.id,
    body: [
      {
        type: 'text',
        text: `${ctx.principal.handle} proposed: ${summary}. This needs a human to approve or reject it.`,
      },
      { type: 'proposal', proposalId: row.id, operation: row.operation, status: 'pending' },
    ],
  });

  const [withMessage] = await exec
    .update(proposal)
    .set({ messageId: announced.message.id })
    .where(eq(proposal.id, row.id))
    .returning();
  if (!withMessage) throw new Error('proposal update returned no row');

  await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: target.id,
    kind: 'proposal.created',
    payload: {
      proposal_id: row.id,
      operation: row.operation,
      node_id: target.id,
      path: target.path,
      proposed_by: ctx.principal.id,
      params: row.params,
      summary,
      message_id: announced.message.id,
    },
  });

  return toProposal(withMessage);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

async function loadProposal(exec: Executor, id: string, lock = false): Promise<ProposalRow> {
  const rows = lock
    ? await exec.select().from(proposal).where(eq(proposal.id, id)).limit(1).for('update')
    : await exec.select().from(proposal).where(eq(proposal.id, id)).limit(1);
  const row = rows[0];
  if (!row) throw new NotFoundError(`proposal ${id} not found`, { id });
  return row;
}

export async function getProposal(ctx: OperationContext, id: string): Promise<Proposal> {
  const row = await loadProposal(ctx.exec, id);
  const target = (await resolveNodeRef(ctx.exec, { id: row.nodeId })).node;
  authorize(ctx, 'read', target);
  return toProposal(row);
}

/**
 * List proposals.
 *
 * Scoped by the node a proposal TARGETS, with the subtree included by default, because the
 * question is "what is waiting on me under this branch" and a lead watching `Game.Audio` means
 * everything beneath it. Defaults to `pending` for the same reason.
 *
 * Authorized as an ordinary read against the scoping node — or against the whole tree when there
 * is none — so it passes the same door every other read does.
 */
export async function listProposals(
  ctx: OperationContext,
  query: ListProposalsQuery,
): Promise<Proposal[]> {
  const scope = query.node === undefined ? null : (await resolveNodeRef(ctx.exec, query.node)).node;
  authorize(ctx, 'read', scope);

  const conditions = [sql`true`];
  if (scope !== null) {
    conditions.push(
      query.includeSubtree
        ? sql`p.node_id IN (SELECT d.id FROM node d WHERE d.path <@ ${scope.path}::ltree)`
        : sql`p.node_id = ${scope.id}::uuid`,
    );
  }
  if (query.status !== 'all') conditions.push(sql`p.status = ${query.status}`);
  if (query.proposedBy !== undefined) {
    conditions.push(sql`p.proposed_by = ${query.proposedBy}::uuid`);
  }

  const ids = await ctx.exec.execute<{ id: string }>(sql`
    SELECT p.id
      FROM proposal p
     WHERE ${sql.join(conditions, sql` AND `)}
     ORDER BY p.created_at DESC
     LIMIT ${query.limit}
  `);
  if (ids.rows.length === 0) return [];

  const rows = await ctx.exec
    .select()
    .from(proposal)
    .where(
      sql`${proposal.id} IN (${sql.join(
        ids.rows.map((r) => sql`${r.id}::uuid`),
        sql`, `,
      )})`,
    )
    .orderBy(desc(proposal.createdAt));

  return rows.map(toProposal);
}

// ---------------------------------------------------------------------------
// Deciding
// ---------------------------------------------------------------------------

/**
 * Only a human decides.
 *
 * The whole mechanism is "a person confirms what a machine wanted to do". An agent approving an
 * agent's proposal — including its own — is that mechanism switched off, so this is checked on
 * `kind` and not routed through the authorizer: it is not a question about power, it is a question
 * about what sort of thing is answering, and no role could make it true.
 *
 * A `service` principal is refused too. A service account acts on behalf of a system somebody
 * configured, which is not a person reading a proposal and agreeing with it.
 */
function assertHumanDecider(ctx: OperationContext, verb: string): void {
  if (ctx.principal.kind === 'human') return;
  throw new ForbiddenError(
    `${ctx.principal.handle} is a ${ctx.principal.kind}; only a human may ${verb} a proposal — that is the entire point of one`,
    { action: verb, principalId: ctx.principal.id, kind: ctx.principal.kind },
  );
}

function assertPending(row: ProposalRow): void {
  if (row.status === 'pending') return;
  throw new ConflictError(`proposal ${row.id} is already ${row.status}`, {
    id: row.id,
    status: row.status,
  });
}

/**
 * Raised when the world moved under a pending proposal.
 *
 * A proposal is a sentence a human read and agreed with. If the node has moved or been archived
 * since, approving it would apply an operation to something other than what was described — and
 * the approver would have no way to know. Failing loudly is the only honest outcome; the proposer
 * can propose again against the node as it is now.
 */
function assertNotStale(row: ProposalRow, target: Node): void {
  if (target.path !== row.targetPath) {
    throw new ConflictError(
      `proposal ${row.id} described '${row.targetPath}', which has since moved to '${target.path}' — reject it and propose again against the node as it is now`,
      { id: row.id, proposedPath: row.targetPath, currentPath: target.path },
    );
  }
  const archived = target.archivedAt !== null;
  if (archived !== row.targetArchived) {
    throw new ConflictError(
      `proposal ${row.id} was made when '${row.targetPath}' was ${row.targetArchived ? 'archived' : 'live'} and it is now ${archived ? 'archived' : 'live'}`,
      { id: row.id, proposedArchived: row.targetArchived, currentArchived: archived },
    );
  }
}

/**
 * Thrown when the underlying operation raised during an approval.
 *
 * Internal, and it exists only so `LatticeService` can tell "this proposal could not be approved"
 * (validation, staleness, permission — nothing ran) from "this proposal was approved and its
 * operation failed" (something ran and threw). The second case has to leave `status = 'failed'`
 * and the message on the row, which needs a transaction of its own because the one that was
 * applying it has just rolled back.
 */
export class ProposalApplyFailure extends Error {
  constructor(
    readonly proposalId: string,
    readonly nodeId: string,
    readonly proposedBy: string,
    readonly decidedBy: string,
    override readonly cause: unknown,
  ) {
    super(`proposal ${proposalId} failed to apply`);
    this.name = 'ProposalApplyFailure';
  }
}

export interface DecidedProposal {
  proposal: Proposal;
  /** The decision event, then the outcome event. */
  eventSeqs: bigint[];
}

/**
 * Approve a pending proposal and execute it, as the approver.
 *
 * The order is the argument:
 *
 *   1. Lock the row, so two people clicking approve produce one application.
 *   2. Refuse a non-human decider, and a proposal that is not pending.
 *   3. Authorize THE UNDERLYING ACTION against the approver — not "may you approve things", but
 *      "may you do this". An approver who could not archive `Game.Audio` themselves cannot
 *      approve an agent's request to.
 *   4. Refuse a stale proposal, loudly.
 *   5. Re-parse the stored params through the operation's own schema.
 *   6. Apply, through the ordinary service path, with the approver as `ctx.principal` — so the
 *      operation's own event names the human, and the `proposal.applied` event names both.
 *
 * Step 6 runs in the caller's transaction, so a proposal is never marked applied by an operation
 * that did not commit.
 */
export async function approveProposal(
  ctx: OperationContext,
  input: ApproveProposalInput,
): Promise<DecidedProposal> {
  const { exec } = ctx;
  const row = await loadProposal(exec, input.id, true);
  assertHumanDecider(ctx, 'approve');
  assertPending(row);

  const target = (await resolveNodeRef(exec, { id: row.nodeId })).node;
  const spec = findOperation(row.operation);
  if (spec === undefined) {
    throw new ConflictError(
      `proposal ${row.id} names operation '${row.operation}', which this build does not know how to apply`,
      { id: row.id, operation: row.operation },
    );
  }

  authorize(ctx, spec.action, target);
  assertNotStale(row, target);

  const params = spec.parse(row.params);

  const approvedSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: target.id,
    kind: 'proposal.approved',
    payload: {
      proposal_id: row.id,
      operation: row.operation,
      node_id: target.id,
      proposed_by: row.proposedBy,
      decided_by: ctx.principal.id,
      note: input.note ?? null,
    },
  });

  let result: Record<string, unknown>;
  try {
    result = await spec.apply(ctx, params);
  } catch (error) {
    // The transaction is doomed from here; recording the failure is `LatticeService`'s job, in a
    // transaction that is not. Losing the reason is not an option — a proposal that vanished into
    // a stack trace is a proposal a human has to re-derive from nothing.
    throw new ProposalApplyFailure(row.id, target.id, row.proposedBy, ctx.principal.id, error);
  }

  const [applied] = await exec
    .update(proposal)
    .set({
      status: 'applied',
      decidedBy: ctx.principal.id,
      decidedAt: sql`now()`,
      decisionNote: input.note ?? null,
      appliedAt: sql`now()`,
      result,
    })
    .where(eq(proposal.id, row.id))
    .returning();
  if (!applied) throw new Error('proposal update returned no row');

  const appliedSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: target.id,
    kind: 'proposal.applied',
    payload: {
      proposal_id: row.id,
      operation: row.operation,
      node_id: target.id,
      // Both, always. Attribution for a proposal is two names or it is misleading.
      proposed_by: row.proposedBy,
      approved_by: ctx.principal.id,
      result,
    },
  });

  return { proposal: toProposal(applied), eventSeqs: [approvedSeq, appliedSeq] };
}

/**
 * Record that an approved proposal's operation raised.
 *
 * Runs in its own transaction, after the applying one rolled back. `status = 'failed'` with the
 * message on the row, so the proposal is a record of an attempt rather than a gap.
 */
export async function recordProposalFailure(
  ctx: OperationContext,
  failure: ProposalApplyFailure,
): Promise<void> {
  const message =
    failure.cause instanceof Error ? failure.cause.message : String(failure.cause ?? 'unknown');

  const [row] = await ctx.exec
    .update(proposal)
    .set({
      status: 'failed',
      decidedBy: failure.decidedBy,
      decidedAt: sql`now()`,
      error: message,
    })
    .where(and(eq(proposal.id, failure.proposalId), eq(proposal.status, 'pending')))
    .returning();
  if (!row) return;

  await appendEvent(ctx.exec, {
    actorId: failure.decidedBy,
    nodeId: failure.nodeId,
    kind: 'proposal.failed',
    payload: {
      proposal_id: row.id,
      operation: row.operation,
      node_id: failure.nodeId,
      proposed_by: failure.proposedBy,
      approved_by: failure.decidedBy,
      error: message,
    },
  });
}

/** Refuse a proposal. Same decider rule and same authority check as approving one. */
export async function rejectProposal(
  ctx: OperationContext,
  input: RejectProposalInput,
): Promise<DecidedProposal> {
  const { exec } = ctx;
  const row = await loadProposal(exec, input.id, true);
  assertHumanDecider(ctx, 'reject');
  assertPending(row);

  const target = (await resolveNodeRef(exec, { id: row.nodeId })).node;
  const spec = findOperation(row.operation);
  // Rejecting an operation this build cannot apply is still allowed — refusing to say no to
  // something you cannot say yes to would leave the proposal pending forever — but it is still
  // authorized, against `write` as the most conservative reading of an unknown operation.
  authorize(ctx, spec?.action ?? 'write', target);

  const [rejected] = await exec
    .update(proposal)
    .set({
      status: 'rejected',
      decidedBy: ctx.principal.id,
      decidedAt: sql`now()`,
      decisionNote: input.note ?? null,
    })
    .where(eq(proposal.id, row.id))
    .returning();
  if (!rejected) throw new Error('proposal update returned no row');

  const seq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: target.id,
    kind: 'proposal.rejected',
    payload: {
      proposal_id: row.id,
      operation: row.operation,
      node_id: target.id,
      proposed_by: row.proposedBy,
      decided_by: ctx.principal.id,
      note: input.note ?? null,
    },
  });

  return { proposal: toProposal(rejected), eventSeqs: [seq] };
}

/**
 * Take back your own pending proposal.
 *
 * The one decision path an agent may walk, because it removes rather than applies: an agent that
 * has thought better of a request should not have to occupy a human's attention to drop it. Only
 * the proposer, and only while pending — an admin who wants somebody else's proposal gone rejects
 * it, which leaves a decider on the record.
 */
export async function withdrawProposal(
  ctx: OperationContext,
  input: WithdrawProposalInput,
): Promise<DecidedProposal> {
  const { exec } = ctx;
  const row = await loadProposal(exec, input.id, true);
  assertPending(row);

  if (row.proposedBy !== ctx.principal.id) {
    throw new ForbiddenError(
      `proposal ${row.id} was made by somebody else; only its proposer may withdraw it (reject it instead)`,
      { action: 'withdraw', principalId: ctx.principal.id, id: row.id },
    );
  }

  const [withdrawn] = await exec
    .update(proposal)
    .set({ status: 'withdrawn', decidedBy: ctx.principal.id, decidedAt: sql`now()` })
    .where(eq(proposal.id, row.id))
    .returning();
  if (!withdrawn) throw new Error('proposal update returned no row');

  const seq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: row.nodeId,
    kind: 'proposal.withdrawn',
    payload: {
      proposal_id: row.id,
      operation: row.operation,
      node_id: row.nodeId,
      proposed_by: row.proposedBy,
    },
  });

  return { proposal: toProposal(withdrawn), eventSeqs: [seq] };
}

