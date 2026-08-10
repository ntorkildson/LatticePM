import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  compareResults,
  formatQuery,
  IS_VALUES,
  type Query,
  type SearchResult,
} from '@lattice/search';
import type { McpDeps } from '../deps.js';
import { toToolError } from '../errors.js';
import { textResult } from '../format.js';

/**
 * `search` — the query language of §6.4, the same one the search box, lenses, and `GET /search`
 * take. One language, four surfaces: an agent that learns it from `lattice://query-reference`
 * writes queries a human can paste into the UI and get the same list back.
 *
 * "The same" is now literal. The parser and every provider come from `@lattice/search`; this
 * file contains no grammar, no matching and no ranking, and the interim copies that used to sit
 * beside it are deleted. They disagreed with the rest of the repo about `is:open`, which is what
 * a second implementation of a language always eventually does.
 *
 * Two things the tool guarantees on top of the module, both because the caller is an agent that
 * cannot see that an answer is wrong:
 *
 *   - **A clause the mounted providers cannot evaluate is REFUSED**, with a message naming it.
 *     `@lattice/search` reports such clauses on the batch (`unsupported`) and keeps going, which
 *     is right for a UI that can render a warning beside the list. There is nothing beside a
 *     tool result, so an unevaluated clause becomes an error here.
 *   - **A term the parser could not read is REFUSED** rather than dropped. Dropping it widens
 *     the query, and a wider answer looks exactly like a correct one.
 */
export function registerSearchTool(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'search',
    {
      title: 'Search',
      description:
        'Find nodes with the studio query language. Default is literal case-insensitive ' +
        'substring, not word search: `inven` matches Inventory. Space is AND, `|` is OR, `-` ' +
        'negates, quotes make a phrase, `/re/` is a regular expression. Field filters: path:, ' +
        'in:, title:, objective:, state:, kind:, assignee:, from:, facet:k=v, before:, after:, ' +
        `is:(${IS_VALUES.join('|')}), has:. Note that \`is:open\` is the open *category* — ` +
        'state:done spelled as a category — and "still live work" is `is:live`. Examples: ' +
        '`facet:discipline=art is:live`, `in:Game.Inventory -state:done`, `path:Game.*.UI`. ' +
        'Read lattice://query-reference for the full language and for which parts the mounted ' +
        'engine can evaluate today.',
      inputSchema: {
        q: z.string().min(1).describe('Query in the §6.4 language.'),
        limit: z.number().int().min(1).max(200).default(25),
        cursor: z.string().optional().describe('Opaque; from a previous response.'),
        includeArchived: z.boolean().default(false),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ q, limit, cursor, includeArchived }) => {
      try {
        const { search, parseQuery } = deps;
        if (search === null || parseQuery === null) {
          // Honest unavailability, the same answer `GET /search` gives while no engine is
          // mounted. "Nothing matched" and "search is not wired up" must never look alike.
          return textResult(
            'search is unavailable: no engine is mounted on this server. This is a deployment ' +
              'state, not an empty result. Use tree and node_brief to navigate meanwhile.',
          );
        }

        const parsed = parseQuery(q);
        if (parsed.errors.length > 0) {
          return errorResult('invalid_query', {
            message:
              `this query has ${parsed.errors.length === 1 ? 'a term' : 'terms'} the parser ` +
              'could not read. It is refused rather than run without them, because a dropped ' +
              'term widens the query and a wider answer looks exactly like a correct one.',
            errors: parsed.errors.map((error) => ({
              message: error.message,
              at: q.slice(error.start, error.end),
              ...(error.hint === undefined ? {} : { hint: error.hint }),
            })),
          });
        }

        const results: SearchResult[] = [];
        const unsupported: Query[] = [];
        const providers = new Set<string>();

        // No `limit` on the engine call: the tool pages with an offset cursor and needs the
        // total to report "20 of 138", and a ranked list cannot be paged without being ranked
        // whole. The node corpus is in memory and bounded by the size of the tree.
        for await (const batch of search.search(parsed.query, { includeArchived })) {
          providers.add(batch.providerId);
          results.push(...batch.results);
          if (batch.unsupported !== undefined && batch.postFiltered !== true) {
            unsupported.push(...batch.unsupported);
          }
        }

        const providerList = [...providers].sort().join(', ');
        if (unsupported.length > 0) {
          const clauses = [...new Set(unsupported.map(formatQuery))];
          return errorResult('unsupported_query', {
            message:
              `the mounted search engine cannot evaluate: ${clauses.join(', ')}. The rest of ` +
              'the query was not run either, because a partial answer to a query you wrote is ' +
              'worse than none. Read lattice://query-reference for what this deployment can ' +
              'evaluate today.',
            unsupported: clauses,
            providers: [...providers].sort(),
          });
        }

        results.sort(compareResults);

        const offset = cursor === undefined ? 0 : Math.max(0, Number.parseInt(cursor, 10) || 0);
        const page = results.slice(offset, offset + limit);
        if (page.length === 0) {
          return textResult(
            offset === 0
              ? `no matches for: ${q}  (searched: ${providerList})`
              : `no more matches for: ${q}  (${results.length} total, searched: ${providerList})`,
          );
        }

        const lines = page.map((result) => `${result.path}  ${result.title}`);
        const nextOffset = offset + page.length;
        const footer =
          `-- ${page.length} of ${results.length} via ${providerList}` +
          (nextOffset >= results.length ? '' : `; cursor: ${nextOffset}`);
        return textResult([...lines, footer].join('\n'));
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function errorResult(
  code: string,
  detail: Record<string, unknown>,
): { isError: true; content: { type: 'text'; text: string }[] } {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify({ error: code, ...detail }) }],
  };
}
