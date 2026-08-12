import { z } from 'zod';
import { getPrincipalByHandle } from '@lattice/core';
import { uuidSchema } from '@lattice/schema';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';
import { toToolError } from '../errors.js';
import { encodeBrief, encodeNode, jsonResult } from '../format.js';
import { toNodeRef } from '../refs.js';

/**
 * `node_get`, `node_brief`, `node_create`.
 *
 * All three take a node the same way: a dot path or a UUID, in one `node` argument, with stale
 * paths resolved through the alias table (§7.3). An agent holding either form never has to ask
 * which tool wants which.
 */

export function registerNodeTools(server: McpServer, deps: McpDeps): void {
  registerNodeGet(server, deps);
  registerNodeBrief(server, deps);
  registerNodeCreate(server, deps);
}

function registerNodeGet(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'node_get',
    {
      title: 'Get a node',
      description:
        'The full record for one node, including `ext` fields: id, path, title, kind, state and ' +
        'its category, progress, objective, body, assignee id, timestamps. ' +
        'Accepts a dot path or a UUID; a path that has since been moved or renamed still ' +
        'resolves, and the response says so. For orientation prefer node_brief, which costs ' +
        'about the same and answers what is blocked, what is underneath, and what changed.',
      inputSchema: {
        node: z.string().describe('Node path (Game.Inventory.UI) or UUID.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ node }) => {
      try {
        const resolved = await deps.service.getNode(deps.principal, toNodeRef(node));
        return jsonResult({
          ...encodeNode(resolved.node),
          ...(resolved.viaAlias ? { resolvedFromAlias: resolved.requestedPath } : {}),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function registerNodeBrief(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'node_brief',
    {
      title: 'Orient on a node',
      description:
        'Everything needed to act on a node, in one call: objective, state (literal state plus ' +
        'its category and the workflow it comes from), assignee, facets, a rollup of children by ' +
        'state category with the notable ones named, open blockers from the edge graph with the ' +
        'blocking node and its state, what this node blocks, and recent activity from the event ' +
        'log, plus the pinned Decisions that hold on this node — who settled what, when, and why. ' +
        'Ends with a `cursor` — pass it to changelog later instead of re-reading the brief. ' +
        'Fields with nothing in them are omitted, so an absent `decisions` key means nothing has ' +
        'been decided here rather than that decisions do not exist. Descendant chat activity is ' +
        'deliberately not included: it is opt-in per node and unbounded.',
      inputSchema: {
        node: z.string().describe('Node path (Game.Inventory.UI) or UUID.'),
        activityLimit: z
          .number()
          .int()
          .min(0)
          .max(50)
          .default(5)
          .describe('Recent events to include, oldest first. 0 omits activity detail.'),
        notableLimit: z
          .number()
          .int()
          .min(0)
          .max(25)
          .default(5)
          .describe('Children to name, worst news first: blocked, then active, then the rest.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ node, activityLimit, notableLimit }) => {
      try {
        const brief = await deps.service.getNodeBrief(deps.principal, toNodeRef(node), {
          activityLimit,
          notableLimit,
        });
        return jsonResult(encodeBrief(brief));
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function registerNodeCreate(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'node_create',
    {
      title: 'Create a node',
      description:
        'Create a node under a parent (omit `parent` to create a root — the taxonomy is the ' +
        "studio's, and there is no fixed set of roots). The node enters its workflow's initial " +
        'state automatically; pass `state` only to override it, and only with a state that ' +
        "belongs to the workflow the node's kind resolves to. Read lattice://registry first for " +
        'the kinds and states this studio has defined — they are user-defined rows, not a fixed ' +
        'list. Creating a node also creates its channel, in the same transaction.',
      inputSchema: {
        parent: z.string().optional().describe('Parent path or UUID. Omit to create a root.'),
        title: z.string().min(1).max(500),
        kind: z
          .string()
          .min(1)
          .describe('A registered node kind, e.g. task. See lattice://registry.'),
        slug: z
          .string()
          .optional()
          .describe('Last path segment. Derived from the title when omitted.'),
        objective: z
          .string()
          .max(2000)
          .optional()
          .describe("The node's statement of done. Worth writing; it is what agents read first."),
        body: z.string().optional(),
        state: z.string().optional().describe("Overrides the workflow's initial state."),
        assignee: z.string().optional().describe('Principal handle, e.g. dana.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ parent, title, kind, slug, objective, body, state, assignee }) => {
      try {
        const { service, principal, db } = deps;

        let assigneeId: string | undefined;
        if (assignee !== undefined) {
          assigneeId = uuidSchema.safeParse(assignee).success
            ? assignee
            : (await getPrincipalByHandle(db, assignee)).id;
        }

        const created = await service.createNode(principal, {
          ...(parent === undefined ? {} : { parent: toNodeRef(parent) }),
          title,
          kind,
          ...(slug === undefined ? {} : { slug }),
          ...(objective === undefined ? {} : { objective }),
          ...(body === undefined ? {} : { body }),
          ...(state === undefined ? {} : { state }),
          ...(assigneeId === undefined ? {} : { assigneeId }),
        });

        return jsonResult({
          id: created.node.id,
          path: created.node.path,
          kind: created.node.kind,
          state: created.node.state,
          category: created.node.stateCategory,
          channelId: created.channelId,
          eventSeq: created.eventSeq.toString(),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}
