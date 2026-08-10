import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';
import { toToolError } from '../errors.js';
import { textResult } from '../format.js';
import { UnsupportedClauseError } from '../search/seam.js';

/**
 * `search` — the query language of §6.4, the same one the search box, lenses, and `GET /search`
 * take. One language, four surfaces: an agent that learns it from `lattice://query-reference`
 * writes queries a human can paste into the UI.
 *
 * The provider behind it is injected (`apps/mcp/src/search/seam.ts`). Today it is the interim
 * node provider over `packages/core`; when `@lattice/search` lands it is that, and this file does
 * not change. What the tool guarantees regardless of provider: a clause the mounted provider
 * cannot evaluate is REFUSED with a message naming it, never dropped. An agent must be able to
 * trust that an empty result means "nothing matched".
 */
export function registerSearchTool(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'search',
    {
      title: 'Search',
      description:
        'Find nodes with the studio query language. Default is literal case-insensitive ' +
        'substring, not word search: `inven` matches Inventory. Space is AND, `-` negates, ' +
        'quotes make a phrase. Field filters: path:, in:, state:, kind:, assignee:, facet:k=v, ' +
        'is:open|active|blocked|done|dropped, has:assignee|objective|children|blockers. ' +
        'Examples: `facet:discipline=art is:open`, `in:Game.Inventory -state:done`, ' +
        '`path:Game.*.UI`. Read lattice://query-reference for the full language and for which ' +
        'parts the mounted provider can evaluate today.',
      inputSchema: {
        q: z.string().min(1).describe('Query in the §6.4 language.'),
        limit: z.number().int().min(1).max(200).default(25),
        cursor: z.string().optional().describe('Opaque; from a previous response.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ q, limit, cursor }) => {
      try {
        const { search, parseQuery } = deps;
        if (search === null || parseQuery === null) {
          // Honest unavailability, the same answer `GET /search` gives while no provider is
          // mounted. "Nothing matched" and "search is not wired up" must never look alike.
          return textResult(
            'search is unavailable: no provider is mounted on this server. This is a deployment ' +
              'state, not an empty result. Use tree and node_brief to navigate meanwhile.',
          );
        }

        const ast = parseQuery(q);
        const lines: string[] = [];
        let total: number | undefined;
        let nextCursor: string | undefined;
        let providerId = search.id;

        for await (const batch of search.query(ast, {
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        })) {
          providerId = batch.providerId;
          if (batch.total !== undefined) total = batch.total;
          if (batch.nextCursor !== undefined) nextCursor = batch.nextCursor;
          for (const result of batch.results) {
            lines.push(`${result.path ?? result.id}  ${result.title}`);
          }
        }

        if (lines.length === 0) {
          return textResult(`no matches for: ${q}  (provider: ${providerId})`);
        }

        const shown = total === undefined ? `${lines.length}` : `${lines.length} of ${total}`;
        const footer = `-- ${shown} via ${providerId}${nextCursor === undefined ? '' : `; cursor: ${nextCursor}`}`;
        return textResult([...lines, footer].join('\n'));
      } catch (error) {
        if (error instanceof UnsupportedClauseError) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify({
                  error: 'unsupported_query',
                  message: error.message,
                  unsupported: error.clauses,
                  supported: error.supported,
                }),
              },
            ],
          };
        }
        return toToolError(error);
      }
    },
  );
}
