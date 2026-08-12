import type { StateCategory } from '@lattice/schema';
import type { Query, ResultKind } from './ast.js';

/**
 * The provider interface.
 *
 * This is the deliverable. `LocalNodeProvider` and `PgMessageProvider` are the first two
 * implementations and both are replaceable: a Tantivy or Meilisearch provider implements this
 * and nothing above it changes (§6.6). Two properties make that credible.
 *
 * **The AST is the only query language that crosses the boundary.** No provider takes a string.
 * The parser is upstream of all of them, which is why the search box, a lens, `GET /search`, and
 * the MCP `search` tool cannot drift apart — there is one grammar and one AST.
 *
 * **A provider declares what it cannot do rather than approximating it.** `capabilities()`
 * reports the clauses a provider can evaluate itself; anything else it either post-filters over
 * its own candidates (and says so on the batch) or refuses. Postgres full-text and JavaScript
 * `RegExp` are not the same language, and a provider that silently pretends otherwise returns
 * wrong results that nobody can debug.
 */

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

/** A node as the index holds it. Mirrors `NodeSnapshotRow` with the wire types resolved. */
export interface NodeDoc {
  readonly kind: 'node';
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly nodeKind: string;
  /** The literal, user-defined workflow state. */
  readonly state: string;
  /** The fixed category the state rolls up to. */
  readonly stateCategory: StateCategory;
  readonly facets: Readonly<Record<string, readonly string[]>>;
  /** The owner's handle. */
  readonly assignee: string | null;
  /** The PM's handle. The twin of `assignee`; `pm:` and `has:pm` read it. */
  readonly pm: string | null;
  readonly author: string | null;
  readonly objective: string | null;
  /** Rarely present client-side; node bodies are unbounded and the snapshot omits them. */
  readonly body?: string | null;
  /** Epoch milliseconds. */
  readonly updatedAt: number;
  readonly archived: boolean;
  readonly hasProgress?: boolean;
}

/**
 * A message as a provider holds it.
 *
 * The Pg provider builds these from a join of `message` to its channel's node, which is why the
 * node-shaped fields are here: `in:Game.Audio from:nate` has to filter messages by their
 * channel's path, and a message's rank depends on the path and title of the work it is attached
 * to. Carrying them on the document is also what lets the JavaScript evaluator re-check a clause
 * that could not be pushed into SQL without a second query.
 */
export interface MessageDoc {
  readonly kind: 'message';
  readonly id: string;
  /** `channel_id`, which is the node id. */
  readonly channelId: string;
  /** The channel's node path, so path filters and path ranking work on messages too. */
  readonly path: string;
  readonly title: string;
  readonly text: string;
  readonly author: string | null;
  readonly messageClass: 'user' | 'system';
  readonly isDecision: boolean;
  readonly hasThread: boolean;
  readonly createdAt: number;
  readonly state: string;
  readonly stateCategory: StateCategory;
  readonly nodeKind: string;
  readonly facets: Readonly<Record<string, readonly string[]>>;
  readonly assignee: string | null;
  readonly pm: string | null;
  readonly objective: string | null;
  readonly archived: boolean;
  readonly hasChildren: boolean;
  readonly hasBlocker: boolean;
  readonly hasProgress: boolean;
}

export type SearchDoc = NodeDoc | MessageDoc;

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

/**
 * One additive contribution to a result's score.
 *
 * Every result carries the full list. This is not diagnostics-in-development; it ships, because
 * the ranking model's entire justification is that it can be argued with (§6.5). "Why is the
 * thing I wanted fourth" has to have an answer that is not "the ranker decided".
 */
export interface ScoreComponent {
  readonly signal: string;
  readonly weight: number;
  /** Human-readable: `segment 'UI'`, `title at 0`, `12 days old`. */
  readonly detail: string;
}

export interface Highlight {
  readonly field: 'path' | 'title' | 'objective' | 'body' | 'facet';
  readonly start: number;
  readonly end: number;
}

export interface SearchResult {
  readonly kind: ResultKind;
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly score: number;
  readonly components: readonly ScoreComponent[];
  readonly highlights: readonly Highlight[];
  /** The provider that produced this result. Survives merging. */
  readonly providerId: string;
  /** For message results: the channel node id. */
  readonly channelId?: string;
  /** A short excerpt, when the provider has one. */
  readonly snippet?: string;
}

export interface ResultBatch {
  readonly providerId: string;
  readonly results: readonly SearchResult[];
  readonly exhausted: boolean;
  /**
   * Clauses this provider could not evaluate in its own engine.
   *
   * Empty is the normal case. A non-empty list with `postFiltered: true` means the provider
   * fetched candidates and applied those clauses itself — correct, but slower. A non-empty list
   * with `postFiltered: false` means the clauses were ignored, and the UI must say so rather
   * than present the results as an answer.
   */
  readonly unsupported?: readonly Query[];
  readonly postFiltered?: boolean;
}

export interface QueryOptions {
  /** Maximum results to return in total across batches. */
  readonly limit?: number;
  /** Results per yielded batch. Providers may yield fewer. */
  readonly batchSize?: number;
  /** Include archived nodes. Off by default: archived work is not what you are looking for. */
  readonly includeArchived?: boolean;
  /** `Date.now()` at query time, injected so recency scoring is testable. */
  readonly now?: number;
  readonly signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

/** The clause families a provider may or may not be able to evaluate natively. */
export type Capability =
  | 'substr'
  | 'phrase'
  | 'regex'
  | 'glob'
  | 'field:path'
  | 'field:title'
  | 'field:body'
  | 'field:objective'
  | 'field:facet'
  | 'field:state'
  | 'field:stateCategory'
  | 'field:kind'
  | 'field:author'
  | 'field:assignee'
  | 'field:pm'
  | 'field:class'
  | 'field:date'
  | 'has:assignee'
  | 'has:pm'
  | 'has:objective'
  | 'has:body'
  | 'has:children'
  | 'has:decision'
  | 'has:thread'
  | 'has:progress'
  | 'has:facet'
  | 'has:archived'
  | 'has:blocker';

// ---------------------------------------------------------------------------
// The interface
// ---------------------------------------------------------------------------

export interface SearchProvider {
  /** `nodes-local`, `messages-pg`, … Appears on every result and every batch. */
  readonly id: string;
  /** What this provider can return. */
  readonly kinds: ReadonlySet<ResultKind>;
  /**
   * False for providers that are a view over someone else's table.
   * `PgMessageProvider` is one: messages are written by the chat service, and the tsvector
   * column is generated, so there is nothing for this module to index.
   */
  readonly writable: boolean;

  /** Everything this provider evaluates natively. Everything else is post-filtered or refused. */
  capabilities(): ReadonlySet<Capability>;

  /** Replace the corpus. */
  index(docs: AsyncIterable<SearchDoc> | Iterable<SearchDoc>): Promise<void>;
  /** Add or replace documents by id. */
  upsert(docs: readonly SearchDoc[]): Promise<void>;
  delete(ids: readonly string[]): Promise<void>;

  /**
   * Run a query.
   *
   * An async iterable of batches rather than a promise of an array, because progressive results
   * are the mechanism that makes hybrid search feel instant: node hits land in the list with no
   * network involved while message hits are still coming back from Postgres.
   */
  query(query: Query, options?: QueryOptions): AsyncIterable<ResultBatch>;
}

/** Thrown by `index`/`upsert`/`delete` on a provider whose `writable` is false. */
export class ProviderReadOnlyError extends Error {
  constructor(providerId: string, detail: string) {
    super(`provider '${providerId}' is read-only: ${detail}`);
    this.name = 'ProviderReadOnlyError';
  }
}

/** Thrown when a document of the wrong kind is handed to a provider. */
export class UnsupportedDocumentError extends Error {
  constructor(providerId: string, kind: string) {
    super(`provider '${providerId}' does not index documents of kind '${kind}'`);
    this.name = 'UnsupportedDocumentError';
  }
}
