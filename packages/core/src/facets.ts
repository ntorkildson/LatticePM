import { and, eq, sql } from 'drizzle-orm';
import { facetValue, nodeFacet } from '@lattice/db';
import type { NodeFacet, RemoveFacetInput, SetFacetInput } from '@lattice/schema';
import { authorize, type OperationContext } from './context.js';
import { NotFoundError, ValidationError } from './errors.js';
import { appendEvent } from './events.js';
import { resolveNodeRef } from './nodes.js';

/**
 * Facets carry aspect (§1). M1 stores authored rows only; resolving inheritance into
 * `node.facets_resolved` is M2 (§12), so that column stays `{}` and no query reads it yet.
 *
 * Values must exist in the registry. This is the rule that keeps a taxonomy a taxonomy: without
 * it an agent writes `discipline:artwork` on Monday, `discipline:Art` on Tuesday, and every query
 * anyone writes afterwards has a permanent hole in it. Rejecting an unregistered value *with the
 * list of valid ones* is what makes the constraint helpful rather than merely strict.
 */

async function assertFacetValueRegistered(
  ctx: OperationContext,
  key: string,
  value: string,
): Promise<void> {
  const [row] = await ctx.exec
    .select({ value: facetValue.value })
    .from(facetValue)
    .where(and(eq(facetValue.key, key), eq(facetValue.value, value)))
    .limit(1);
  if (row) return;

  const registered = await ctx.exec
    .select({ value: facetValue.value })
    .from(facetValue)
    .where(eq(facetValue.key, key));

  if (registered.length === 0) {
    throw new ValidationError(
      `facet key '${key}' has no registered values (or does not exist). Register the vocabulary before tagging with it.`,
      { key, value, validValues: [] },
    );
  }

  throw new ValidationError(
    `'${value}' is not a registered value for facet '${key}'; valid values are ${registered.map((r) => r.value).join(', ')}`,
    { key, value, validValues: registered.map((r) => r.value) },
  );
}

export interface FacetChange {
  facet: NodeFacet;
  eventSeq: bigint;
}

export async function setFacet(ctx: OperationContext, input: SetFacetInput): Promise<FacetChange> {
  const target = (await resolveNodeRef(ctx.exec, input.node)).node;
  authorize(ctx, 'write', target);
  await assertFacetValueRegistered(ctx, input.key, input.value);

  const negated = input.negated ?? false;

  // Upsert: re-tagging with the same key/value flips negation rather than erroring, because
  // "this subtree does not carry the value my parent set" is an edit of the same assertion.
  const [row] = await ctx.exec
    .insert(nodeFacet)
    .values({
      nodeId: target.id,
      key: input.key,
      value: input.value,
      negated,
      setBy: ctx.principal.id,
    })
    .onConflictDoUpdate({
      target: [nodeFacet.nodeId, nodeFacet.key, nodeFacet.value],
      set: { negated, setBy: ctx.principal.id, setAt: sql`now()` },
    })
    .returning();
  if (!row) throw new Error('facet upsert returned no row');

  const eventSeq = await appendEvent(ctx.exec, {
    actorId: ctx.principal.id,
    nodeId: target.id,
    kind: 'facet.set',
    payload: { key: input.key, value: input.value, negated },
  });

  return {
    facet: {
      nodeId: row.nodeId,
      key: row.key,
      value: row.value,
      negated: row.negated,
      setBy: row.setBy,
      setAt: row.setAt,
    },
    eventSeq,
  };
}

export async function removeFacet(
  ctx: OperationContext,
  input: RemoveFacetInput,
): Promise<{ eventSeq: bigint }> {
  const target = (await resolveNodeRef(ctx.exec, input.node)).node;
  authorize(ctx, 'write', target);

  const deleted = await ctx.exec
    .delete(nodeFacet)
    .where(
      and(
        eq(nodeFacet.nodeId, target.id),
        eq(nodeFacet.key, input.key),
        eq(nodeFacet.value, input.value),
      ),
    )
    .returning({ key: nodeFacet.key });

  if (deleted.length === 0) {
    throw new NotFoundError(
      `node '${target.path}' does not carry facet '${input.key}:${input.value}'`,
      { nodeId: target.id, key: input.key, value: input.value },
    );
  }

  const eventSeq = await appendEvent(ctx.exec, {
    actorId: ctx.principal.id,
    nodeId: target.id,
    kind: 'facet.removed',
    payload: { key: input.key, value: input.value },
  });

  return { eventSeq };
}

/** Facets authored directly on a node. Inherited values are M2. */
export async function listFacets(
  ctx: OperationContext,
  ref: SetFacetInput['node'],
): Promise<NodeFacet[]> {
  const target = (await resolveNodeRef(ctx.exec, ref)).node;
  authorize(ctx, 'read', target);

  const rows = await ctx.exec.select().from(nodeFacet).where(eq(nodeFacet.nodeId, target.id));
  return rows.map((row) => ({
    nodeId: row.nodeId,
    key: row.key,
    value: row.value,
    negated: row.negated,
    setBy: row.setBy,
    setAt: row.setAt,
  }));
}
