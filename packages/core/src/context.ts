import type { Executor } from '@lattice/db';
import type { Node, Principal } from '@lattice/schema';
import type { NodeRow } from '@lattice/db';
import { assertAuthorized, type Action, type Authorizer } from './authorize.js';

/**
 * What every operation needs: something to run queries against, who is asking, and the policy
 * that decides whether they may.
 *
 * Operations take a context rather than reading a module-level connection or a request-scoped
 * global. That is what makes them composable into a single transaction, and it is what makes
 * "the principal is always known at the point of the write" a type-level fact rather than a
 * convention — every event row gets a real actor because there is nowhere to get a null from.
 */
export interface OperationContext {
  readonly exec: Executor;
  readonly principal: Principal;
  readonly authorizer: Authorizer;
}

export function authorize(ctx: OperationContext, action: Action, node: Node | null): void {
  assertAuthorized(ctx.authorizer, ctx.principal, action, node);
}

/**
 * Database row to domain object.
 *
 * The shapes are identical today, which is the point: the mapping exists so that the day they
 * diverge — a column the API should not expose, a computed field — there is one place to change
 * rather than forty call sites returning raw rows.
 */
export function rowToNode(row: NodeRow): Node {
  return {
    id: row.id,
    parentId: row.parentId,
    path: row.path,
    slug: row.slug,
    title: row.title,
    kind: row.kind,
    workflowId: row.workflowId,
    state: row.state,
    stateCategory: row.stateCategory,
    progress: row.progress,
    objective: row.objective,
    body: row.body,
    ext: row.ext,
    assigneeId: row.assigneeId,
    sortKey: row.sortKey,
    facetsResolved: row.facetsResolved,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    archivedAt: row.archivedAt,
  };
}
