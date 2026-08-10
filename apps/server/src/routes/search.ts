import { searchQuerySchema, searchResponseSchema, type SearchResult } from '@lattice/schema';
import type { ResultKind } from '../search-seam.js';
import type { Router } from '../http/route.js';

/**
 * `GET /search` — written against the seam, deliberately not implemented here.
 *
 * `@lattice/search` owns the query parser and every provider (§6.1). Until it is mounted this
 * route answers `200` with an empty result set and `unavailable: true`, so a client can tell
 * "search is not wired up" from "nothing matched" without inspecting the deployment.
 *
 * The temptation this file exists to refuse is a quick `ILIKE '%q%'` fallback. It would ship in
 * an afternoon, it would be what the CLI and the MCP tools actually call, and it would return
 * different results from the real engine for every query with a `-` or a `/regex/` in it —
 * turning the arrival of the real provider into a behaviour change instead of a drop-in.
 */
export function registerSearchRoutes(router: Router): void {
  router.add(
    {
      method: 'GET',
      url: '/search',
      operationId: 'search',
      summary: 'Search nodes and messages',
      description:
        'Query language of §6.4: literal substring by default and case-insensitive, space for AND, `|` for OR, `-` to negate, quotes for a phrase, `/regex/`, `*` and `**` path globs, and the field filters `path:`, `facet:k=v`, `state:`, `kind:`, `assignee:`, `in:`, `is:`, `has:`. Returns `unavailable: true` while no provider is mounted.',
      tags: ['search'],
      query: searchQuerySchema,
      responses: [{ status: 200, schema: searchResponseSchema, description: 'Merged results.' }],
      errors: [400, 401, 403],
    },
    async ({ query, deps }) => {
      const { search, parseQuery } = deps;
      if (search === null || parseQuery === null) {
        return {
          body: { results: [], cursor: null, providers: [], unavailable: true },
        };
      }

      const ast = parseQuery(query.q);
      const kinds: ReadonlySet<ResultKind> | undefined =
        query.kind === undefined ? undefined : new Set<ResultKind>([query.kind]);

      const results: SearchResult[] = [];
      const providers = new Set<string>();
      for await (const batch of search.query(ast, {
        limit: query.limit,
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        ...(kinds === undefined ? {} : { kinds }),
      })) {
        providers.add(batch.providerId);
        results.push(...batch.results);
        if (results.length >= query.limit) break;
      }

      return {
        body: {
          results: results.slice(0, query.limit),
          cursor: null,
          providers: [...providers],
          unavailable: false,
        },
      };
    },
  );
}
