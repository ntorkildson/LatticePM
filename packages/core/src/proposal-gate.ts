import type { Node, Proposal, ProposalOperation } from '@lattice/schema';
import type { OperationContext } from './context.js';
import { LatticeError } from './errors.js';

/**
 * THE HUMAN-CONFIRMATION GATE (§8.5, M3 ask #3).
 *
 * A principal whose `kind` is `agent` does not get to perform a destructive operation. It gets a
 * proposal: a persisted description of exactly what it asked for, announced in the target node's
 * channel, which a human approves or rejects. Everything about the mechanism follows from four
 * choices, and this file is the smallest one — the check itself, and the error that carries it.
 *
 * WHY THE CHECK IS HERE AND NOT IN `LatticeService`. The standing instruction at the top of
 * `apps/mcp/src/server.ts` says the gate belongs "in the service layer, keyed on the principal's
 * kind, so the CLI and any future adapter inherit it". Putting it in the OPERATION FUNCTIONS —
 * `archiveNode`, `moveNode`, `setState`, `deleteEdge`, `deleteMessage` — is strictly stronger
 * than putting it on the service class, because those functions are also reached by composite
 * paths: `patchNode` calls `setState`, a template applies a move, a future bulk operation will
 * call all of them. A gate on `LatticeService.setState` alone would have let an agent close a
 * task by patching it. This one cannot be routed around without going to SQL.
 *
 * WHY THE ERROR IS THROWN BEFORE THE PROPOSAL IS PERSISTED. A gated operation runs inside the
 * transaction the service opened for it. Writing the proposal row there and then aborting would
 * roll the proposal back along with the operation — the proposal has to OUTLIVE the transaction
 * it prevented. So the gate throws a `ProposalRequiredError` carrying what was asked for and
 * nothing written; `LatticeService.transaction` catches exactly that, lets the operation's
 * transaction roll back, and persists the proposal in a fresh one. The consequence to know:
 *
 *   **Calling an operation function directly, outside `LatticeService`, gives you a
 *   `ProposalRequiredError` whose `proposal` is `null` and persists nothing.**
 *
 * That is the honest behaviour — a bare `OperationContext` has an `Executor`, not a database, and
 * cannot open a second transaction — and it is why every transport should go through the service.
 *
 * WHY THE AUTHORIZE COMES FIRST. Every call site puts `authorize(ctx, action, target)` above its
 * gate call. An agent may not propose what it could never do, and because the authorizer in `ctx`
 * is already attenuated by the presenting token's scope, a path-scoped token cannot propose its
 * way out of its scope either. The proposal is a deferral of an action the agent was permitted to
 * request, never a request for permission.
 *
 * WHO IS GATED. `kind === 'agent'`, and only that. A `human` is unaffected — the entire M2
 * surface behaves identically for one — and a `service` principal (an importer, a migration
 * runner) is unaffected too, because a service account acts on behalf of a system somebody
 * already configured rather than deciding to do something.
 */

/** What an agent asked for, as the gate saw it. */
export interface GatedOperation {
  readonly operation: ProposalOperation;
  /**
   * The canonical service input, with every node named by id.
   *
   * Ids rather than the caller's refs on purpose: a proposal may sit for a day, and a path that
   * resolved when it was written may name a different node when it is approved.
   */
  readonly params: Record<string, unknown>;
  /** The node the operation targets, resolved. Its channel is where the proposal is announced. */
  readonly target: Node;
}

/**
 * Raised in place of a destructive write by an agent.
 *
 * `proposal` is the persisted row when the call went through `LatticeService` — which is every
 * call from every adapter — and `null` when an operation function was invoked directly with a
 * hand-built context. Adapters should surface `proposal`: an agent that is told only "forbidden"
 * will retry, and one that is told "this is proposal 8f3… and nate has to approve it" will say so
 * and move on.
 */
export class ProposalRequiredError extends LatticeError {
  readonly operation: ProposalOperation;
  readonly params: Record<string, unknown>;
  readonly targetNodeId: string;
  readonly targetPath: string;
  readonly proposal: Proposal | null;

  constructor(gated: GatedOperation, proposal: Proposal | null = null) {
    super(
      'proposal_required',
      proposal === null
        ? `${gated.operation} on '${gated.target.path}' is a destructive operation and you are an agent; it must be proposed for a human to confirm`
        : `${gated.operation} on '${gated.target.path}' was recorded as proposal ${proposal.id} for a human to confirm`,
      {
        operation: gated.operation,
        nodeId: gated.target.id,
        path: gated.target.path,
        proposalId: proposal?.id ?? null,
      },
    );
    this.operation = gated.operation;
    this.params = gated.params;
    this.targetNodeId = gated.target.id;
    this.targetPath = gated.target.path;
    this.proposal = proposal;
  }

  /** The same refusal, now carrying the row the service persisted for it. */
  withProposal(proposal: Proposal): ProposalRequiredError {
    return new ProposalRequiredError(
      { operation: this.operation, params: this.params, target: proposalTarget(this) },
      proposal,
    );
  }
}

/**
 * Reconstruct the minimum of a `Node` that `ProposalRequiredError`'s message needs.
 *
 * The error carries an id and a path, not a node, because holding a whole row alive in an
 * exception invites somebody to read a field from it that is now stale.
 */
function proposalTarget(error: ProposalRequiredError): Node {
  return { id: error.targetNodeId, path: error.targetPath } as Node;
}

/**
 * The gate. Returns for a human or a service principal; throws for an agent.
 *
 * Call it AFTER `authorize` and BEFORE the first write of the operation, so that the throw leaves
 * nothing half-applied. Every gated call site in this package follows that order.
 */
export function requireProposal(ctx: OperationContext, gated: GatedOperation): void {
  if (ctx.principal.kind !== 'agent') return;
  throw new ProposalRequiredError(gated);
}
