import type {
  GrantableAction,
  Node,
  Principal,
  PrincipalRole,
  TokenScope,
} from '@lattice/schema';
import { ForbiddenError } from './errors.js';
import { isAtOrBelow } from './paths.js';

/**
 * THE PERMISSION SEAM.
 *
 * This file is the only place permission logic will ever live. Every mutating and reading method
 * in this package calls `authorize` before it touches a row; nothing else in the codebase — no
 * route handler, no MCP tool, no CLI command, no client — is permitted to decide whether an
 * action is allowed. The point of the seam is that there is no second place to forget.
 *
 * WHAT THE POLICY IS, AND THE ONE THING THAT MUST SURVIVE EVERY FUTURE EDIT
 *
 *   read is not restricted. Not for members, not for contractors, not ever by a path grant.
 *   The studio is a handful of people plus contractors, and a permission model that hides parts
 *   of the tree from teammates costs more in confusion than it could possibly protect (§7.5).
 *   `GRANTABLE_ACTIONS` in @lattice/schema deliberately has no `read` entry, so there is not even
 *   a shape in which a "read-only subtree" could be expressed. That is intentional.
 *
 *   The job of this system is to stop an agent — or a contractor hired for the audio pass — from
 *   reorganising the art pipeline. It is not to stop a colleague from reading a design doc.
 *
 * THE MATRIX (M2). Denied first: a disabled principal is refused every action, which is the one
 * rule M1 already enforced and is enforced twice — here, and at the door in `verifyToken` /
 * `verifySession`. Then:
 *
 *              read   write            post   assign           admin
 *   admin      yes    yes              yes    yes              yes
 *   member     yes    yes              yes    yes              NO
 *   contractor yes    only in a grant  yes    only in a grant  NO
 *
 *   `post` is wide open on purpose. A contractor who can see a node and cannot say anything
 *   about it is a contractor who mails you instead, and the reason the node is in the state it
 *   is stops being in the system. Saying `#Game.Audio` rides on `post` for the same reason.
 *
 *   `admin` is refused to members and contractors outright rather than by grant lookup, even
 *   though `GRANTABLE_ACTIONS` admits `admin`. Every `admin` call site in this package passes
 *   `node: null` — the registry, invites, roles, disabling people, issuing grants are all
 *   instance-wide — and `null` means "the whole tree", which no subtree grant covers. A grant
 *   carrying `admin` is therefore inert today; the honest thing is to refuse it here rather than
 *   to let a reader believe a path-scoped admin exists. If a genuinely node-scoped
 *   administrative operation ever lands, this is the branch it plugs into.
 *
 * `node === null` MEANS "THE WHOLE TREE", NOT "NO RESTRICTION". Creating a root, listing the
 * event feed, and reading the corpus all pass null, and a contractor's grant covers a subtree, so
 * null is exactly the case a grant cannot satisfy. Getting this backwards would make every
 * unscoped operation the widest hole in the system.
 *
 * HOW GRANTS GET HERE, AND WHY THEY ARE AN ARGUMENT AND NOT A QUERY
 *
 *   `Authorizer` is synchronous and is called at 35 sites inside this package, most of them in
 *   the middle of a transaction. Making it async would put an `await` — and a round trip — on
 *   every read and write in the service, to serve one role's write path. So the grants are
 *   *bound* into the authorizer instead: `LatticeService` loads the calling principal's live
 *   grants ONCE while it builds an `OperationContext` and closes over them with `rolePolicy()`.
 *   One query per operation, not per check, and only for contractors — an admin or a member's
 *   decision does not read a grant, so `loadLiveGrants` is never called for them.
 *
 *   The consequence to know about: a decision is made against the grants as they were at the
 *   start of the operation. A grant revoked mid-transaction is honoured on the next call, not
 *   this one. That is the same staleness window a per-check query would have — it would just be
 *   narrower and cost 35 times more — and it is bounded by one operation.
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

/**
 * The M1 policy, kept because it is still the right answer for some callers.
 *
 * No longer the production default — `LatticeService` builds `rolePolicy()` now. It stays
 * exported because a test that wants "authentication only, no roles" should say so with a name
 * rather than by hand-rolling a second copy of the disabled check, and because a single-operator
 * deployment that has not invited anybody has nothing for roles to distinguish.
 */
export const allowAllAuthenticated: Authorizer = (principal, _action, _node) => {
  if (principal.disabledAt !== null) {
    return { allowed: false, reason: `principal ${principal.handle} is disabled` };
  }
  return { allowed: true, reason: ALLOW_ALL_AUTHENTICATED_REASON };
};

/**
 * One live `path_grant` row, reduced to the three fields a decision reads.
 *
 * `path` is what the containment check compares — the same `<@` semantics as the GiST index, in
 * JS, via `isAtOrBelow`. `nodeId` is what the grant *means* and is carried so a denial can name
 * the subtree; `moveNode` repairs `path` from `nodeId` after a subtree moves, which is why the
 * cheap field is safe to check against.
 */
export interface LiveGrant {
  readonly id: string;
  readonly nodeId: string;
  readonly path: string;
  readonly actions: readonly GrantableAction[];
}

/** Actions a grant can carry, i.e. everything but `read`. Mirrors `GRANTABLE_ACTIONS`. */
function isGrantable(action: Action): action is GrantableAction {
  return action !== 'read';
}

function grantCovering(
  grants: readonly LiveGrant[],
  action: GrantableAction,
  node: Node,
): LiveGrant | null {
  for (const grant of grants) {
    if (grant.actions.includes(action) && isAtOrBelow(node.path, grant.path)) return grant;
  }
  return null;
}

/**
 * The real policy, bound to one principal's live grants.
 *
 * Built per `OperationContext`, never module-level, because the grants it closes over belong to
 * one principal and one moment. Pass `[]` for a role that cannot have grants apply — which is
 * every role but `contractor`, and `LatticeService` skips the query for those.
 *
 * Every denial names the role, the verb, and — for a contractor — whether the problem was that
 * no grant covers this node or that no grant carries this verb. A denial a person cannot act on
 * produces a support message instead of a grant request.
 */
export function rolePolicy(grants: readonly LiveGrant[] = []): Authorizer {
  return (principal, action, node) => {
    if (principal.disabledAt !== null) {
      return { allowed: false, reason: `principal ${principal.handle} is disabled` };
    }

    const role: PrincipalRole = principal.role;

    if (role === 'admin') {
      return { allowed: true, reason: `${principal.handle} is an admin` };
    }

    if (action === 'read') {
      // Unconditional, for every role. See the header: this is the design, not an oversight.
      return { allowed: true, reason: 'read is open to every authenticated principal' };
    }

    if (action === 'admin') {
      return {
        allowed: false,
        reason: `${principal.handle} is a ${role}; administrative actions (the registry, invites, roles, grants) require the admin role`,
      };
    }

    if (role === 'member') {
      return { allowed: true, reason: `${principal.handle} is a member` };
    }

    // Contractor. `post` is everywhere; `write` and `assign` need a grant over this node.
    if (action === 'post') {
      return { allowed: true, reason: 'posting is open to every authenticated principal' };
    }

    if (node === null) {
      return {
        allowed: false,
        reason: `${principal.handle} is a contractor and ${action} was requested over the whole tree, which no path grant covers`,
      };
    }

    if (!isGrantable(action)) {
      // Unreachable: `read` returned above and `Action` has no other non-grantable member. The
      // branch exists so that adding a verb to `Action` fails here rather than falling through
      // to an allow.
      return { allowed: false, reason: `${action} is not a grantable action` };
    }

    const covering = grantCovering(grants, action, node);
    if (covering !== null) {
      return {
        allowed: true,
        reason: `${principal.handle} holds a ${action} grant on '${covering.path}'`,
      };
    }

    return {
      allowed: false,
      reason:
        grants.length === 0
          ? `${principal.handle} is a contractor with no path grants, so ${action} on '${node.path}' is not permitted`
          : `${principal.handle} is a contractor and none of their path grants covers ${action} on '${node.path}'`,
    };
  };
}

/**
 * Attenuate an authorizer by a token's scope (M3 ask #1).
 *
 * This is a WRAPPER, not a policy. It runs the base authorizer first and can only turn an allow
 * into a denial — there is no branch below that produces `allowed: true` for something the base
 * refused. That is the security-critical property of the whole feature: a scope narrows a
 * credential and can never widen one, so a scoped token held by an ADMIN is a restricted token,
 * and `packages/core/test/token-scope.test.ts` asserts exactly that rather than trusting this
 * paragraph.
 *
 * `scope === null` means no attenuation and returns the base authorizer unchanged, so the common
 * path — a session, a dev principal, an unscoped bearer token — allocates nothing and behaves
 * identically to M2.
 *
 * THREE RULES, and the second one is the subtle one:
 *
 *   1. `read` is never attenuated. Read is not restricted anywhere in this system (see the header
 *      of this file), `GRANTABLE_ACTIONS` has no `read` entry, and a scope that could make one
 *      credential read-blind would be the first place in the codebase where what you can see
 *      depends on which token you presented. A scoped agent reads the whole tree and writes in
 *      one branch of it, which is the shape the studio actually wants.
 *
 *   2. `node === null` MEANS "THE WHOLE TREE", so a restrictive scope DENIES it for every
 *      non-read action. This is the same rule a contractor's path grant follows and it is the
 *      most load-bearing subtlety in this file: creating a root, issuing an invite, editing the
 *      registry, and every other instance-wide operation passes `null`, and a scope that read
 *      `null` as "unscoped" would make the widest operations in the system the ones a scoped
 *      token could reach freely. Getting this backwards is the bug the feature exists to prevent.
 *
 *   3. Everything else is containment plus the optional verb set: the node must be at or below
 *      one of the scoped subtrees, using the SAME `isAtOrBelow` the grant check uses — one
 *      containment predicate in this package, not two — and, when `scope.actions` is present, the
 *      verb must be in it.
 *
 * The paths compared here are the LIVE ones. `verifyToken` re-derives each scoped path from its
 * node id on every authentication, so a subtree that moves takes its scoped tokens with it and
 * there is no repair pass to forget. See `tokenScopeSchema` in `@lattice/schema`.
 */
export function scopedAuthorizer(base: Authorizer, scope: TokenScope | null): Authorizer {
  if (scope === null) return base;

  const actions: readonly GrantableAction[] | null = scope.actions ?? null;
  const paths = scope.paths.map((entry) => entry.path);

  return (principal, action, node) => {
    const decision = base(principal, action, node);
    // The scope subtracts. Something the principal could not do is not made possible by the
    // credential it presented, so a denial is returned verbatim, reason and all.
    if (!decision.allowed) return decision;

    // Rule 1.
    if (action === 'read') return decision;

    if (actions !== null && !(actions as readonly Action[]).includes(action)) {
      return {
        allowed: false,
        reason: `this token's scope carries ${actions.join(', ')}, not ${action}`,
      };
    }

    // Rule 2. `null` is the whole tree, which no subtree scope covers.
    if (node === null) {
      return {
        allowed: false,
        reason: `${action} was requested over the whole tree and this token is scoped to ${paths.join(', ')}`,
      };
    }

    // Rule 3.
    for (const path of paths) {
      if (isAtOrBelow(node.path, path)) return decision;
    }

    return {
      allowed: false,
      reason: `this token is scoped to ${paths.join(', ')}, which does not cover ${action} on '${node.path}'`,
    };
  };
}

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
