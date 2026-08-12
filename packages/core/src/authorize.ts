import type { Node, Principal } from '@lattice/schema';
import { ForbiddenError } from './errors.js';

/**
 * THE PERMISSION SEAM.
 *
 * This file is the only place permission logic will ever live. Every mutating and reading method
 * in this package calls `authorize` before it touches a row; nothing else in the codebase — no
 * route handler, no MCP tool, no CLI command, no client — is permitted to decide whether an
 * action is allowed. When the studio needs a real model, it is written here and everything picks
 * it up at once. The point of the seam is that there is no second place to forget.
 *
 * What the current policy is, and why it is this thin:
 *
 *   Everyone authenticated can read everything, and in M1 everyone authenticated can write
 *   everything. The studio is three people plus contractors, and contractors get full read for
 *   now. A permission model that hides parts of the tree from teammates costs more in confusion
 *   than it could possibly protect (§7.5).
 *
 *   The job of this system, when it grows teeth, is to stop an agent from reorganising the art
 *   pipeline when it was asked to fix an inventory bug. It is not to stop a colleague from
 *   reading a design doc. That distinction should survive every future edit to this file.
 *
 * The one thing enforced today is authentication: a missing or disabled principal is denied.
 * A disabled contractor's token going quiet is the single access-control behaviour the studio
 * actually needs on day one.
 *
 * Where this goes next, when it goes anywhere: token scopes as described in §7.5 — a path prefix
 * plus a coarse capability set (`read`, `write`, `post`, `assign`, `admin`). The `node` argument
 * is already threaded through every call site for exactly that reason, so adding prefix matching
 * is a change to this function and nothing else.
 */

/**
 * The coarse capability vocabulary of §7.5, and it is still exactly five verbs after M2.
 *
 * Checked against the whole milestone-2 surface before this comment was written, because a new
 * verb here is a new column in `path_grant`, a new value in `GRANTABLE_ACTIONS`, and a new branch
 * in every future authorizer — it should be added on purpose or not at all:
 *
 *   read     every list and get, chat included. Reading a channel is reading the node it belongs
 *            to, and there is no separate `read_messages`: a permission model where you can see a
 *            node but not what was said about it hides the reason the node is in the state it is.
 *   write    every mutation of the work itself, and every mutation of a message's own record —
 *            edit, delete, promote to a Decision, demote. A decision is an editorial act on the
 *            node, not a second kind of posting.
 *   post     saying something in a channel. Separate from `write` for the one distinction the
 *            studio actually needs: a contractor may comment anywhere and may only change things
 *            where they were granted a subtree. `#path` references ride on `post` — the reference
 *            is a consequence of the message, not a separate act, and requiring `write` on the
 *            mentioned node would mean a contractor could not say the word `#Game.Audio`.
 *   assign   changing who owns a node. Already distinct in M1.
 *   admin    the registry, invites, roles, disabling people, and issuing grants. Everything in
 *            migration 0004's administrative half is this one verb; splitting it into
 *            `manage_people` and `manage_registry` would be modelling an org chart this studio
 *            does not have.
 *
 * The mapping from a principal's `role` (and, for a contractor, its `path_grant` rows) to a
 * decision over these five is the authorizer's job, and the authorizer is still the stub below.
 */
export type Action = 'read' | 'write' | 'post' | 'assign' | 'admin';

export interface AuthorizationDecision {
  readonly allowed: boolean;
  /** Always populated, for both outcomes. Denials are logged; allows are auditable. */
  readonly reason: string;
}

/**
 * The subject of an authorization check.
 *
 * `node` is `null` for actions that are not about a particular node yet — creating a root, for
 * instance, or listing the event feed. A future scoped implementation should treat `null` as
 * "the whole tree" and check accordingly, not as "no restriction".
 */
export type Authorizer = (
  principal: Principal,
  action: Action,
  node: Node | null,
) => AuthorizationDecision;

const ALLOW_ALL_AUTHENTICATED_REASON =
  'M1 policy: all authenticated principals have full read and write. See packages/core/src/authorize.ts.';

export const allowAllAuthenticated: Authorizer = (principal, _action, _node) => {
  if (principal.disabledAt !== null) {
    return { allowed: false, reason: `principal ${principal.handle} is disabled` };
  }
  return { allowed: true, reason: ALLOW_ALL_AUTHENTICATED_REASON };
};

/** Throws `ForbiddenError` when the decision is a denial. */
export function assertAuthorized(
  authorizer: Authorizer,
  principal: Principal,
  action: Action,
  node: Node | null,
): void {
  const decision = authorizer(principal, action, node);
  if (!decision.allowed) {
    throw new ForbiddenError(`${action} denied: ${decision.reason}`, {
      action,
      principalId: principal.id,
      nodeId: node?.id ?? null,
      reason: decision.reason,
    });
  }
}
