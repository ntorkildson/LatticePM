import { z } from 'zod';
import { EDGE_KINDS } from '@lattice/schema';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';
import { toToolError } from '../errors.js';
import { jsonResult } from '../format.js';
import { toNodeRef } from '../refs.js';

/**
 * `edge_create` and `edge_delete` — the dependency graph, which the tree deliberately is not.
 *
 * §2: the tree carries where work lives and edges carry what depends on what, because a task can
 * be blocked by something in a different discipline three branches away and hierarchy cannot
 * express that without duplicating the node.
 *
 * ONLY DELETION IS GATED, and the asymmetry is the point. Adding a dependency is visible in both
 * nodes' briefs the moment it exists and is undone by deleting it. Deleting one is destructive in
 * the quiet way: a `blocks` edge that vanishes makes work look ready when the reason it was not
 * is simply gone, and no view anywhere says an edge used to be there. So `edge_delete` comes back
 * to an agent as a proposal.
 *
 * An edge is addressed by ID and has no path, so `node_brief` renders `edgeId` on every blocker
 * and on everything a node blocks — that is where the id an agent passes here comes from, and why
 * `format.ts` carries those uuids despite their cost.
 */
export function registerEdgeTools(server: McpServer, deps: McpDeps): void {
  registerEdgeCreate(server, deps);
  registerEdgeDelete(server, deps);
}

function registerEdgeCreate(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'edge_create',
    {
      title: 'Create an edge',
      description:
        'Record a relationship between two nodes that the tree cannot express. `blocks` means ' +
        'src blocks dst: dst cannot proceed until src is resolved, and it is what fills the ' +
        "`blockers` section of dst's brief. A `blocks` cycle is refused. Both ends take a path " +
        'or a UUID. Creating an edge is not gated for agents — it is visible in both briefs ' +
        'immediately and undone by edge_delete.',
      inputSchema: {
        kind: z
          .enum(EDGE_KINDS)
          .describe('blocks: src blocks dst. The other kinds carry no scheduling meaning.'),
        src: z.string().describe('Source node path or UUID. For `blocks`, the blocker.'),
        dst: z.string().describe('Destination node path or UUID. For `blocks`, the blocked node.'),
        note: z
          .string()
          .max(2000)
          .optional()
          .describe('Why. Rendered beside the blocker in the brief, so it is worth writing.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ kind, src, dst, note }) => {
      try {
        const created = await deps.service.createEdge(deps.caller, {
          kind,
          src: toNodeRef(src),
          dst: toNodeRef(dst),
          ...(note === undefined ? {} : { note }),
        });
        return jsonResult({
          id: created.edge.id,
          kind: created.edge.kind,
          eventSeq: created.eventSeq.toString(),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function registerEdgeDelete(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'edge_delete',
    {
      title: 'Delete an edge',
      description:
        'Remove a relationship by its id. Edge ids come from node_brief, which renders `edgeId` ' +
        'on every blocker and on everything a node blocks. GATED FOR AGENTS: an edge that ' +
        'vanishes makes work look ready when the reason it was not is gone and nothing records ' +
        'that it was ever there, so this comes back as a proposal for a human to approve.',
      inputSchema: {
        id: z.string().uuid().describe('The edge id, from node_brief.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ id }) => {
      try {
        const deleted = await deps.service.deleteEdge(deps.caller, id);
        return jsonResult({ deleted: id, eventSeq: deleted.eventSeq.toString() });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}
