import { z } from 'zod';
import {
  LENS_GROUP_BY_MAX_DEPTH,
  parseLensGroupBy,
  type LensEvaluation,
  type LensGroupBy,
} from '@lattice/schema';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';
import { toToolError } from '../errors.js';
import { compactRollup, jsonResult } from '../format.js';
import { toNodeRef } from '../refs.js';

/**
 * `lens_create` and `lens_eval` — saved queries that are nodes (§4, §8.2).
 *
 * The reason an agent should reach for these rather than for `search`: a lens has a channel. An
 * agent that runs the same query every morning and reports on it in three feature channels is
 * doing the thing lenses exist to stop. Creating the lens gives the concern one address and one
 * conversation, and `#Lens.UI` in a message resolves to it exactly as any other path does.
 *
 * `lens_eval` takes a saved lens OR an inline query, which is what §8.2's table asks for. The
 * inline form goes through the identical machinery — reference expansion, the lens-exclusion
 * rule, the planner, the same rollups — so it is a lens that was never written down rather than a
 * second evaluator with its own bugs.
 *
 * WHAT COMES BACK IS SHAPED, per §8.1. A lens over a large tree could match thousands of nodes,
 * and returning them would be exactly the "here are 400 messages" response that makes a tool
 * wrong. So the response leads with the counts — total and per group, over the WHOLE match set —
 * and carries one page of rows beneath them. An agent that wants to say "UI work is 4 blocked, 11
 * active" never pages at all.
 *
 * `unsupported` is escalated rather than reported. A UI can render "this clause was not applied"
 * beside a list; there is nothing beside a tool result, and an agent cannot see that an answer is
 * a superset of the question. So a clause that could not be evaluated is an error here, the same
 * decision `search` makes and for the same reason.
 */
export function registerLensTools(server: McpServer, deps: McpDeps): void {
  registerLensCreate(server, deps);
  registerLensEval(server, deps);
}

const groupByDescription =
  "How to group results: 'state' (the literal workflow state), 'facet:<key>' (one heading per " +
  `value of that facet, inherited values included), or 'path:<n>' for the first n path segments ` +
  `(n between 1 and ${LENS_GROUP_BY_MAX_DEPTH}). Omit for one flat list.`;

function registerLensCreate(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'lens_create',
    {
      title: 'Create a lens',
      description:
        'Save a query as a node. A lens gets a path, a channel, and an inbox like any other ' +
        'node, so a cross-cutting concern such as "all UI work" or "everything blocked on the ' +
        'audio pipeline" has one place to be discussed instead of being re-typed in three ' +
        'channels. The query is the same §6.4 language `search` takes; read lattice://query-reference ' +
        'first. A syntax error refuses the write and names the offending token, so nothing ' +
        'half-created is left behind. Not gated: creating a lens changes no work.',
      inputSchema: {
        title: z.string().min(1).max(500).describe('What the concern is called, e.g. "UI".'),
        query: z
          .string()
          .min(1)
          .max(2000)
          .describe('Query in the §6.4 language, e.g. `facet:system=ui -state:dropped`.'),
        parent: z
          .string()
          .optional()
          .describe(
            'Parent node path or UUID. Omit to create a root. Lenses usually live under a `Lens` area.',
          ),
        groupBy: z.string().optional().describe(groupByDescription),
        pinned: z
          .boolean()
          .default(false)
          .describe('Offer this lens in a sidebar. A preference, not a permission.'),
        objective: z.string().max(2000).optional().describe('Why this concern is worth a lens.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ title, query, parent, groupBy, pinned, objective }) => {
      try {
        const created = await deps.service.createLens(deps.caller, {
          title,
          query,
          ...(parent === undefined ? {} : { parent: toNodeRef(parent) }),
          ...(groupBy === undefined ? {} : { groupBy }),
          pinned,
          ...(objective === undefined ? {} : { objective }),
        });
        return jsonResult({
          id: created.lens.node.id,
          path: created.lens.node.path,
          query: created.lens.query,
          ...(created.lens.groupBy === null ? {} : { groupBy }),
          pinned: created.lens.pinned,
          channelId: created.channelId,
          eventSeq: created.eventSeq.toString(),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function registerLensEval(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'lens_eval',
    {
      title: 'Run a lens',
      description:
        'Evaluate a saved lens by path or UUID, or an inline query. Returns counts by state ' +
        'category over the WHOLE match set — open/active/blocked/done/dropped, the five fixed ' +
        'categories every studio-defined state rolls up to — plus per-group counts when the ' +
        'lens groups, plus one page of matching nodes. Read the counts before you page: they ' +
        'are the answer to "how is this going" and the rows are the answer to "which ones". ' +
        'Each row carries its edges, so what a node blocks and what blocks it is already here. ' +
        'Lenses are excluded from results unless the query says `kind:lens`.',
      inputSchema: {
        lens: z
          .string()
          .optional()
          .describe('A saved lens: path or UUID. Supply this or `query`, not both.'),
        query: z
          .string()
          .optional()
          .describe('An inline query in the §6.4 language, for a question not worth saving.'),
        groupBy: z
          .string()
          .optional()
          .describe(
            `${groupByDescription} Applies to \`query\` only; a saved lens groups the way it was saved.`,
          ),
        limit: z.number().int().min(1).max(200).default(25),
        cursor: z.string().optional().describe('Opaque; from a previous response.'),
        includeArchived: z
          .boolean()
          .default(false)
          .describe('A query saying `is:archived` turns this on by itself.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ lens, query, groupBy, limit, cursor, includeArchived }) => {
      try {
        if ((lens === undefined) === (query === undefined)) {
          return toToolError(
            new Error('lens_eval takes exactly one of `lens` (a saved lens) or `query` (inline)'),
          );
        }

        const parsedGroupBy = groupBy === undefined ? undefined : parseGroupBy(groupBy);

        const evaluation = await deps.service.evaluateLens(
          deps.caller,
          lens === undefined
            ? { query: query!, ...(parsedGroupBy === undefined ? {} : { groupBy: parsedGroupBy }) }
            : { lens: toNodeRef(lens) },
          { limit, includeArchived, ...(cursor === undefined ? {} : { cursor }) },
        );

        if (evaluation.unsupported.length > 0) {
          return toToolError(
            new Error(
              `this lens contains clauses that could not be evaluated: ${evaluation.unsupported.join(', ')}. ` +
                'The rows and the counts would describe a wider set than you asked for, so nothing is returned. ' +
                'Rewrite those clauses — a regular expression is the usual culprit.',
            ),
          );
        }

        return jsonResult(encodeEvaluation(evaluation));
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

/**
 * The one input this tool takes that no route does: an inline grouping override.
 *
 * `parseLensGroupBy` from `@lattice/schema` does the work — there is one grammar for `group_by`
 * and a second parser here would be the drift the shared package exists to prevent. All this adds
 * is turning null into a message an agent can act on.
 */
function parseGroupBy(expression: string): LensGroupBy {
  const parsed = parseLensGroupBy(expression);
  if (parsed === null) {
    throw new Error(`'${expression}' is not a grouping: use 'state', 'facet:<key>', or 'path:<n>'`);
  }
  return parsed;
}

/**
 * Counts first, rows second, and nothing an agent cannot act on.
 *
 * `node.id` travels on every row despite the cost, for the reason `format.ts` gives about edge
 * ids: an agent that wants to act on a result needs the handle the write tools take, and a path
 * is the other one. Both are cheap; the rest of a `Node` is not.
 */
function encodeEvaluation(evaluation: LensEvaluation): Record<string, unknown> {
  return {
    ...(evaluation.lens === null
      ? {}
      : { lens: evaluation.lens.node.path, title: evaluation.lens.node.title }),
    query: evaluation.query,
    total: evaluation.rollup.total,
    byCategory: compactRollup(evaluation.rollup) ?? {},
    ...(evaluation.groups === null
      ? {}
      : {
          groups: evaluation.groups.map((group) => ({
            group: group.label,
            byCategory: compactRollup(group.rollup) ?? {},
          })),
        }),
    rows: evaluation.rows.map((row) => ({
      id: row.node.id,
      path: row.node.path,
      title: row.node.title,
      kind: row.node.kind,
      state: row.node.state,
      category: row.node.stateCategory,
      ...(row.assignee === null ? {} : { assignee: row.assignee }),
      ...(row.pm === null ? {} : { pm: row.pm }),
      ...(row.groups.length === 0 ? {} : { groups: row.groups }),
      ...(row.edges.length === 0
        ? {}
        : {
            edges: row.edges.map((edge) => ({
              edgeId: edge.edgeId,
              kind: edge.kind,
              direction: edge.direction,
              path: edge.path,
              state: edge.state,
              category: edge.stateCategory,
              ...(edge.note === null ? {} : { note: edge.note }),
            })),
          }),
    })),
    hasMore: evaluation.hasMore,
    ...(evaluation.hasMore && evaluation.nextCursor !== null
      ? { cursor: evaluation.nextCursor }
      : {}),
  };
}
