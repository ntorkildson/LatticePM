import type { Query, QueryOptions, ResultBatch, SearchProvider } from '@lattice/search';

/**
 * THE SEARCH SEAM — now closed.
 *
 * This file used to declare a `SearchProvider` interface by hand and ship an interim parser and
 * an interim provider beside it, because `@lattice/search` was being built on another branch and
 * could not be depended on. It is built, it is merged, and the stand-ins are deleted.
 *
 * They had to go rather than be left running. Two parsers in one repository is not redundancy,
 * it is two query languages, and they had already disagreed: the interim parser read `is:open`
 * as "not done and not dropped", while `@lattice/search`, the HTTP server, the docs, and the
 * README read it as the `open` category with the union spelled `is:live`. An agent that learned
 * the language from `lattice://query-reference` and pasted a query into the web client would
 * have got a different answer from the same string. That is the exact failure §6.1's "one search
 * module" rule exists to prevent, and the only fix is one parser.
 *
 * What this file still owns is the small amount of vocabulary the MCP tools are written against:
 *
 *   1. **`SearchEngine`** — the one method the `search` tool calls. `SearchService` from
 *      `@lattice/search` satisfies it structurally, and so does a stub in a test. The tool has no
 *      business indexing, so the seam does not offer it.
 *   2. **`QueryParser`** — the parser's shape, which returns diagnostics rather than throwing.
 *
 * Both are injectable through `createMcpServer({ search, parseQuery })`, which is how a test
 * mounts a different corpus and how a deployment could mount a different engine. What must never
 * come back is a query implementation in this directory.
 */

export type {
  Capability,
  NodeDoc,
  Query,
  QueryOptions,
  ResultBatch,
  ResultKind,
  SearchDoc,
  SearchProvider,
  SearchResult,
} from '@lattice/search';

/** What the `search` tool needs from the search module. `SearchService` satisfies it. */
export interface SearchEngine {
  search(query: Query, options?: QueryOptions): AsyncIterable<ResultBatch>;
  /**
   * The mounted providers, when the engine can name them.
   *
   * `lattice://query-reference` generates its "what works on this server today" section from
   * `capabilities()`, so the answer is a property of the deployment rather than a paragraph
   * somebody has to remember to update.
   */
  readonly providers?: readonly SearchProvider[];
}

/**
 * Parses user text into the §6.4 AST.
 *
 * Returns diagnostics rather than throwing, which is the contract and not an implementation
 * detail: a query with one bad term still parses, minus that term. The MCP `search` tool then
 * refuses it anyway — see the comment there — because for an agent a silently widened query is
 * indistinguishable from an answer.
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
