import { z } from 'zod';
import { encodeEvent, eventPageWireSchema, uuidSchema } from '@lattice/schema';
import type { Router } from '../http/route.js';

const eventsQuery = z.object({
  /** Exclusive lower bound. Omit to read from the beginning of the log. */
  afterSeq: z
    .string()
    .regex(/^\d+$/)
    .optional()
    .transform((v) => (v === undefined ? undefined : BigInt(v))),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  nodeId: uuidSchema.optional(),
  includeSubtree: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

/**
 * The change feed (§7.4).
 *
 * This endpoint and the `/ws` socket carry the same event objects and the same cursor, which is
 * the reason there is no separate sync protocol: a client that drops the socket replays from
 * here and resubscribes, and an agent that wakes up hourly is only a client that has been
 * disconnected for an hour.
 *
 * `nextCursor` is the last returned `seq`, never a computed successor. `event.seq` is monotonic
 * but not gapless — `GENERATED ALWAYS AS IDENTITY` is not transactional, so a rolled-back write
 * burns a value — and treating a gap as a lost event is the specific mistake this shape avoids.
 */
export function registerEventRoutes(router: Router): void {
  router.add(
    {
      method: 'GET',
      url: '/events',
      operationId: 'listEvents',
      summary: 'Read the change feed',
      description:
        'Ascending by `seq`. Pass `afterSeq` to resume. `nodeId` restricts to one node, and with `includeSubtree=true` to everything beneath it as well.',
      tags: ['events'],
      query: eventsQuery,
      responses: [{ status: 200, schema: eventPageWireSchema, description: 'A page of events.' }],
      errors: [400, 401, 403],
    },
    async ({ query, principal, deps }) => {
      const events = await deps.service.listEvents(principal, {
        ...(query.afterSeq === undefined ? {} : { afterSeq: query.afterSeq }),
        ...(query.nodeId === undefined ? {} : { nodeId: query.nodeId }),
        includeSubtree: query.includeSubtree,
        limit: query.limit,
      });

      const last = events.at(-1);
      return {
        body: {
          events: events.map(encodeEvent),
          nextCursor: last === undefined ? null : last.seq.toString(),
        },
      };
    },
  );
}
