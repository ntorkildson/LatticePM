import type { Query } from './ast.js';
import { parseQuery, type ParseResult } from './parse/parse.js';
import { compareResults } from './rank.js';
import type { QueryOptions, ResultBatch, SearchProvider, SearchResult } from './types.js';

/**
 * Running one query across several providers.
 *
 * The merge is the last piece of the hybrid design (§6.2): node hits appear immediately with no
 * network involved, message hits stream in underneath and fill the same list progressively, and
 * the perceived latency of the whole search is the latency of the local part, which is zero.
 *
 * Batches are forwarded as they arrive rather than gathered and sorted at the end, because
 * gathering would throw away exactly the property that makes this feel instant. A caller that
 * wants a single sorted array asks for one — `collect` — and pays the full latency knowingly.
 */
export class SearchService {
  constructor(private readonly providers: readonly SearchProvider[]) {}

  /** Parse without running, for a UI that wants to underline errors as the user types. */
  parse(source: string): ParseResult {
    return parseQuery(source);
  }

  /**
   * Run against every provider concurrently and yield batches in arrival order.
   *
   * A provider that throws does not take the others down: its failure is reported as an
   * exhausted, empty batch. One provider being unreachable should degrade a hybrid search, not
   * end it — losing message results is annoying, losing the node results that were already in
   * memory would be absurd.
   */
  async *search(query: Query, options: QueryOptions = {}): AsyncIterable<ResultBatch> {
    const iterators = this.providers.map((provider) =>
      provider.query(query, options)[Symbol.asyncIterator](),
    );

    interface Pending {
      readonly index: number;
      readonly promise: Promise<{ index: number; result: IteratorResult<ResultBatch> }>;
    }

    const advance = (index: number): Pending => ({
      index,
      promise: iterators[index]!.next().then(
        (result) => ({ index, result }),
        () => ({ index, result: { done: true, value: undefined } as IteratorResult<ResultBatch> }),
      ),
    });

    let pending: Pending[] = iterators.map((_, index) => advance(index));

    while (pending.length > 0) {
      const settled = await Promise.race(pending.map((entry) => entry.promise));
      pending = pending.filter((entry) => entry.index !== settled.index);
      if (settled.result.done === true) continue;
      yield settled.result.value;
      pending.push(advance(settled.index));
    }
  }

  /** Everything, merged and ranked. Nodes beat messages at equal score. */
  async collect(
    query: Query,
    options: QueryOptions = {},
  ): Promise<{ results: SearchResult[]; unsupported: Query[] }> {
    const results: SearchResult[] = [];
    const unsupported: Query[] = [];
    for await (const batch of this.search(query, options)) {
      results.push(...batch.results);
      if (batch.unsupported !== undefined) unsupported.push(...batch.unsupported);
    }
    results.sort(compareResults);
    return {
      results: options.limit === undefined ? results : results.slice(0, options.limit),
      unsupported,
    };
  }
}
