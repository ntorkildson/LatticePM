import { z } from 'zod';
import { eq, inArray } from 'drizzle-orm';
import { principal as principalTable } from '@lattice/db';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';
import { toToolError } from '../errors.js';
import { renderTree, textResult } from '../format.js';
import { toNodeRef } from '../refs.js';

/**
 * `tree` — the orient-yourself call.
 *
 * It answers "where am I and what is under me" in one read, and it is the first thing an agent
 * should call on a subtree it has not seen. The output is an indented outline, not JSON: a
 * fifty-node subtree as nested objects spends most of its bytes on braces and on field names
 * repeated fifty times, and nothing in the answer needs `sortKey` or `createdAt`.
 *
 * The rollup on every line counts ALL descendants, not just the ones inside the depth limit, so
 * a collapsed branch still reports "12 done, 3 blocked" instead of looking empty (§8.2). Counts
 * are by state *category* and never by literal state, because a subtree spans disciplines by
 * construction and `blockout` and `in_review` have to add up to something (D2).
 */
export function registerTreeTool(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'tree',
    {
      title: 'Subtree outline',
      description:
        'Outline of a subtree: one indented line per node with kind, state, assignee, title, and ' +
        'a per-category rollup of every descendant (blocked/active/open/done/dropped). ' +
        'Start here when you do not know the shape of an area. Omit `root` to list the roots of ' +
        'the whole tree. Depth is levels below the root; rollups still count past it.',
      inputSchema: {
        root: z
          .string()
          .optional()
          .describe('Node path (Game.Inventory.UI) or UUID. Omit for the whole tree.'),
        depth: z.number().int().min(0).max(12).default(2).describe('Levels below the root.'),
        includeArchived: z.boolean().default(false),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ root, depth, includeArchived }) => {
      try {
        const { service, principal } = deps;

        if (root === undefined) {
          // No root: the tree has any number of roots under D1, so this lists them with their
          // rollups rather than inventing a synthetic parent to hang them from.
          const roots = await service.listRoots(principal, { includeArchived });
          if (roots.length === 0) {
            return textResult(
              'The tree is empty. Nothing has been created yet — see node_create, and read ' +
                'lattice://registry for the node kinds this studio has defined.',
            );
          }
          const sections: string[] = [];
          for (const rootNode of roots) {
            const subtree = await service.getSubtree(
              principal,
              { id: rootNode.id },
              { depth, includeArchived },
            );
            sections.push(
              renderTree(subtree, {
                rootPath: rootNode.path,
                depth,
                assignees: await assigneeHandles(
                  deps,
                  subtree.map((entry) => entry.node.assigneeId),
                ),
              }),
            );
          }
          return textResult(sections.join('\n'));
        }

        const ref = toNodeRef(root);
        const subtree = await service.getSubtree(principal, ref, { depth, includeArchived });
        const assignees = await assigneeHandles(
          deps,
          subtree.map((entry) => entry.node.assigneeId),
        );
        const rootPath = subtree[0]?.node.path ?? root;
        return textResult(renderTree(subtree, { rootPath, depth, assignees }));
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

/**
 * Assignee ids to handles, in one query.
 *
 * `@dana` is worth four tokens; a UUID is worth roughly thirty and cannot be typed back at any
 * tool that wants a principal. The lookup is here rather than in `getSubtree` because it is a
 * presentation choice — the service returns ids, and an adapter decides how to show them.
 */
async function assigneeHandles(
  deps: McpDeps,
  ids: readonly (string | null)[],
): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => id !== null))];
  if (unique.length === 0) return new Map();

  const rows = await deps.db
    .select({ id: principalTable.id, handle: principalTable.handle })
    .from(principalTable)
    .where(
      unique.length === 1
        ? eq(principalTable.id, unique[0] as string)
        : inArray(principalTable.id, unique),
    );

  return new Map(rows.map((row) => [row.id, row.handle]));
}

export { assigneeHandles };
