import type { Query, SearchResult } from '@lattice/schema';

/**
 * THE SEARCH SEAM.
 *
 * Byte-for-byte the same interface as `apps/server/src/search-seam.ts`, which is byte-for-byte
 * §6.1. `@lattice/search` is being built on another branch and is not in this worktree, so both
 * adapters state the shape they are written against and inject an implementation. When the real
 * package lands, both delete their stand-in, add the dependency, and pass the real provider in —
 * the tools, the resources, and the response shapes do not change.
 *
 * The duplication between the two files is deliberate and temporary. An MCP adapter that imports
 * from the HTTP adapter is the loop §7.1 forbids, and inventing a shared package for an
 * interface that is about to be deleted would be worse than copying twenty lines.
 *
 * The rule that keeps this seam honest: **a provider that cannot express a clause says so.** It
 * does not drop the clause and return a wider result set, and it does not silently narrow. §6.1
 * is explicit about this, and it matters most for agents, who cannot see that the answer is
 * wrong.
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
  /** Total matches, when the provider knows it. Used for "showing 20 of 138". */
  total?: number;
  /** The cursor to pass back for the next batch, when there is one. */
  nextCursor?: string;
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
 * Raised by a provider for a clause it cannot evaluate.
 *
 * Deliberately not a `ValidationError`: the query is valid, the language is the language, and
 * this particular provider is the thing that is short. The message says so, and names what it
 * *can* do, so an agent rewrites the query instead of concluding the tree is empty.
 */
export class UnsupportedClauseError extends Error {
  readonly clauses: string[];
  readonly supported: string[];

  constructor(clauses: string[], supported: string[]) {
    super(
      `this search provider cannot evaluate: ${clauses.join(', ')}. ` +
        `It supports: ${supported.join(', ')}. Read lattice://query-reference for the full language ` +
        `and for which parts are live today.`,
    );
    this.name = 'UnsupportedClauseError';
    this.clauses = clauses;
    this.supported = supported;
  }
}
