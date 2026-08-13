import { and, eq, sql } from 'drizzle-orm';
import { facetValue, nodeFacet } from '@lattice/db';
import type { NodeFacet, RemoveFacetInput, ResolvedFacet, SetFacetInput } from '@lattice/schema';
import { authorize, type OperationContext } from './context.js';
import { NotFoundError, ValidationError } from './errors.js';
import { appendEvent } from './events.js';
import { resolveNodeRef } from './nodes.js';

/**
 * Facets carry aspect (§1).
 *
 * This file writes *authored* rows — the assertions somebody made about a node, negations
 * included. It does not compute the effective set and never writes `node.facets_resolved`.
 * Resolution belongs to the database as of migration 0007: triggers recompute the affected
 * subtree whenever a row here changes, whenever a node moves, and whenever a node is created.
 *
 * That split is the point. There are three writers of this graph already (the HTTP server, the
 * MCP server, the template and migration scripts) and a derived column maintained by application
 * code is correct only as long as every writer remembers. A resolved set that is silently stale
 * is worse than one that is empty — see 0007_facet_inheritance.sql, F1 — so the service layer
 * asserts and the database resolves.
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

/** The row shape the resolved-facet query below produces. */
interface ResolvedFacetRow extends Record<string, unknown> {
  key: string;
  value: string;
  origin: ResolvedFacet['origin'];
  negated: boolean;
  set_by: string | null;
  set_at: Date | string | null;
  source_id: string | null;
  source_path: string | null;
  source_title: string | null;
}

/**
 * Every facet that applies to a node, and where each one came from.
 *
 * Three populations in one list, which is the whole point: what this node asserts, what it
 * inherits, and what it refuses. A panel that showed only the first says "no facets" about a node
 * that a query would return for `facet:discipline=art`, and those two answers disagreeing is the
 * confusion this endpoint exists to end.
 *
 * The effective set is read from `node.facets_resolved` rather than recomputed here. It is the
 * same column search matches against (§12, migration 0007), so this endpoint cannot drift from
 * what `facet:` finds — if it disagreed, one of them would be lying and there would be no way to
 * tell which.
 *
 * **Attributing an inherited value** is the only interesting part. `source` is the *nearest*
 * strict ancestor that authors the value positively and still carries it in its own resolved set.
 * "Still carries it" is what makes the answer right when the chain has a negation in it: for
 * area(+art) → feature(−art) → task(+art) → subtask, the honest source for subtask is the task,
 * not the area, and ordering by `nlevel(path)` descending picks it. The ancestor's own resolved
 * set is checked through `@>`, which the `node_facets_gin` index answers.
 */
export async function listFacets(
  ctx: OperationContext,
  ref: SetFacetInput['node'],
): Promise<ResolvedFacet[]> {
  const target = (await resolveNodeRef(ctx.exec, ref)).node;
  authorize(ctx, 'read', target);

  const result = await ctx.exec.execute<ResolvedFacetRow>(sql`
    WITH own AS (
      SELECT nf.key, nf.value, nf.negated, nf.set_by, nf.set_at
        FROM node_facet nf
       WHERE nf.node_id = ${target.id}::uuid
    ),
    effective AS (
      SELECT e.key AS key, ev.value AS value
        FROM node n
        CROSS JOIN LATERAL jsonb_each(n.facets_resolved) AS e(key, value)
        CROSS JOIN LATERAL jsonb_array_elements_text(e.value) AS ev(value)
       WHERE n.id = ${target.id}::uuid
    )
    SELECT o.key                                                  AS key,
           o.value                                                AS value,
           CASE WHEN o.negated THEN 'negated' ELSE 'authored' END AS origin,
           o.negated                                              AS negated,
           o.set_by                                               AS set_by,
           o.set_at                                               AS set_at,
           NULL::uuid                                             AS source_id,
           NULL::text                                             AS source_path,
           NULL::text                                             AS source_title
      FROM own o
    UNION ALL
    SELECT f.key, f.value, 'inherited', false, src.set_by, src.set_at,
           src.id, src.path::text, src.title
      FROM effective f
      LEFT JOIN LATERAL (
             SELECT a.id, a.path, a.title, anf.set_by, anf.set_at
               FROM node a
               JOIN node_facet anf ON anf.node_id = a.id
                                  AND anf.key = f.key
                                  AND anf.value = f.value
                                  AND NOT anf.negated
              WHERE a.id <> ${target.id}::uuid
                AND ${target.path}::ltree <@ a.path
                AND a.facets_resolved @> jsonb_build_object(f.key, jsonb_build_array(f.value))
              ORDER BY nlevel(a.path) DESC
              LIMIT 1
           ) src ON true
     WHERE NOT EXISTS (SELECT 1 FROM own o WHERE o.key = f.key AND o.value = f.value)
     ORDER BY key, value
  `);

  return result.rows.map((row) => ({
    nodeId: target.id,
    key: row.key,
    value: row.value,
    negated: row.negated,
    origin: row.origin,
    setBy: row.set_by,
    setAt: row.set_at === null ? null : new Date(row.set_at),
    source:
      row.source_id === null
        ? null
        : { id: row.source_id, path: row.source_path!, title: row.source_title! },
  }));
}
