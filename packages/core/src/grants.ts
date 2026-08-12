import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { pathGrant, type Executor, type PathGrantRow } from '@lattice/db';
import type {
  CreatePathGrantInput,
  GrantableAction,
  ListPathGrantsQuery,
  PathGrant,
  RevokePathGrantInput,
} from '@lattice/schema';
import type { LiveGrant } from './authorize.js';
import { authorize, type OperationContext } from './context.js';
import { appendEvent } from './events.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';
import { resolveNodeRef } from './nodes.js';
import { getPrincipal } from './principals.js';

/**
 * Per-subtree grants: the only thing that widens what a contractor may change.
 *
 * A grant is additive and there is no deny row. That is the whole reason this file is short:
 * with only additive rules there is no precedence question, no "most specific wins", and no way
 * for two grants to disagree. `read` is not grantable because read is not restricted — see the
 * header of `authorize.ts`, which is the file that actually makes decisions. This one only
 * stores, lists, and revokes them.
 *
 * TWO COLUMNS FOR ONE SUBTREE, ON PURPOSE. `node_id` is what the grant means and `path` is what
 * the check reads. A decision runs on every service call and must not join; a subtree that moves
 * must not strand the grant on an address nothing lives at. So both are stored, `path` is
 * derived from `node_id`, and `repairGrantPaths()` below is called by `moveNode` inside the same
 * transaction as the move. If you ever add a second way to change `node.path`, it has to call
 * that function too — there is no trigger doing it for you, deliberately, because a trigger
 * firing per row on a subtree move is exactly the cost `node_sync_state_category` was scoped to
 * avoid.
 *
 * Administering grants is itself an `admin` action, checked against `null` (the whole tree), so
 * a contractor cannot grant themselves anything even if a grant carried `admin`.
 */

function toPathGrant(row: PathGrantRow): PathGrant {
  return {
    id: row.id,
    principalId: row.principalId,
    nodeId: row.nodeId,
    path: row.path,
    actions: row.actions as GrantableAction[],
    note: row.note,
    grantedBy: row.grantedBy,
    grantedAt: row.grantedAt,
    revokedAt: row.revokedAt,
  };
}

/**
 * Every live grant a principal holds, as the authorizer wants them.
 *
 * Called at most once per `OperationContext`, and only when the principal is a contractor —
 * `LatticeService` skips it for admins and members, whose decisions never read a grant. The list
 * is small by construction: it is one row per subtree somebody deliberately handed over.
 */
export async function loadLiveGrants(
  exec: Executor,
  principalId: string,
): Promise<readonly LiveGrant[]> {
  const rows = await exec
    .select({
      id: pathGrant.id,
      nodeId: pathGrant.nodeId,
      path: pathGrant.path,
      actions: pathGrant.actions,
    })
    .from(pathGrant)
    .where(and(eq(pathGrant.principalId, principalId), isNull(pathGrant.revokedAt)));

  return rows.map((row) => ({
    id: row.id,
    nodeId: row.nodeId,
    path: row.path,
    actions: row.actions as GrantableAction[],
  }));
}

/**
 * Re-derive `path_grant.path` from the node each grant names, for a subtree that just moved.
 *
 * Runs inside `moveNode`'s transaction, after the node paths are rewritten and therefore against
 * the new addresses. Scoped by `node.path <@ :toPath` rather than by joining every grant, so the
 * cost is proportional to the subtree that moved and not to the number of grants on the
 * instance. Revoked grants are repaired too: a revoked row is history, and history with a wrong
 * address is worse than no history.
 *
 * Returns how many rows changed, which is what the move test asserts on.
 */
export async function repairGrantPaths(exec: Executor, toPath: string): Promise<number> {
  const result = await exec.execute(sql`
    UPDATE path_grant g
       SET path = n.path
      FROM node n
     WHERE n.id = g.node_id
       AND n.path <@ ${toPath}::ltree
       AND g.path IS DISTINCT FROM n.path
  `);
  return result.rowCount ?? 0;
}

export interface GrantChange {
  grant: PathGrant;
  eventSeq: bigint;
}

export async function createPathGrant(
  ctx: OperationContext,
  input: CreatePathGrantInput,
): Promise<GrantChange> {
  const { exec } = ctx;
  authorize(ctx, 'admin', null);

  const target = (await resolveNodeRef(exec, input.node)).node;
  // A NotFoundError here rather than a foreign-key violation: an admin who typed a handle's UUID
  // into the principal field should be told which field was wrong.
  const subject = await getPrincipal(exec, input.principalId);
  if (subject.disabledAt !== null) {
    throw new ValidationError(
      `principal '${subject.handle}' is disabled; re-enable them before granting access`,
      { principalId: subject.id },
    );
  }

  const actions = [...new Set(input.actions)].sort();

  const [row] = await exec
    .insert(pathGrant)
    .values({
      principalId: subject.id,
      nodeId: target.id,
      path: target.path,
      actions,
      note: input.note ?? null,
      grantedBy: ctx.principal.id,
    })
    // UNIQUE (principal_id, node_id): re-granting the same subtree replaces the action set and
    // un-revokes it, because "give Dana write on Game.Audio again" is one intent, and refusing
    // it would make an admin revoke-then-create to express something they already said.
    .onConflictDoUpdate({
      target: [pathGrant.principalId, pathGrant.nodeId],
      set: {
        path: target.path,
        actions,
        note: input.note ?? null,
        grantedBy: ctx.principal.id,
        grantedAt: sql`now()`,
        revokedAt: null,
      },
    })
    .returning();
  if (!row) throw new ConflictError('path grant insert returned no row', { nodeId: target.id });

  const grant = toPathGrant(row);
  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    // The granted subtree's root, so the grant shows up in that node's activity.
    nodeId: target.id,
    kind: 'grant.created',
    payload: {
      grant_id: grant.id,
      principal_id: grant.principalId,
      node_id: grant.nodeId,
      path: grant.path,
      actions: grant.actions,
    },
  });

  return { grant, eventSeq };
}

export async function revokePathGrant(
  ctx: OperationContext,
  input: RevokePathGrantInput,
): Promise<GrantChange> {
  const { exec } = ctx;
  authorize(ctx, 'admin', null);

  const [row] = await exec
    .update(pathGrant)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(pathGrant.id, input.id), isNull(pathGrant.revokedAt)))
    .returning();
  if (!row) {
    throw new NotFoundError(`no live path grant ${input.id}`, { id: input.id });
  }

  const grant = toPathGrant(row);
  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: grant.nodeId,
    kind: 'grant.revoked',
    payload: {
      grant_id: grant.id,
      principal_id: grant.principalId,
      node_id: grant.nodeId,
      path: grant.path,
      actions: grant.actions,
    },
  });

  return { grant, eventSeq };
}

/**
 * List grants. Admin-only, and unpaginated.
 *
 * Unpaginated for the same reason `GET /principals` is: the length is bounded by how many
 * subtrees a human deliberately handed to somebody, which is not the kind of number that grows
 * without anyone deciding it should.
 */
export async function listPathGrants(
  ctx: OperationContext,
  query: ListPathGrantsQuery,
): Promise<PathGrant[]> {
  authorize(ctx, 'admin', null);

  const conditions = [];
  if (query.principalId !== undefined)
    conditions.push(eq(pathGrant.principalId, query.principalId));
  if (!query.includeRevoked) conditions.push(isNull(pathGrant.revokedAt));

  const rows = await ctx.exec
    .select()
    .from(pathGrant)
    .where(conditions.length === 0 ? undefined : and(...conditions))
    .orderBy(desc(pathGrant.grantedAt));

  return rows.map(toPathGrant);
}

/**
 * NOT here, deliberately: revoking a principal's grants when they are disabled. Disabling is
 * already refused at the door and at the seam, so the grants are inert while it holds — and
 * re-enabling somebody should give them back the access they had, not a blank slate an admin has
 * to reconstruct from the event log.
 */
