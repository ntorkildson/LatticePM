import {
  nodeDeltaPageSchema,
  nodeSnapshotSchema,
  searchDeltaQuerySchema,
  searchQuerySchema,
  searchResponseSchema,
  type SearchResult,
  type SearchUnsupported,
} from '@lattice/schema';
import { encodeSearchResult } from '../search-seam.js';
import { buildNodeDeltaPage, buildNodeSnapshot, DEFAULT_DELTA_LIMIT } from '../search/corpus.js';
import type { Router } from '../http/route.js';

/**
 * `/search` and the two sync routes behind the client index.
 *
 * This file contains no query implementation and must never grow one. `@lattice/search` owns the
 * parser, the AST, every provider, and the ranking model (§6.1); what lives here is the mapping
 * between HTTP and that module — parse, run, encode — plus the two endpoints that feed the
 * browser's copy of the node corpus.
 *
 * The temptation refused here is a quick `ILIKE '%q%'`. It would ship in an afternoon, it would
 * be what the CLI and the MCP tools actually called, and it would disagree with the real engine
 * on every query containing a `-`, a `/regex/`, or a `**`.
 */
export function registerSearchRoutes(router: Router): void {
  router.add(
    {
      method: 'GET',
      url: '/search',
      operationId: 'search',
      summary: 'Search nodes and messages',
      description:
        'Query language of §6.4: literal substring by default and case-insensitive, space for AND, `|` for OR, `-` to negate, quotes for a phrase, `/regex/`, `*` and `**` path globs, and the field filters `path:`, `facet:k=v`, `state:`, `kind:`, `assignee:`, `in:`, `is:`, `has:`. A term the parser cannot understand is dropped and reported in `errors` rather than failing the request, so a typo narrows the results instead of erasing them. Server-side this searches messages; node hits come from the client-side index synced through `/search/snapshot` and `/search/deltas`.',
      tags: ['search'],
      query: searchQuerySchema,
      responses: [{ status: 200, schema: searchResponseSchema, description: 'Merged results.' }],
      errors: [400, 401, 403],
    },
    async ({ query, deps }) => {
      const { search, parseQuery } = deps;
      if (search === null || parseQuery === null) {
        return {
          body: {
            results: [],
            cursor: null,
            providers: [],
            unavailable: true,
            errors: [],
            unsupported: [],
          },
        };
      }

      const parsed = parseQuery(query.q);
      const results: SearchResult[] = [];
      const providers = new Set<string>();
      const unsupported: SearchUnsupported[] = [];

      for await (const batch of search.search(parsed.query, {
        limit: query.limit,
        ...(query.includeArchived === undefined ? {} : { includeArchived: query.includeArchived }),
      })) {
        providers.add(batch.providerId);
        for (const clause of batch.unsupported ?? []) {
          unsupported.push({
            op: clause.op,
            providerId: batch.providerId,
            postFiltered: batch.postFiltered ?? false,
          });
        }
        for (const result of batch.results) {
          if (query.kind !== undefined && result.kind !== query.kind) continue;
          results.push(encodeSearchResult(result));
        }
        if (results.length >= query.limit) break;
      }

      return {
        body: {
          results: results.slice(0, query.limit),
          // No cursor yet: providers stream to exhaustion within one request and the limit caps
          // the page. A real cursor arrives with the first provider that cannot.
          cursor: null,
          providers: [...providers],
          unavailable: false,
          errors: parsed.errors.map((error) => ({
            code: error.code,
            message: error.message,
            start: error.start,
            end: error.end,
            ...(error.hint === undefined ? {} : { hint: error.hint }),
          })),
          unsupported,
        },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/search/snapshot',
      operationId: 'searchSnapshot',
      summary: 'The whole node corpus, for the client-side index',
      description:
        'A columnar snapshot of every node — archived included, bodies excluded — plus the `event.seq` it was built at (§6.3). Feed it to `LocalNodeProvider.loadSnapshot`, then follow `/search/deltas` and the `nodeDelta` frames on `/ws` to stay current. The version and the rows come from one database snapshot, so a snapshot never claims to be newer than its contents.',
      tags: ['search'],
      responses: [
        { status: 200, schema: nodeSnapshotSchema, description: 'The corpus and its version.' },
      ],
      errors: [401, 403],
    },
    async ({ deps }) => ({ body: await buildNodeSnapshot(deps.db) }),
  );

  router.add(
    {
      method: 'GET',
      url: '/search/deltas',
      operationId: 'searchDeltas',
      summary: 'Replay corpus changes from a cursor',
      description:
        "Ordered changes to the node corpus with `prevSeq > after`. Each delta names the version it applies after — `prevSeq` on the first equals `after`, and on every later one equals its predecessor's `seq` — because `event.seq` is monotonic but not gapless, so a client cannot detect a lost delta arithmetically. `resyncRequired` is always false in M1: the event log is append-only and every cursor is replayable.",
      tags: ['search'],
      query: searchDeltaQuerySchema,
      responses: [
        { status: 200, schema: nodeDeltaPageSchema, description: 'A run of ordered deltas.' },
      ],
      errors: [400, 401, 403],
    },
    async ({ query, deps }) => ({
      body: await buildNodeDeltaPage(
        deps.db,
        BigInt(query.after),
        query.limit ?? DEFAULT_DELTA_LIMIT,
      ),
    }),
  );
}
