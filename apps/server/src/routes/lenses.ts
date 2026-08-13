import { z } from 'zod';
import {
  archivedNodesWireSchema,
  createLensInputSchema,
  createdLensWireSchema,
  encodeLens,
  encodeLensEvaluation,
  encodeNode,
  lensEvaluationWireSchema,
  lensListWireSchema,
  lensWireSchema,
  updateLensInputSchema,
  updatedLensWireSchema,
} from '@lattice/schema';
import { nodeRefFromParam } from '../http/refs.js';
import type { Router } from '../http/route.js';

/**
 * Lens routes (§7.2).
 *
 * A lens IS a node, so this file is deliberately short: there is no `PATCH /lenses/:ref/title`,
 * no `POST /lenses/:ref/move`, and no lens-shaped facet endpoint. Those are `/nodes/:ref` and
 * they already work on a lens, because the resource under `/lenses` is the *query*, not a second
 * kind of node. A client that wants to rename a lens renames a node.
 *
 * `DELETE /lenses/:ref` archives rather than deletes, and returns the same shape
 * `POST /nodes/:ref/archive` does. Nothing in this system is hard-deleted except an edge, and a
 * lens carries a channel full of conversation — the thing archiving exists to keep. It is also
 * why the response says `archived: n`: archiving a lens with children archives the subtree, the
 * same rule every other node follows.
 *
 * The idempotency flag is set on all three writes. The rule it has to clear is that a route whose
 * response body carries a secret cannot replay one; these bodies are a node, a query string, a
 * grouping expression, and a boolean, so there is nothing here a stored replay could leak.
 */

const refParams = z.object({ ref: z.string().min(1) });

/** Query-string booleans arrive as text; this is the same shape the node routes use. */
const flag = (fallback: 'true' | 'false' = 'false') =>
  z
    .enum(['true', 'false'])
    .default(fallback)
    .transform((value) => value === 'true');

const listQuery = z.object({
  /** What a sidebar asks for. */
  pinnedOnly: flag(),
  includeArchived: flag(),
});

const evaluateQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Omit for the first page; otherwise the previous page's `nextCursor`, verbatim. */
  cursor: z.string().min(1).max(512).optional(),
  includeArchived: flag(),
});

export function registerLensRoutes(router: Router): void {
  router.add(
    {
      method: 'GET',
      url: '/lenses',
      operationId: 'listLenses',
      summary: 'List lenses',
      description:
        'Every lens, in path order, each carrying the node it is. Unpaginated: a lens is something somebody named on purpose, so the list is bounded by intent rather than by activity — it is the *results* of a lens that grow without bound, and those are paged.',
      tags: ['lenses'],
      query: listQuery,
      responses: [{ status: 200, schema: lensListWireSchema, description: 'The lenses.' }],
      errors: [401, 403],
    },
    async ({ query, caller, deps }) => {
      const lenses = await deps.service.listLenses(caller, {
        pinnedOnly: query.pinnedOnly,
        includeArchived: query.includeArchived,
      });
      return { body: { lenses: lenses.map(encodeLens) } };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/lenses',
      operationId: 'createLens',
      summary: 'Create a lens',
      description:
        'Creates the lens node, its channel, its `lens` row, and its events in one transaction — a lens is a node of kind `lens`, so it gets a path, a conversation, and an inbox like anything else. The query is compiled before anything is written: a syntax error is a `400` naming the offending token and its offset, never a half-created node.',
      tags: ['lenses'],
      body: createLensInputSchema,
      responses: [{ status: 201, schema: createdLensWireSchema, description: 'The created lens.' }],
      errors: [400, 401, 403, 404, 409],
      idempotent: true,
    },
    async ({ body, caller, deps }) => {
      const created = await deps.service.createLens(caller, body);
      return {
        status: 201,
        body: {
          lens: encodeLens(created.lens),
          channelId: created.channelId,
          eventSeq: created.eventSeq.toString(),
        },
        headers: { 'Lattice-Node-Id': created.lens.node.id },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/lenses/:ref',
      operationId: 'getLens',
      summary: 'Get a lens',
      description:
        'By UUID or by dot path, like every other node reference. A node that exists but is not a lens answers `404` saying which kind it actually is.',
      tags: ['lenses'],
      params: refParams,
      responses: [{ status: 200, schema: lensWireSchema, description: 'The lens.' }],
      errors: [400, 401, 403, 404],
    },
    async ({ params, caller, deps }) => {
      const lens = await deps.service.getLens(caller, nodeRefFromParam(params.ref));
      return { body: encodeLens(lens) };
    },
  );

  router.add(
    {
      method: 'PATCH',
      url: '/lenses/:ref',
      operationId: 'updateLens',
      summary: "Update a lens's query, grouping, or pinned flag",
      description:
        'Only the three fields that are the lens rather than the node. Title, objective, and state are `PATCH /nodes/:ref`; renaming or moving it is `POST /nodes/:ref/move`, alias included. `groupBy: null` clears the grouping and omitting it leaves it alone — the two are different requests. The query is recompiled in the same statement that stores it, so the source and the planner can never describe different queries.',
      tags: ['lenses'],
      params: refParams,
      body: updateLensInputSchema,
      responses: [{ status: 200, schema: updatedLensWireSchema, description: 'The updated lens.' }],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ params, body, caller, deps }) => {
      const updated = await deps.service.updateLens(caller, nodeRefFromParam(params.ref), body);
      return {
        body: { lens: encodeLens(updated.lens), eventSeq: updated.eventSeq.toString() },
      };
    },
  );

  router.add(
    {
      method: 'DELETE',
      url: '/lenses/:ref',
      operationId: 'archiveLens',
      summary: 'Archive a lens',
      description:
        'Soft archive through the ordinary node path, so it is subtree-aware, undone by `POST /nodes/:ref/unarchive`, and — for an agent — comes back as a proposal for a human to approve. A lens carries a channel full of conversation, which is precisely what archiving preserves and deletion would not.',
      tags: ['lenses'],
      params: refParams,
      responses: [
        { status: 200, schema: archivedNodesWireSchema, description: 'The archived lens node.' },
      ],
      errors: [400, 401, 403, 404, 409],
      idempotent: true,
    },
    async ({ params, caller, deps }) => {
      const archived = await deps.service.archiveLens(caller, nodeRefFromParam(params.ref));
      return {
        body: {
          node: encodeNode(archived.node),
          archived: archived.archived,
          eventSeq: archived.eventSeq.toString(),
        },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/lenses/:ref/evaluate',
      operationId: 'evaluateLens',
      summary: 'Run a lens',
      description:
        'Matching nodes with their state, counts by state category over the WHOLE match set (not the page), and per-group counts when the lens groups. Rows are ordered by last activity and paged by an opaque cursor. `unsupported` lists clauses that could not be evaluated — non-empty means those clauses were not applied and the result is a superset, which a client must say out loud rather than present as an answer. Results exclude lenses unless the query mentions `kind:lens`.',
      tags: ['lenses'],
      params: refParams,
      query: evaluateQuery,
      responses: [
        { status: 200, schema: lensEvaluationWireSchema, description: 'The evaluated lens.' },
      ],
      errors: [400, 401, 403, 404, 409],
    },
    async ({ params, query, caller, deps }) => {
      const evaluation = await deps.service.evaluateLens(
        caller,
        { lens: nodeRefFromParam(params.ref) },
        {
          limit: query.limit,
          includeArchived: query.includeArchived,
          ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        },
      );
      return { body: encodeLensEvaluation(evaluation) };
    },
  );
}
