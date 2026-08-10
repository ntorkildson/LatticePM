import { z } from 'zod';
import { inArray } from 'drizzle-orm';
import { node as nodeTable, principal as principalTable } from '@lattice/db';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';
import { toToolError } from '../errors.js';
import { encodeEvent, jsonResult } from '../format.js';
import { toNodeRef } from '../refs.js';

/**
 * `changelog` — the append-only event log, forward from a cursor.
 *
 * This is what makes an agent that wakes up hourly a client that has been disconnected for an
 * hour, rather than one that has to diff the world (§7.4). Same events, same `seq`, same ordering
 * as `GET /events` and the WebSocket feed: one event vocabulary across every transport.
 *
 * ON THE CURSOR, because it is the one thing that is easy to get wrong: `event.seq` is monotonic
 * and NOT gapless. `GENERATED ALWAYS AS IDENTITY` is not transactional, so a write that rolls
 * back burns a value. A missing number is a transaction that did not happen — never a lost event,
 * never a reason to re-fetch, never a reason to warn a human. Cursoring depends on monotonicity
 * alone. The cursor returned here is the last `seq` actually seen, never a computed successor.
 *
 * Scope follows the node, not the path. A subtree that moves keeps its ids, so a cursor over
 * `Game.Inventory` keeps reporting the same work after it becomes `Game.Systems.Inventory` — the
 * move itself arrives as a `node.moved` event, which is exactly what a watcher needs to learn.
 */
export function registerChangelogTool(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'changelog',
    {
      title: 'Events since a cursor',
      description:
        'Everything that changed since a cursor, oldest first: node creates, updates, moves, ' +
        'archives, state changes, facet changes, and edge changes, each with the acting ' +
        "principal and the affected node's current path, plus the raw payload. " +
        'Pass the `cursor` from a previous changelog or from node_brief. Scope to a node to get ' +
        'that node and its subtree. Cursors are monotonic but not gapless: a skipped number is a ' +
        'rolled-back write, not a lost event — do not re-fetch, do not report it.',
      inputSchema: {
        cursor: z
          .string()
          .regex(/^\d+$/)
          .optional()
          .describe('Exclusive lower bound (an event seq). Omit to read from the beginning.'),
        scope: z
          .string()
          .optional()
          .describe('Node path or UUID. Restricts to that node and its descendants.'),
        limit: z.number().int().min(1).max(500).default(50),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ cursor, scope, limit }) => {
      try {
        const { service, principal, db } = deps;

        let nodeId: string | undefined;
        if (scope !== undefined) {
          const resolved = await service.getNode(principal, toNodeRef(scope));
          nodeId = resolved.node.id;
        }

        const events = await service.listEvents(principal, {
          ...(cursor === undefined ? {} : { afterSeq: BigInt(cursor) }),
          ...(nodeId === undefined ? {} : { nodeId, includeSubtree: true }),
          limit,
        });

        const nodeIds = [
          ...new Set(events.map((e) => e.nodeId).filter((id): id is string => id !== null)),
        ];
        const actorIds = [
          ...new Set(events.map((e) => e.actorId).filter((id): id is string => id !== null)),
        ];

        const paths = new Map<string, string>();
        if (nodeIds.length > 0) {
          const rows = await db
            .select({ id: nodeTable.id, path: nodeTable.path })
            .from(nodeTable)
            .where(inArray(nodeTable.id, nodeIds));
          for (const row of rows) paths.set(row.id, row.path);
        }

        const actors = new Map<string, string>();
        if (actorIds.length > 0) {
          const rows = await db
            .select({ id: principalTable.id, handle: principalTable.handle })
            .from(principalTable)
            .where(inArray(principalTable.id, actorIds));
          for (const row of rows) actors.set(row.id, row.handle);
        }

        const last = events[events.length - 1];
        return jsonResult({
          events: events.map((event) =>
            encodeEvent(
              event,
              event.nodeId === null ? null : (paths.get(event.nodeId) ?? null),
              event.actorId === null ? null : (actors.get(event.actorId) ?? null),
            ),
          ),
          // The last seq actually seen, never a successor. An empty page echoes the cursor back
          // so a polling agent's next call is identical to this one.
          cursor: last === undefined ? (cursor ?? null) : last.seq.toString(),
          // True when the page was filled: there may be more waiting, so poll again immediately
          // rather than sleeping.
          more: events.length === limit,
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}
