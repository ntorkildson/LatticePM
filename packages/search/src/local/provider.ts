import type { NodeDelta, NodeSnapshot } from '@lattice/schema';
import type { Query, ResultKind } from '../ast.js';
import {
  openStateComponent,
  recencyBoost,
  recencyComponent,
  totalScore,
  DEFAULT_WEIGHTS,
  type RankWeights,
} from '../rank.js';
import {
  UnsupportedDocumentError,
  type Capability,
  type Highlight,
  type QueryOptions,
  type ResultBatch,
  type ScoreComponent,
  type SearchDoc,
  type SearchProvider,
  type SearchResult,
} from '../types.js';
import { compile } from './match.js';
import { decodeDelta, decodeSnapshot } from './snapshot.js';
import { NodeStore } from './store.js';

/**
 * The in-memory node provider — the one that buys sub-frame as-you-type latency.
 *
 * It runs in the browser over the synced snapshot (§6.2, §6.3). A studio-scale tree is thousands
 * of nodes; a linear scan of pre-lowercased columns over that is sub-millisecond, so results
 * redraw before the next frame and there is no spinner between `G` and `Ga`. It also gives real
 * JavaScript `RegExp` for free, which is the feature nobody gets by pushing regex into Postgres.
 *
 * The synchronous entry point is `querySync`, and it is the one the UI should call. `query`
 * exists because the interface is shared with providers that genuinely stream, and it wraps
 * `querySync` rather than the other way around — an async wrapper around a fast synchronous scan
 * costs a microtask; a synchronous shim over an async engine is not possible.
 */
export class LocalNodeProvider implements SearchProvider {
  readonly id: string;
  readonly kinds: ReadonlySet<ResultKind> = new Set<ResultKind>(['node']);
  readonly writable = true;

  private readonly store = new NodeStore();
  private readonly weights: RankWeights;
  private currentVersion = 0n;

  constructor(options: { id?: string; weights?: RankWeights } = {}) {
    this.id = options.id ?? 'nodes-local';
    this.weights = options.weights ?? DEFAULT_WEIGHTS;
  }

  /** The `event.seq` this index is current as of. */
  get version(): bigint {
    return this.currentVersion;
  }

  get size(): number {
    return this.store.size;
  }

  capabilities(): ReadonlySet<Capability> {
    const capabilities: Capability[] = [
      'substr',
      'phrase',
      'regex',
      'glob',
      'field:path',
      'field:title',
      'field:objective',
      'field:facet',
      'field:state',
      'field:stateCategory',
      'field:kind',
      'field:author',
      'field:assignee',
      'field:pm',
      'field:class',
      'field:date',
      'has:assignee',
      'has:pm',
      'has:objective',
      'has:children',
      'has:facet',
      'has:progress',
      'has:archived',
      'has:decision',
      'has:thread',
    ];
    // Node bodies are not part of the synced corpus, so body clauses are answerable only when a
    // caller has fed this provider documents that carry them.
    if (this.store.hasBodies) capabilities.push('field:body', 'has:body');
    return new Set(capabilities);
  }

  // -------------------------------------------------------------------------
  // Writing
  // -------------------------------------------------------------------------

  async index(docs: AsyncIterable<SearchDoc> | Iterable<SearchDoc>): Promise<void> {
    this.store.clear();
    if (Symbol.asyncIterator in docs) {
      for await (const doc of docs as AsyncIterable<SearchDoc>) this.put(doc);
    } else {
      for (const doc of docs as Iterable<SearchDoc>) this.put(doc);
    }
  }

  async upsert(docs: readonly SearchDoc[]): Promise<void> {
    for (const doc of docs) this.put(doc);
  }

  async delete(ids: readonly string[]): Promise<void> {
    for (const id of ids) this.store.delete(id);
  }

  private put(doc: SearchDoc): void {
    if (doc.kind !== 'node') throw new UnsupportedDocumentError(this.id, doc.kind);
    this.store.upsert(doc);
  }

  // -------------------------------------------------------------------------
  // Snapshot sync
  // -------------------------------------------------------------------------

  /** Replace the corpus wholesale and adopt the snapshot's version. */
  loadSnapshot(snapshot: NodeSnapshot, options: { validate?: boolean } = {}): void {
    const decoded = decodeSnapshot(snapshot, options);
    this.store.clear();
    for (const doc of decoded.docs) this.store.upsert(doc);
    this.currentVersion = decoded.version;
  }

  /**
   * Apply one delta.
   *
   * The three outcomes are the entire reconciliation story (§6.3), and they key on `prevSeq`
   * rather than on `seq` arithmetic because `event.seq` is monotonic but not gapless — a
   * rolled-back write burns a value, so `seq === version + 1` is not a test for "nothing was
   * missed" and a client that used it would resync constantly.
   *
   *  - `applied` — `prevSeq` matched; the index moved forward.
   *  - `stale`   — already seen; ignored, which makes redelivery harmless.
   *  - `gap`     — something was missed; the caller must replay or re-snapshot.
   */
  applyDelta(delta: NodeDelta): 'applied' | 'stale' | 'gap' {
    const decoded = decodeDelta(delta);
    if (decoded.prevSeq < this.currentVersion) return 'stale';
    if (decoded.prevSeq > this.currentVersion) return 'gap';

    for (const id of decoded.deletes) this.store.delete(id);
    for (const doc of decoded.upserts) this.store.upsert(doc);
    this.currentVersion = decoded.seq;
    return 'applied';
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  /**
   * The as-you-type path: one synchronous pass, fully ranked.
   *
   * Returns the results *and* the clauses that could not be evaluated, so a caller that is not
   * going through `query`'s batching still learns that part of the query was not applied.
   */
  querySync(
    query: Query,
    options: QueryOptions = {},
  ): { results: SearchResult[]; unsupported: readonly Query[] } {
    const compiled = compile(query, this.store, this.weights);
    const now = options.now ?? Date.now();
    const includeArchived = options.includeArchived ?? false;
    const store = this.store;

    // Pass one: match and score numerically. No objects are allocated per match, because a
    // one-letter query matches most of the corpus and allocating there is what makes a search
    // box stutter.
    const rows: number[] = [];
    const scores: number[] = [];
    for (let row = 0; row < store.capacity; row += 1) {
      if (!store.alive[row]) continue;
      if (!includeArchived && store.archived[row]) continue;
      if (!compiled.test(row)) continue;
      let score = compiled.score(row, null, null);
      score += recencyBoost(this.weights, store.updatedAt[row]!, now);
      if (store.live[row]) score += this.weights.openState;
      rows.push(row);
      scores.push(score);
    }

    // Pass two: order. With a limit, a bounded selection avoids sorting tens of thousands of
    // entries to show fifty.
    const limit = options.limit;
    const order =
      limit !== undefined && limit < rows.length / 2
        ? selectTop(rows, scores, store, limit)
        : sortAll(rows, scores, store);

    // Pass three: explain, for the results that are actually being returned.
    const results: SearchResult[] = [];
    for (const index of order) {
      const row = rows[index]!;
      const components: ScoreComponent[] = [];
      const highlights: Highlight[] = [];
      compiled.score(row, components, highlights);
      components.push(recencyComponent(this.weights, store.updatedAt[row]!, now));
      if (store.live[row]) {
        components.push(openStateComponent(this.weights, store.states[row]!));
      }
      results.push({
        kind: 'node',
        id: store.ids[row]!,
        path: store.paths[row]!,
        title: store.titles[row]!,
        score: totalScore(components),
        components,
        highlights,
        providerId: this.id,
      });
    }

    return { results, unsupported: compiled.unsupported };
  }

  async *query(query: Query, options: QueryOptions = {}): AsyncIterable<ResultBatch> {
    const { results, unsupported } = this.querySync(query, options);
    const batchSize = options.batchSize ?? results.length;

    if (results.length === 0) {
      yield {
        providerId: this.id,
        results: [],
        exhausted: true,
        unsupported,
        postFiltered: false,
      };
      return;
    }

    for (let offset = 0; offset < results.length; offset += Math.max(1, batchSize)) {
      const slice = results.slice(offset, offset + Math.max(1, batchSize));
      yield {
        providerId: this.id,
        results: slice,
        exhausted: offset + slice.length >= results.length,
        unsupported,
        postFiltered: false,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

/**
 * Is candidate `a` worse than candidate `b`?
 *
 * The same total order `compareResults` applies to finished results — score, then path, then id
 * — expressed over row indices so that ordering never needs a `SearchResult` to exist. Every
 * result here is a node, so the kind tiebreak in `compareResults` cannot apply.
 */
function isWorse(
  a: number,
  b: number,
  rows: readonly number[],
  scores: readonly number[],
  store: NodeStore,
): boolean {
  if (scores[a] !== scores[b]) return scores[a]! < scores[b]!;
  const pathA = store.paths[rows[a]!]!;
  const pathB = store.paths[rows[b]!]!;
  if (pathA !== pathB) return pathA > pathB;
  return store.ids[rows[a]!]! > store.ids[rows[b]!]!;
}

function sortAll(rows: readonly number[], scores: readonly number[], store: NodeStore): number[] {
  const order = rows.map((_, index) => index);
  order.sort((a, b) => (isWorse(a, b, rows, scores, store) ? 1 : -1));
  return order;
}

/**
 * The best `k` candidates, in order, without sorting the rest.
 *
 * A min-heap of size `k` keyed on "worst first": every candidate is compared against the worst
 * of the current best `k`, and only a winner costs a sift. Showing fifty results out of nineteen
 * thousand matches is the normal case for a one-letter query, and this is what keeps that case
 * proportional to the corpus rather than to the corpus times its logarithm.
 */
function selectTop(
  rows: readonly number[],
  scores: readonly number[],
  store: NodeStore,
  k: number,
): number[] {
  if (k <= 0) return [];
  const heap: number[] = [];

  const siftUp = (start: number): void => {
    let index = start;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!isWorse(heap[index]!, heap[parent]!, rows, scores, store)) break;
      [heap[index], heap[parent]] = [heap[parent]!, heap[index]!];
      index = parent;
    }
  };

  const siftDown = (): void => {
    let index = 0;
    for (;;) {
      const left = index * 2 + 1;
      const right = left + 1;
      let worst = index;
      if (left < heap.length && isWorse(heap[left]!, heap[worst]!, rows, scores, store)) {
        worst = left;
      }
      if (right < heap.length && isWorse(heap[right]!, heap[worst]!, rows, scores, store)) {
        worst = right;
      }
      if (worst === index) break;
      [heap[index], heap[worst]] = [heap[worst]!, heap[index]!];
      index = worst;
    }
  };

  for (let index = 0; index < rows.length; index += 1) {
    if (heap.length < k) {
      heap.push(index);
      siftUp(heap.length - 1);
      continue;
    }
    if (isWorse(index, heap[0]!, rows, scores, store)) continue;
    heap[0] = index;
    siftDown();
  }

  heap.sort((a, b) => (isWorse(a, b, rows, scores, store) ? 1 : -1));
  return heap;
}
