import type { Query, QueryOptions, ResultBatch, SearchResult } from '@lattice/search';
import type {
  SearchHighlight,
  SearchResult as SearchResultWire,
  SearchScoreComponent,
} from '@lattice/schema';

/**
 * THE SEARCH SEAM — now closed.
 *
 * This file used to declare a `SearchProvider` interface and hand back an empty provider,
 * because `@lattice/search` was being built in parallel and could not be depended on. It is
 * built. The interface it declared was a sketch of the real one, and keeping a second copy
 * would have been the exact failure the original comment warned about — two search vocabularies
 * that drift — so the sketch is gone and the real types are re-exported from here.
 *
 * What the file still owns, and the reason it did not simply disappear:
 *
 *   1. **The engine shape the routes are written against.** `/search` runs a query across
 *      *several* providers, so what it needs is `SearchService`, not one provider. `SearchEngine`
 *      is the two methods it actually calls, which keeps the route testable with a stub and
 *      keeps `buildServer` free to be handed a differently-composed service.
 *   2. **The encoder.** `@lattice/search` results are richer than the wire shape — they carry
 *      score components and structured highlight ranges — and one place converts.
 *
 * The empty provider is gone with the sketch it implemented. A server built without search
 * carries `search: null`, and `/search` reads that directly to answer `unavailable: true` — an
 * engine that returns nothing would have made "not mounted" and "no results" the same response,
 * which is the distinction the original stand-in existed to preserve.
 *
 * What must never come back is a query implementation. A `LIKE '%q%'` here would be live in a
 * week, would be what the CLI and MCP layers actually call, and would disagree with the real
 * engine on every query containing a `-` or a `/regex/`.
 */

export type {
  Query,
  QueryOptions,
  ResultBatch,
  SearchDoc,
  SearchProvider,
  SearchResult,
  ResultKind,
} from '@lattice/search';

/**
 * What `/search` needs from the search module.
 *
 * `SearchService` from `@lattice/search` satisfies this structurally; so does a stub in a test.
 * Deliberately narrower than `SearchService` itself — the route has no business indexing.
 */
export interface SearchEngine {
  search(query: Query, options?: QueryOptions): AsyncIterable<ResultBatch>;
}

/**
 * Parses user text into the §6.4 AST.
 *
 * Returns diagnostics rather than throwing, which is not an implementation detail but the
 * contract: a query with one bad term still runs, minus that term, and the client underlines it
 * (`parseQuery` in `@lattice/search`). A parser that threw would turn a typo into an empty
 * screen.
 */
export type QueryParser = (text: string) => {
  query: Query;
  errors: readonly {
    code: string;
    message: string;
    start: number;
    end: number;
    hint?: string;
  }[];
};

/**
 * Search-module result to wire result.
 *
 * The two shapes differ in exactly one interesting way: `path` is always present on a provider
 * result (every indexed document hangs off a node) and nullable on the wire, because the API
 * has to leave room for a result kind that has no path. Everything else is a copy, including
 * the score components — see `searchScoreComponentSchema` for why they ship.
 */
export function encodeSearchResult(result: SearchResult): SearchResultWire {
  return {
    kind: result.kind,
    id: result.id,
    path: result.path,
    title: result.title,
    score: result.score,
    components: result.components.map((component): SearchScoreComponent => ({
      signal: component.signal,
      weight: component.weight,
      detail: component.detail,
    })),
    highlights: result.highlights.map((highlight): SearchHighlight => ({
      field: highlight.field,
      start: highlight.start,
      end: highlight.end,
    })),
    providerId: result.providerId,
    ...(result.channelId === undefined ? {} : { channelId: result.channelId }),
    ...(result.snippet === undefined ? {} : { snippet: result.snippet }),
  };
}
