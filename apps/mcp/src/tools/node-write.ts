import { z } from 'zod';
import { getPrincipalByHandle } from '@lattice/core';
import { uuidSchema } from '@lattice/schema';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';
import { toToolError } from '../errors.js';
import { jsonResult } from '../format.js';
import { toNodeRef } from '../refs.js';

/**
 * `node_update`, `node_set_state`, `node_move`, `node_archive`, `node_unarchive`.
 *
 * The write half of the node surface, and the reason M1's standing instruction existed. Four of
 * these five are gated for an agent principal (§8.5): the tool calls the service, the service
 * refuses and files a proposal, and `toToolError` renders that refusal as a workflow. There is
 * deliberately no confirmation prompt, no "are you sure" argument, and no agent-only branch in
 * this file — the gate is in `packages/core`'s operation functions so that the CLI, the HTTP API,
 * and this adapter cannot disagree about what an agent may do.
 *
 * The `annotations` are set to what these operations ARE rather than to what would be convenient.
 * `node_set_state` carries `destructiveHint: true` because it is exactly the call that takes work
 * off the board, even though most transitions are harmless; a hint that is only true half the time
 * is still the honest hint, and the half where it is false costs a client a confirmation it did
 * not need. Nothing here is `idempotentHint: true`: every one of these emits an event, and calling
 * one twice as an agent files two proposals.
 */
export function registerNodeWriteTools(server: McpServer, deps: McpDeps): void {
  registerNodeUpdate(server, deps);
  registerNodeSetState(server, deps);
  registerNodeMove(server, deps);
  registerNodeArchive(server, deps);
  registerNodeUnarchive(server, deps);
}

/**
 * A principal argument: a handle, a UUID, or `null` to clear the field.
 *
 * Handles, because `@dana` is what a brief renders and what a person types, and an agent that had
 * to convert one into a UUID would need a directory call before every assignment.
 */
async function toPrincipalId(deps: McpDeps, value: string): Promise<string> {
  return uuidSchema.safeParse(value).success
    ? value
    : (await getPrincipalByHandle(deps.db, value)).id;
}

function registerNodeUpdate(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'node_update',
    {
      title: 'Update a node',
      description:
        'Change a node in place: title, objective, body, progress, `ext`, and the two assignment ' +
        'fields — `assignee` (who owns the work) and `pm` (who is driving it). Only the ' +
        'arguments you pass are touched; pass `null` to clear a nullable field. ' +
        'ASSIGNMENT COSTS A DIFFERENT PERMISSION: `assignee` and `pm` are authorized as `assign`, ' +
        'everything else as `write`, so a credential that may do the work here does not ' +
        'necessarily get to decide whose work it is — `whoami` reports both. `ext` REPLACES the ' +
        'whole object rather than merging into it. State has its own tool (node_set_state) and ' +
        'renaming is a move (node_move), because both do more than write a column.',
      inputSchema: {
        node: z.string().describe('Node path (Game.Inventory.UI) or UUID.'),
        title: z.string().min(1).max(500).optional(),
        objective: z
          .string()
          .max(2000)
          .nullable()
          .optional()
          .describe("The node's statement of done. null clears it."),
        body: z.string().nullable().optional(),
        progress: z.number().int().min(0).max(100).nullable().optional(),
        assignee: z
          .string()
          .nullable()
          .optional()
          .describe('Owner: a principal handle (dana) or UUID. null unassigns. Costs `assign`.'),
        pm: z
          .string()
          .nullable()
          .optional()
          .describe('Who is driving this node, as against who owns it. Same rules as `assignee`.'),
        ext: z
          .record(z.unknown())
          .optional()
          .describe('Plugin/extension fields. Replaces the whole object; send it complete.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ node, title, objective, body, progress, assignee, pm, ext }) => {
      try {
        const { service, caller } = deps;

        const assigneeId =
          assignee === undefined || assignee === null
            ? assignee
            : await toPrincipalId(deps, assignee);
        const pmId = pm === undefined || pm === null ? pm : await toPrincipalId(deps, pm);

        const patched = await service.patchNode(caller, toNodeRef(node), {
          ...(title === undefined ? {} : { title }),
          ...(objective === undefined ? {} : { objective }),
          ...(body === undefined ? {} : { body }),
          ...(progress === undefined ? {} : { progress }),
          ...(assigneeId === undefined ? {} : { assigneeId }),
          ...(pmId === undefined ? {} : { pmId }),
          ...(ext === undefined ? {} : { ext }),
        });

        return jsonResult({
          path: patched.node.path,
          // An empty list is the honest answer to "you sent values the node already held".
          // Reporting a change nobody made is how an agent concludes it has done its job.
          changed: patched.eventSeqs.length > 0,
          eventSeqs: patched.eventSeqs.map((value) => value.toString()),
          state: patched.node.state,
          ...(patched.node.assigneeId === null ? {} : { assigneeId: patched.node.assigneeId }),
          ...(patched.node.pmId === null ? {} : { pmId: patched.node.pmId }),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function registerNodeSetState(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'node_set_state',
    {
      title: 'Set a node state',
      description:
        'Move a node to another state in its own workflow. The state must be a key in that ' +
        'workflow — read lattice://registry, because states are rows this studio wrote and not a ' +
        'fixed list — and the transition must be one the workflow allows if it enforces them. ' +
        'GATED FOR AGENTS IN ONE DIRECTION: a transition into a `done` or `dropped` state takes ' +
        'work off the board, so it comes back as a proposal for a human to approve; every other ' +
        'transition, including picking work up, applies immediately.',
      inputSchema: {
        node: z.string().describe('Node path (Game.Inventory.UI) or UUID.'),
        state: z
          .string()
          .min(1)
          .describe(
            "A state key in this node's workflow, e.g. in_progress. See lattice://registry.",
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ node, state }) => {
      try {
        const change = await deps.service.setState(deps.caller, { node: toNodeRef(node), state });
        return jsonResult({
          path: change.node.path,
          from: change.fromState,
          to: change.toState,
          fromCategory: change.fromCategory,
          category: change.toCategory,
          eventSeq: change.eventSeq.toString(),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function registerNodeMove(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'node_move',
    {
      title: 'Move or rename a node',
      description:
        'Reparent a node, rename its last path segment, or both. A rename IS a move: it rewrites ' +
        'the path of every descendant, and the old path keeps resolving through the alias table, ' +
        'so nothing anybody has written down breaks. Pass `newParent: null` to promote the node ' +
        'to a root. GATED FOR AGENTS: a move changes the address of a whole subtree and of every ' +
        'link pasted anywhere, so it comes back as a proposal for a human to approve.',
      inputSchema: {
        node: z.string().describe('Node path (Game.Inventory.UI) or UUID.'),
        newParent: z
          .string()
          .nullable()
          .optional()
          .describe('New parent path or UUID. null promotes to a root. Omit to keep the parent.'),
        newSlug: z
          .string()
          .optional()
          .describe('New last path segment. Omit to keep it. This is the rename.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ node, newParent, newSlug }) => {
      try {
        const moved = await deps.service.moveNode(deps.caller, {
          node: toNodeRef(node),
          ...(newParent === undefined
            ? {}
            : { newParent: newParent === null ? null : toNodeRef(newParent) }),
          ...(newSlug === undefined ? {} : { newSlug }),
        });
        return jsonResult({
          from: moved.fromPath,
          to: moved.toPath,
          pathsRewritten: moved.rewritten,
          eventSeq: moved.eventSeq.toString(),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function registerNodeArchive(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'node_archive',
    {
      title: 'Archive a node',
      description:
        'Soft-archive a node and, by default, everything beneath it. Nothing is deleted: an ' +
        'archived node drops out of every default view and every rollup, and node_unarchive ' +
        'restores exactly the set one archive call hid. GATED FOR AGENTS: hiding work from every ' +
        'view at once is the canonical thing a human cannot tell happened by looking, so it comes ' +
        'back as a proposal for a human to approve.',
      inputSchema: {
        node: z.string().describe('Node path (Game.Inventory.UI) or UUID.'),
        includeDescendants: z
          .boolean()
          .default(true)
          .describe(
            'Archive the subtree. Leaving it false hides a parent whose children stay in every ' +
              'rollup, which is usually not what anybody wants.',
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ node, includeDescendants }) => {
      try {
        const archived = await deps.service.archiveNode(deps.caller, {
          node: toNodeRef(node),
          includeDescendants,
        });
        return jsonResult({
          path: archived.node.path,
          archived: archived.archived,
          eventSeq: archived.eventSeq.toString(),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function registerNodeUnarchive(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'node_unarchive',
    {
      title: 'Restore an archived node',
      description:
        'Undo an archive. It restores exactly the set of nodes that one archive call hid — the ' +
        'rows sharing its timestamp — so work archived separately or earlier stays archived, and ' +
        'there is nothing to choose. A node whose parent is still archived cannot be restored on ' +
        'its own; restore the parent first. GATED FOR AGENTS, for symmetry with archive rather ' +
        "than for danger: republishing a subtree into everybody's views is a decision, and a pair " +
        'of operations with different rules is a pair nobody can remember the reason for.',
      inputSchema: {
        node: z.string().describe('Node path (Game.Inventory.UI) or UUID.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ node }) => {
      try {
        const restored = await deps.service.unarchiveNode(deps.caller, { node: toNodeRef(node) });
        return jsonResult({
          path: restored.node.path,
          restored: restored.restored,
          eventSeq: restored.eventSeq.toString(),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}
