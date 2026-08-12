import type { Executor } from '@lattice/db';
import type { Node, Principal, TokenScope } from '@lattice/schema';
import type { NodeRow } from '@lattice/db';
import { assertAuthorized, type Action, type Authorizer } from './authorize.js';

/**
 * Who is asking, and with what credential.
 *
 * `Principal` answers the first half and has since M1. `Caller` adds the second: the token scope
 * the presented credential carried, which attenuates what that principal may do (§7.5, M3 #1).
 *
 * THE SCOPE IS NOT A FIELD ON `Principal`, deliberately. A `Principal` is a domain object that
 * `GET /principals` serialises verbatim, so stashing a per-request scope on it would put one
 * caller's credential into every other caller's directory listing. It is also not a property of
 * the person — the same principal presenting a different token has a different scope — so a
 * transient field would be a lie about what a `Principal` is.
 */
export interface Caller {
  readonly principal: Principal;
  /** `null` means no attenuation: the credential reaches exactly as far as its principal does. */
  readonly scope: TokenScope | null;
}

/**
 * What every service method takes.
 *
 * A union rather than a required `Caller`, so that every call site that passes a bare `Principal`
 * — every test, the dev-mode principal, a session-authenticated request, an unscoped bearer
 * token — keeps working unchanged and keeps meaning what it always meant: no attenuation. A
 * transport that has a scope passes a `Caller`; one that does not passes the principal, as
 * before.
 */
export type Actor = Principal | Caller;

/** Normalise either form. A bare `Principal` is a caller whose credential adds no scope. */
export function toCaller(actor: Actor): Caller {
  return 'principal' in actor ? actor : { principal: actor, scope: null };
}

/** The principal behind either form, for callers that only need to know who is asking. */
export function actorPrincipal(actor: Actor): Principal {
  return 'principal' in actor ? actor.principal : actor;
}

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
    pmId: row.pmId,
    sortKey: row.sortKey,
    facetsResolved: row.facetsResolved,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    archivedAt: row.archivedAt,
  };
}
