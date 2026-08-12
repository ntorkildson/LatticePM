import { and, eq, inArray, sql } from 'drizzle-orm';
import { edge, node, type Executor } from '@lattice/db';
import type { CreateEdgeInput, Edge, EdgeKind, NodeRef } from '@lattice/schema';
import { authorize, type OperationContext } from './context.js';
import {
  ConflictError,
  CycleError,
  NotFoundError,
  PG_ERRCODE,
  ValidationError,
  pgErrorCode,
} from './errors.js';
import { appendEvent } from './events.js';
import { requireProposal } from './proposal-gate.js';
import { resolveNodeRef } from './nodes.js';

/**
 * Edges are the dependency mechanism (§1, §4). A tag has one endpoint and an edge has two, and
 * asking "what is blocked" is a graph traversal, not a filter.
 *
 * `blocks` must stay acyclic; every other kind may cycle freely, because `relates-to` and
 * `references` are genuinely symmetric in practice and forbidding cycles there only makes people
 * file worse links.
 */

/**
 * Find a `blocks` path from `fromId` to `toId`, if one exists.
 *
 * Used to explain a rejection, not to decide it — the decision is also made by a trigger, so the
 * invariant holds for writes that never pass through this package. What this adds is the actual
 * chain: "A blocks B blocks C" is actionable, "constraint violation" is not.
 */
async function findBlocksPath(
  exec: Executor,
  fromId: string,
  toId: string,
): Promise<string[] | null> {
  const result = await exec.execute<{ trail: string[] }>(sql`
    WITH RECURSIVE walk(id, trail) AS (
      SELECT ${fromId}::uuid, ARRAY[${fromId}::uuid]
      UNION ALL
      SELECT e.dst_id, w.trail || e.dst_id
        FROM edge e
        JOIN walk w ON e.src_id = w.id
       WHERE e.kind = 'blocks'
         AND NOT e.dst_id = ANY(w.trail)
    )
    SELECT trail FROM walk WHERE id = ${toId}::uuid LIMIT 1
  `);
  return result.rows[0]?.trail ?? null;
}

export interface CreatedEdge {
  edge: Edge;
  eventSeq: bigint;
}

/**
 * Create an edge. `src` blocks `dst`: `dst` cannot proceed until `src` is resolved.
 */
export async function createEdge(
  ctx: OperationContext,
  input: CreateEdgeInput,
): Promise<CreatedEdge> {
  const { exec } = ctx;
  const src = (await resolveNodeRef(exec, input.src)).node;
  const dst = (await resolveNodeRef(exec, input.dst)).node;
  authorize(ctx, 'write', src);
  authorize(ctx, 'write', dst);

  if (src.id === dst.id) {
    throw new ValidationError(`an edge cannot connect '${src.path}' to itself`, {
      nodeId: src.id,
      kind: input.kind,
    });
  }

  if (input.kind === 'blocks') {
    // Adding src -> dst closes a loop exactly when dst already reaches src.
    const trail = await findBlocksPath(exec, dst.id, src.id);
    if (trail !== null) {
      const paths = await exec
        .select({ id: node.id, path: node.path })
        .from(node)
        .where(inArray(node.id, trail));
      const byId = new Map(paths.map((p) => [p.id, p.path]));
      const readable = [...trail.map((id) => byId.get(id) ?? id), src.path];
      throw new CycleError(
        `'${src.path}' blocks '${dst.path}' would create a cycle: ${readable.join(' -> ')}`,
        { srcId: src.id, dstId: dst.id, cycle: readable },
      );
    }
  }

  let row: typeof edge.$inferSelect | undefined;
  try {
    [row] = await exec
      .insert(edge)
      .values({
        kind: input.kind,
        srcId: src.id,
        dstId: dst.id,
        note: input.note ?? null,
        createdBy: ctx.principal.id,
      })
      .returning();
  } catch (error) {
    const code = pgErrorCode(error);
    if (code === PG_ERRCODE.latticeBlocksCycle) {
      // The trigger caught a cycle this call's own check missed — only possible under a
      // concurrent insert. Surfacing it as the same error type keeps callers from having to
      // care which layer noticed.
      throw new CycleError(`'${src.path}' blocks '${dst.path}' would create a cycle`, {
        srcId: src.id,
        dstId: dst.id,
      });
    }
    if (code === PG_ERRCODE.uniqueViolation) {
      throw new ConflictError(
        `a '${input.kind}' edge from '${src.path}' to '${dst.path}' already exists`,
        { kind: input.kind, srcId: src.id, dstId: dst.id },
      );
    }
    throw error;
  }
  if (!row) throw new Error('edge insert returned no row');

  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    // Attributed to the destination: the node that is newly blocked is the one whose watchers
    // need to know, and the one whose brief has to show a blocker.
    nodeId: dst.id,
    kind: 'edge.created',
    payload: {
      edge_id: row.id,
      kind: row.kind,
      src_id: row.srcId,
      dst_id: row.dstId,
      src_path: src.path,
      dst_path: dst.path,
    },
  });

  return {
    edge: {
      id: row.id,
      kind: row.kind,
      srcId: row.srcId,
      dstId: row.dstId,
      note: row.note,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
    },
    eventSeq,
  };
}

/**
 * Delete an edge by id.
 *
 * Edges are the one thing in this system that is hard-deleted rather than archived: a link
 * filed by mistake carries no history worth keeping, and leaving a tombstone would mean every
 * dependency query has to filter one. The `edge.deleted` event is the record that it happened.
 */
export async function deleteEdge(ctx: OperationContext, id: string): Promise<{ eventSeq: bigint }> {
  const { exec } = ctx;

  const [row] = await exec.select().from(edge).where(eq(edge.id, id)).limit(1);
  if (!row) throw new NotFoundError(`edge ${id} not found`, { id });

  const dst = (await resolveNodeRef(exec, { id: row.dstId })).node;
  authorize(ctx, 'write', dst);

  // The gate (§8.5). Deleting an edge is destructive in the quiet way: a `blocks` edge that
  // vanishes makes work look ready when the reason it was not is gone, and nothing in any view
  // says an edge used to be there. Creating one is not gated — adding a dependency is visible in
  // both nodes' briefs and is undone by deleting it, which is this operation.
  requireProposal(ctx, {
    operation: 'deleteEdge',
    params: { id: row.id },
    target: dst,
  });

  await exec.delete(edge).where(eq(edge.id, id));

  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    // Attributed to the destination, matching `edge.created`: the node whose blockers changed.
    nodeId: row.dstId,
    kind: 'edge.deleted',
    payload: {
      edge_id: row.id,
      kind: row.kind,
      src_id: row.srcId,
      dst_id: row.dstId,
    },
  });

  return { eventSeq };
}

export interface ListEdgesOptions {
  kind?: EdgeKind;
  /** `out` = edges where the node is the source, `in` = where it is the destination. */
  direction?: 'in' | 'out' | 'both';
}

export async function listEdges(
  ctx: OperationContext,
  ref: NodeRef,
  options: ListEdgesOptions = {},
): Promise<Edge[]> {
  const target = (await resolveNodeRef(ctx.exec, ref)).node;
  authorize(ctx, 'read', target);

  const direction = options.direction ?? 'both';
  const directionCondition =
    direction === 'out'
      ? eq(edge.srcId, target.id)
      : direction === 'in'
        ? eq(edge.dstId, target.id)
        : sql`(${edge.srcId} = ${target.id}::uuid OR ${edge.dstId} = ${target.id}::uuid)`;

  const rows = await ctx.exec
    .select()
    .from(edge)
    .where(
      options.kind === undefined
        ? directionCondition
        : and(directionCondition, eq(edge.kind, options.kind)),
    );

  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    srcId: row.srcId,
    dstId: row.dstId,
    note: row.note,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  }));
}
