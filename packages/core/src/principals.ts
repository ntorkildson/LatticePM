import { eq, sql } from 'drizzle-orm';
import { principal, type Executor } from '@lattice/db';
import type { Principal, PrincipalKind } from '@lattice/schema';
import { NotFoundError } from './errors.js';

/**
 * Principal lookup.
 *
 * Every service call takes a `Principal` rather than an id, so that the authorization seam and
 * the event log both have a real actor without a lookup at the point of use. Adapters resolve the
 * principal once, at authentication time, and carry it.
 *
 * There is no `createPrincipal` policy here beyond the insert: invitation, magic links, and token
 * scoping belong to the auth workstream, which will call this.
 */

function toPrincipal(row: typeof principal.$inferSelect): Principal {
  return {
    id: row.id,
    kind: row.kind,
    handle: row.handle,
    displayName: row.displayName,
    role: row.role,
    createdAt: row.createdAt,
    disabledAt: row.disabledAt,
  };
}

/**
 * Every principal, disabled ones included, ordered by handle.
 *
 * The directory a client needs in order to render an assignee picker: `node.assignee_id` is a
 * UUID and a human types a name. Disabled principals are returned rather than filtered, because
 * a node assigned to someone who has since left still has to show who that was — a client that
 * wants only assignable people filters on `disabledAt`.
 */
export async function listPrincipals(exec: Executor): Promise<Principal[]> {
  const rows = await exec.select().from(principal).orderBy(principal.handle);
  return rows.map(toPrincipal);
}

export async function getPrincipal(exec: Executor, id: string): Promise<Principal> {
  const [row] = await exec.select().from(principal).where(eq(principal.id, id)).limit(1);
  if (!row) throw new NotFoundError(`principal ${id} not found`, { id });
  return toPrincipal(row);
}

export async function getPrincipalByHandle(exec: Executor, handle: string): Promise<Principal> {
  const [row] = await exec.select().from(principal).where(eq(principal.handle, handle)).limit(1);
  if (!row) throw new NotFoundError(`principal '${handle}' not found`, { handle });
  return toPrincipal(row);
}

export async function createPrincipal(
  exec: Executor,
  input: { kind: PrincipalKind; handle: string; displayName: string },
): Promise<Principal> {
  const [row] = await exec
    .insert(principal)
    .values({ kind: input.kind, handle: input.handle, displayName: input.displayName })
    .returning();
  if (!row) throw new Error('principal insert returned no row');
  return toPrincipal(row);
}

/** Idempotent create-or-fetch, for seeds, templates, and integration bootstrap. */
export async function ensurePrincipal(
  exec: Executor,
  input: { kind: PrincipalKind; handle: string; displayName: string },
): Promise<Principal> {
  const [row] = await exec
    .insert(principal)
    .values({ kind: input.kind, handle: input.handle, displayName: input.displayName })
    .onConflictDoUpdate({
      target: principal.handle,
      set: { displayName: sql`excluded.display_name` },
    })
    .returning();
  if (!row) throw new Error('principal upsert returned no row');
  return toPrincipal(row);
}
