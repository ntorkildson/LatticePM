import type { Actor, LatticeService } from '@lattice/core';
import {
  LocalNodeProvider,
  SearchService,
  type Capability,
  type Query,
  type QueryOptions,
  type ResultBatch,
  type ResultKind,
  type SearchDoc,
  type SearchProvider,
} from '@lattice/search';
import type { SearchEngine } from './seam.js';

/**
 * The MCP server's search engine: `@lattice/search`, over the live node corpus.
 *
 * §6.2 puts node search in an in-memory index rather than in SQL, and that decision is about the
 * *index*, not about the browser: a studio-scale tree is thousands of small rows, a linear scan
 * over pre-lowercased columns is sub-millisecond, and a JavaScript `RegExp` is a different and
 * better language than Postgres's POSIX one. An MCP server sitting next to the database is as
 * entitled to that index as a browser is — it just gets its corpus from `packages/core` instead
 * of from `GET /search/snapshot`.
 *
 * There is deliberately no second matcher, no second parser and no second ranking here. This
 * file's entire job is to keep `LocalNodeProvider` fed.
 *
 * ON FRESHNESS: the corpus is re-read on every query. An agent that creates a node and searches
 * for it in the next tool call must find it, and a stale index is exactly the failure an agent
 * cannot see. One `jsonb_agg` over a few thousand small rows is cheap next to the model round
 * trip that asked for it, so the simple thing is also the right thing at M1 scale. The moment it
 * is not, the fix is already written and tested elsewhere: `SnapshotSync` plus the delta stream
 * that `apps/server/src/search/corpus.ts` serves. Do not answer it with a SQL query instead.
 *
 * ON AUTHORISATION: the read goes through `service.readNodeCorpus(caller)`, which calls
 * `authorize()` like every other read. That is what makes `search` refuse a principal disabled
 * mid-session, rather than being the one tool that answers from memory. It takes an `Actor` — the
 * server passes the `Caller` its token produced — so the corpus this provider indexes is read
 * under the same credential every other tool call is made with.
 */
export class ServiceNodeProvider implements SearchProvider {
  readonly id: string;
  readonly kinds: ReadonlySet<ResultKind> = new Set<ResultKind>(['node']);
  /**
   * False: the corpus is the tree, and the tree is written through `packages/core`.
   *
   * `LocalNodeProvider` is writable and this is a view over it, but exposing `index`/`upsert`
   * here would offer callers a way to make the MCP server's answers disagree with the database.
   * The next read overwrites anything written, so the honest declaration is read-only.
   */
  readonly writable = false;

  private readonly inner: LocalNodeProvider;

  constructor(
    private readonly service: LatticeService,
    private readonly caller: Actor,
    options: { id?: string } = {},
  ) {
    this.id = options.id ?? 'nodes-local';
    this.inner = new LocalNodeProvider({ id: this.id });
  }

  capabilities(): ReadonlySet<Capability> {
    return this.inner.capabilities();
  }

  index(_docs: AsyncIterable<SearchDoc> | Iterable<SearchDoc>): Promise<void> {
    return Promise.reject(readOnly());
  }

  upsert(_docs: readonly SearchDoc[]): Promise<void> {
    return Promise.reject(readOnly());
  }

  delete(_ids: readonly string[]): Promise<void> {
    return Promise.reject(readOnly());
  }

  /**
   * Re-read the corpus.
   *
   * Called by the engine *before* it hands the query to `SearchService`, and deliberately not
   * from inside `query`. `SearchService` catches a provider's failure and reports it as an empty
   * exhausted batch — correct for a hybrid search, where losing message hits should not erase
   * the node hits already in memory, and exactly wrong for this read, because the failure it
   * would swallow is `authorize()` refusing a disabled principal. "Forbidden" must never arrive
   * as "no matches".
   */
  async refresh(): Promise<bigint> {
    const corpus = await this.service.readNodeCorpus(this.caller);
    await this.inner.index(corpus.docs);
    return corpus.version;
  }

  query(query: Query, options: QueryOptions = {}): AsyncIterable<ResultBatch> {
    return this.inner.query(query, options);
  }
}

function readOnly(): Error {
  return new Error(
    "provider 'nodes-local' is read-only here: its corpus is the tree, read through packages/core on every query",
  );
}

/**
 * The engine the MCP server mounts by default.
 *
 * One provider in M1. `PgMessageProvider` is not mounted because D3 puts chat out of Milestone 1
 * — there is no message corpus to search — and a provider over an empty table would make "no
 * messages exist yet" and "nothing matched" the same answer. Adding it later changes this
 * function and nothing else.
 */
export function createSearchEngine(service: LatticeService, caller: Actor): SearchEngine {
  const provider = new ServiceNodeProvider(service, caller);
  const search = new SearchService([provider]);
  return {
    providers: [provider],
    async *search(query, options) {
      await provider.refresh();
      yield* search.search(query, options);
    },
  };
}
