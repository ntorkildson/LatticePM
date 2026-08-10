import { z } from 'zod';
import {
  createEdgeInputSchema,
  createdEdgeWireSchema,
  encodeEdge,
  eventAckWireSchema,
  uuidSchema,
} from '@lattice/schema';
import type { Router } from '../http/route.js';

/**
 * Edges: the dependency overlay (§4).
 *
 * They live entirely outside the tree — a move never touches one, because an edge references
 * UUIDs — and only `blocks` is required to stay acyclic. Both facts are enforced in core and in
 * the database; this file just carries JSON.
 */
export function registerEdgeRoutes(router: Router): void {
  router.add(
    {
      method: 'POST',
      url: '/edges',
      operationId: 'createEdge',
      summary: 'Create an edge',
      description:
        '`src` blocks `dst`: `dst` cannot proceed until `src` is resolved. A `blocks` edge that would close a loop is refused with `409` and the error names the offending chain, e.g. `A -> B -> C -> A`.',
      tags: ['edges'],
      body: createEdgeInputSchema,
      responses: [{ status: 201, schema: createdEdgeWireSchema, description: 'The created edge.' }],
      errors: [400, 401, 403, 404, 409],
      idempotent: true,
    },
    async ({ body, principal, deps }) => {
      const created = await deps.service.createEdge(principal, body);
      return {
        status: 201,
        body: { edge: encodeEdge(created.edge), eventSeq: created.eventSeq.toString() },
      };
    },
  );

  router.add(
    {
      method: 'DELETE',
      url: '/edges/:id',
      operationId: 'deleteEdge',
      summary: 'Delete an edge',
      description:
        'Edges are hard-deleted rather than archived: a link filed by mistake carries no history worth keeping, and a tombstone would have to be filtered by every dependency query forever. The `edge.deleted` event is the record.',
      tags: ['edges'],
      params: z.object({ id: uuidSchema }),
      responses: [
        { status: 200, schema: eventAckWireSchema, description: 'The emitted event sequence.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ params, principal, deps }) => {
      const deleted = await deps.service.deleteEdge(principal, params.id);
      return { body: { eventSeq: deleted.eventSeq.toString() } };
    },
  );
}
