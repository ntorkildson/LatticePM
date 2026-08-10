import { eq, sql } from 'drizzle-orm';
import { node, principal } from '@lattice/db';
import type { Node, NodeRef, PatchNodeInput } from '@lattice/schema';
import { authorize, rowToNode, type OperationContext } from './context.js';
import { NotFoundError } from './errors.js';
import { appendEvent } from './events.js';
import { moveNode, resolveNodeRef, setState } from './nodes.js';

/**
 * Apply a patch to a node.
 *
 * A node form has one save button, so the API needs one call that can change a title, an
 * objective, an assignee, and a state together. Splitting that across three requests would make
 * a partial save the normal outcome of a flaky connection, and would put the ordering logic in
 * every client.
 *
 * The three field groups are handled by different mechanisms for a reason:
 *
 *   - Plain columns are one UPDATE and one `node.updated` event carrying only the fields that
 *     actually changed. An event that claims a change nobody made is worse than no event.
 *   - `state` goes through `setState`, so workflow membership and transition enforcement apply
 *     exactly as they do on the dedicated call, and the change shows up as `state.changed`.
 *   - `slug` goes through `moveNode`, because a slug change *is* a move: it rewrites the path of
 *     every descendant and writes an alias. There is no cheaper version of it.
 *
 * The caller supplies the transaction (`LatticeService.patchNode` opens one), so a patch that
 * fails on its state leaves the title unchanged too.
 */

const PLAIN_FIELDS = ['title', 'objective', 'body', 'assigneeId', 'progress', 'ext'] as const;
type PlainField = (typeof PLAIN_FIELDS)[number];

export interface PatchedNode {
  node: Node;
  /** One per emitted event, in emission order. Empty when nothing changed. */
  eventSeqs: bigint[];
}

export async function patchNode(
  ctx: OperationContext,
  ref: NodeRef,
  patch: PatchNodeInput,
): Promise<PatchedNode> {
  const { exec } = ctx;
  const target = (await resolveNodeRef(exec, ref)).node;
  authorize(ctx, 'write', target);

  const eventSeqs: bigint[] = [];

  if (patch.assigneeId !== undefined && patch.assigneeId !== null) {
    // A foreign key violation here would surface as an opaque 500 from a column name; checking
    // first turns "assignee not found" into what it is.
    const [assignee] = await exec
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.id, patch.assigneeId))
      .limit(1);
    if (!assignee) {
      throw new NotFoundError(`principal ${patch.assigneeId} not found`, {
        assigneeId: patch.assigneeId,
      });
    }
  }

  const updates: {
    title?: string;
    objective?: string | null;
    body?: string | null;
    assigneeId?: string | null;
    progress?: number | null;
    ext?: Record<string, unknown>;
  } = {};
  const changedFields: PlainField[] = [];

  for (const field of PLAIN_FIELDS) {
    const next = patch[field];
    if (next === undefined) continue;
    const current = target[field];
    const same =
      field === 'ext' ? JSON.stringify(current) === JSON.stringify(next) : current === next;
    if (same) continue;
    changedFields.push(field);
    Object.assign(updates, { [field]: next });
  }

  if (changedFields.length > 0) {
    await exec
      .update(node)
      .set({ ...updates, updatedAt: sql`now()` })
      .where(eq(node.id, target.id));

    eventSeqs.push(
      await appendEvent(exec, {
        actorId: ctx.principal.id,
        nodeId: target.id,
        kind: 'node.updated',
        payload: {
          fields: changedFields,
          from: Object.fromEntries(changedFields.map((f) => [f, target[f] ?? null])),
          to: Object.fromEntries(changedFields.map((f) => [f, patch[f] ?? null])),
        },
      }),
    );
  }

  if (patch.state !== undefined && patch.state !== target.state) {
    const change = await setState(ctx, { node: { id: target.id }, state: patch.state });
    eventSeqs.push(change.eventSeq);
  }

  if (patch.slug !== undefined && patch.slug !== target.slug) {
    const moved = await moveNode(ctx, { node: { id: target.id }, newSlug: patch.slug });
    eventSeqs.push(moved.eventSeq);
  }

  const [updated] = await exec.select().from(node).where(eq(node.id, target.id)).limit(1);
  if (!updated) throw new Error(`node ${target.id} vanished during patch`);
  return { node: rowToNode(updated), eventSeqs };
}
