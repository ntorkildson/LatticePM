import type { Principal, Proposal } from '@lattice/schema';

/**
 * What a browser can say about a proposal on its own.
 *
 * Two pure questions, both kept out of the components so they can be tested without a DOM: may
 * this viewer decide this proposal, and where in the tree is something waiting.
 */

/**
 * The operations whose approval needs more than `write`.
 *
 * A mirror of the `action` column of the registry in `packages/core/src/proposals.ts`, and
 * deliberately a *deny*-list rather than a copy of the whole table: the registry is open — a
 * plugin adds operations without a migration — so a client that enumerated every known operation
 * would refuse to render an affordance for one it had never heard of. Everything gated today is
 * `write` except `deleteMessage`, which is `admin` because deleting somebody else's message is a
 * moderation act and approving it is the same act by another route.
 */
const ADMIN_ONLY_OPERATIONS = new Set(['deleteMessage']);

export interface DecideCheck {
  readonly allowed: boolean;
  /** Why not, as a sentence to show in place of the buttons. Empty when allowed. */
  readonly reason: string;
}

const ALLOWED: DecideCheck = { allowed: true, reason: '' };

/**
 * May this viewer approve or reject this proposal?
 *
 * Answered here so that a control which is certain to be refused is never drawn. The server is
 * still the authority — `approveProposal` re-checks `kind` and re-authorizes the underlying
 * action against the approver — and this is the subset of that decision a browser can make
 * without asking:
 *
 *   - **`kind` is knowable and absolute.** Only a human may decide (§8.5 P3), and no role makes
 *     that true of an agent or a service. An agent looking at the panel is told why rather than
 *     handed a button that exists to be refused.
 *   - **`role` covers the `admin` half.** A member cannot perform an `admin` action anywhere, so
 *     a member can never approve a `deleteMessage`.
 *   - **A contractor's `write` is grant-scoped, and the grants are not readable here** —
 *     `GET /grants` is itself an `admin` call, so the one role whose answer depends on a
 *     `path_grant` row is the one role this function cannot decide for. It answers "allowed" and
 *     lets the 403 arrive: a contractor who holds a grant over this branch genuinely may approve,
 *     and hiding the control from them would be a worse lie than a refusal they can read. The
 *     server's forbidden message names the role, the verb and the node, and `describeError`
 *     passes it through verbatim.
 */
export function canDecideProposal(
  principal: Principal | null | undefined,
  operation: string,
): DecideCheck {
  if (principal === null || principal === undefined) {
    return { allowed: false, reason: 'Sign in to decide this.' };
  }
  if (principal.disabledAt !== null) {
    return { allowed: false, reason: 'This account is disabled.' };
  }
  if (principal.kind !== 'human') {
    return {
      allowed: false,
      reason: `Only a human can decide a proposal — you are signed in as ${
        principal.kind === 'agent' ? 'an agent' : 'a service'
      }. That is the entire point of one.`,
    };
  }
  if (principal.role === 'admin') return ALLOWED;
  if (ADMIN_ONLY_OPERATIONS.has(operation)) {
    return {
      allowed: false,
      reason: `Approving ${operation} performs an admin action, and you are a ${principal.role}. Ask an admin.`,
    };
  }
  return ALLOWED;
}

/**
 * Where pending proposals are, for a tree that is mostly collapsed.
 *
 * The same shape and the same reasoning as `indexUnread`: one list for the whole tree, reduced to
 * two maps a virtualised row can read by lookup, and the count on a branch is the count strictly
 * *below* it rather than including its own — the two badges say different things and adding them
 * together would make a parent's own pending decision indistinguishable from its children's.
 *
 * `targetPath` is the proposal's snapshot of where its node was, which is exactly the right key:
 * it is what the row it will be drawn on says too, and a proposal whose target has moved since is
 * one the tree should stop advertising in its old place.
 */
export interface PendingIndex {
  /** Node id → proposals pending on that node itself. */
  own: Map<string, number>;
  /** Path → proposals pending strictly below it. */
  below: Map<string, number>;
}

export function indexPendingProposals(
  proposals: readonly Pick<Proposal, 'nodeId' | 'targetPath'>[],
): PendingIndex {
  const own = new Map<string, number>();
  const below = new Map<string, number>();

  for (const proposal of proposals) {
    own.set(proposal.nodeId, (own.get(proposal.nodeId) ?? 0) + 1);
    const segments = proposal.targetPath.split('.');
    for (let depth = 1; depth < segments.length; depth += 1) {
      const ancestor = segments.slice(0, depth).join('.');
      below.set(ancestor, (below.get(ancestor) ?? 0) + 1);
    }
  }

  return { own, below };
}
