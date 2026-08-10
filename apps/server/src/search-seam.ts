import type { Query, SearchResult } from '@lattice/schema';

/**
 * THE SEARCH SEAM — deliberately empty.
 *
 * `@lattice/search` is being built in parallel and is not a dependency of this package yet. The
 * design doc (§6.1) is unambiguous that there is exactly one search interface and that nothing
 * outside that package issues text queries, so this file does two things and no more:
 *
 *   1. States the provider shape `/search` is written against, taken from §6.1.
 *   2. Supplies a provider that returns nothing and says so, via `unavailable: true`.
 *
 * What this file must never become is a second search implementation. A `LIKE '%q%'` here would
 * be live in a week, would be the thing the CLI and MCP layers actually call, and would make the
 * real provider a migration instead of a drop-in. An endpoint that honestly returns nothing is a
 * smaller lie than one that returns different results from the real engine.
 *
 * When `@lattice/search` lands: delete `emptySearchProvider`, add the dependency, and pass the
 * real provider to `buildServer({ search })`. Nothing else in this package changes — the route,
 * the response shape, and the OpenAPI operation are already written against this interface.
 */

export type ResultKind = 'node' | 'message';

export interface SearchDoc {
  kind: ResultKind;
  id: string;
  path: string | null;
  title: string;
  text: string;
  fields: Record<string, string | string[]>;
}

export interface QueryOptions {
  limit: number;
  cursor?: string;
  kinds?: ReadonlySet<ResultKind>;
}

export interface ResultBatch {
  providerId: string;
  results: SearchResult[];
  exhausted: boolean;
}

/** §6.1, verbatim in shape. `query` is an async iterable so results can stream progressively. */
export interface SearchProvider {
  readonly id: string;
  readonly kinds: ReadonlySet<ResultKind>;

  index(docs: AsyncIterable<SearchDoc>): Promise<void>;
  upsert(docs: SearchDoc[]): Promise<void>;
  delete(ids: string[]): Promise<void>;

  query(q: Query, opts: QueryOptions): AsyncIterable<ResultBatch>;
}

/** Parses user text into the §6.4 AST. Owned by `@lattice/search`; injected the same way. */
export type QueryParser = (text: string) => Query;

/**
 * The stand-in. Returns nothing, exhausted immediately, and identifies itself so a caller can
 * tell "no provider is mounted" from "no results".
 */
export const emptySearchProvider: SearchProvider = {
  id: 'unavailable',
  kinds: new Set<ResultKind>(),

  async index(): Promise<void> {},
  async upsert(): Promise<void> {},
  async delete(): Promise<void> {},

  // eslint-disable-next-line require-yield
  async *query(): AsyncIterable<ResultBatch> {
    return;
  },
};
