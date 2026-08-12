import type { StateCategory } from '@lattice/schema';
import { queryContains, type Query, type ResultKind } from '../ast.js';
import { compareResults, DEFAULT_WEIGHTS, totalScore, type RankWeights } from '../rank.js';
import {
  ProviderReadOnlyError,
  type Capability,
  type MessageDoc,
  type QueryOptions,
  type ResultBatch,
  type SearchProvider,
  type SearchResult,
} from '../types.js';
import { evaluateMessage, testMessage } from './message-match.js';
import { FACETS_COLUMN, FACETS_JOIN, Params, planQuery, type TextMode } from './sql.js';

/**
 * Server-side message search over Postgres.
 *
 * Messages are the corpus that will not fit the client — volume grows without bound — so they
 * stay on the server and stream back in batches (§6.2). This provider implements exactly the
 * same interface as the in-memory node provider, which is the point of it existing at all in a
 * milestone with no chat: it is the proof that `SearchProvider` is a real abstraction and not a
 * shape traced around one implementation.
 *
 * Both Postgres text indexes are used, and which one is a caller's explicit choice:
 * `pg_trgm` through `ILIKE` for the language's default literal-substring semantics, and
 * `tsvector` through `websearch_to_tsquery` for stemmed word search. See `sql.ts` for why those
 * two are offered as a choice rather than silently combined.
 *
 * `writable` is false. Messages are written by the chat service and `search_tsv` is a generated
 * column, so there is no indexing step for this module to own — the index is maintained by
 * Postgres on write, which is the ideal case of a provider that is a view over a table.
 */

/** The slice of `pg.Pool` this provider needs. Keeps the package free of a driver dependency. */
export interface SqlExecutor {
  query<R>(text: string, params: unknown[]): Promise<{ rows: R[] }>;
}

export interface PgMessageProviderOptions {
  readonly id?: string;
  readonly weights?: RankWeights;
  /** Default text semantics for bare terms. `substring` matches the query language's default. */
  readonly textMode?: TextMode;
  readonly defaultBatchSize?: number;
}

interface MessageRow {
  id: string;
  channel_id: string;
  path: string;
  title: string;
  text: string;
  author: string | null;
  class: 'user' | 'system';
  is_decision: boolean;
  has_thread: boolean;
  /**
   * `Date` when the executor is a `pg.Pool` (node-postgres parses `timestamptz` for you), but a
   * string when it is a wrapper whose driver-level type parsers have been replaced — Drizzle
   * installs its own, and its raw query path hands `timestamptz` back as
   * `2026-08-10 19:13:53.111697+00`. `SqlExecutor` is deliberately a structural slice, so this
   * provider does not get to assume which one it was handed. See `toEpochMillis`.
   */
  created_at: Date | string;
  state: string;
  state_category: StateCategory;
  node_kind: string;
  facets: Record<string, string[]>;
  assignee: string | null;
  pm: string | null;
  objective: string | null;
  archived: boolean;
  has_children: boolean;
  has_blocker: boolean;
  has_progress: boolean;
}

const TEXT_COLUMN = 'jsonb_block_text(m.body)';

const SELECT = `
  SELECT m.id,
         m.channel_id,
         n.path::text                                   AS path,
         n.title                                        AS title,
         ${TEXT_COLUMN}                                 AS text,
         author.handle                                  AS author,
         m.class                                        AS class,
         m.is_decision                                  AS is_decision,
         (m.thread_ts IS NOT NULL)                      AS has_thread,
         m.created_at                                   AS created_at,
         n.state                                        AS state,
         n.state_category                               AS state_category,
         n.kind                                         AS node_kind,
         ${FACETS_COLUMN}                               AS facets,
         assignee.handle                                AS assignee,
         pm.handle                                      AS pm,
         n.objective                                    AS objective,
         (n.archived_at IS NOT NULL)                    AS archived,
         EXISTS (SELECT 1 FROM node child WHERE child.parent_id = n.id)               AS has_children,
         EXISTS (SELECT 1 FROM edge e WHERE e.kind = 'blocks' AND e.dst_id = n.id)    AS has_blocker,
         (n.progress IS NOT NULL)                       AS has_progress
    FROM message m
    JOIN node n            ON n.id = m.channel_id
    JOIN principal author  ON author.id = m.author_id
    LEFT JOIN principal assignee ON assignee.id = n.assignee_id
    LEFT JOIN principal pm       ON pm.id = n.pm_id${FACETS_JOIN}`;

export class PgMessageProvider implements SearchProvider {
  readonly id: string;
  readonly kinds: ReadonlySet<ResultKind> = new Set<ResultKind>(['message']);
  readonly writable = false;

  private readonly weights: RankWeights;
  private readonly textMode: TextMode;
  private readonly defaultBatchSize: number;

  constructor(
    private readonly sql: SqlExecutor,
    options: PgMessageProviderOptions = {},
  ) {
    this.id = options.id ?? 'messages-pg';
    this.weights = options.weights ?? DEFAULT_WEIGHTS;
    this.textMode = options.textMode ?? 'substring';
    this.defaultBatchSize = options.defaultBatchSize ?? 50;
  }

  capabilities(): ReadonlySet<Capability> {
    const capabilities: Capability[] = [
      'substr',
      'phrase',
      'glob',
      'field:path',
      'field:title',
      'field:body',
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
      'has:body',
      'has:children',
      'has:decision',
      'has:thread',
      'has:progress',
      'has:facet',
      'has:archived',
      // The server has the edge table; the client snapshot does not. This is the one clause
      // this provider can answer and the in-memory one cannot.
      'has:blocker',
    ];
    // Note the absence of `regex`. Postgres regular expressions are POSIX and the query language
    // is JavaScript's; candidates are fetched and re-checked here rather than translated.
    return new Set(capabilities);
  }

  async index(): Promise<void> {
    throw new ProviderReadOnlyError(
      this.id,
      'messages are written by the chat service and search_tsv is a generated column, so there is nothing to index',
    );
  }

  async upsert(): Promise<void> {
    throw new ProviderReadOnlyError(this.id, 'use the chat service to write messages');
  }

  async delete(): Promise<void> {
    throw new ProviderReadOnlyError(this.id, 'use the chat service to delete messages');
  }

  /**
   * Stream results.
   *
   * Rows come back newest-first, which is both the cheapest ordering for Postgres — it is the
   * `message_channel_time_idx` order — and the right one for a corpus that streams: the most
   * recent discussion is what a partial result list should be showing while the rest arrives.
   * Each batch is score-sorted within itself, and the merge layer sorts across batches as they
   * land. A caller that needs a globally ranked message list collects to exhaustion first.
   */
  async *query(query: Query, options: QueryOptions = {}): AsyncIterable<ResultBatch> {
    const now = options.now ?? Date.now();
    const batchSize = options.batchSize ?? this.defaultBatchSize;
    const limit = options.limit ?? Number.POSITIVE_INFINITY;

    const params = new Params();
    const plan = planQuery(query, {
      params,
      textMode: this.textMode,
      textColumn: TEXT_COLUMN,
    });

    const conditions = ['m.deleted_at IS NULL'];
    if (options.includeArchived !== true) conditions.push('n.archived_at IS NULL');
    if (plan.sql !== null) conditions.push(plan.sql);

    const unsupported: Query[] = [];
    if (plan.residual !== null) {
      if (queryContains(plan.residual, (node) => node.op === 'regex')) {
        unsupported.push(plan.residual);
      }
    }

    let offset = 0;
    let emitted = 0;

    for (;;) {
      if (options.signal?.aborted === true) return;

      const pageParams = [...params.values, batchSize, offset];
      const text = `${SELECT}
   WHERE ${conditions.join('\n     AND ')}
   ORDER BY m.created_at DESC, m.id DESC
   LIMIT $${params.values.length + 1} OFFSET $${params.values.length + 2}`;

      const { rows } = await this.sql.query<MessageRow>(text, pageParams);
      const exhausted = rows.length < batchSize;

      const evaluateOptions = { assumeTextMatched: this.textMode === 'fts' };
      const results: SearchResult[] = [];
      for (const row of rows) {
        const doc = toDoc(row);
        // The residual is what SQL could not express — a real `RegExp`, most of the time.
        if (plan.residual !== null && !testMessage(plan.residual, doc, evaluateOptions)) continue;

        const evaluation = evaluateMessage(query, doc, this.weights, now, evaluateOptions);
        if (!evaluation.match) continue;

        results.push({
          kind: 'message',
          id: doc.id,
          path: doc.path,
          title: doc.title,
          score: totalScore(evaluation.components),
          components: evaluation.components,
          highlights: evaluation.highlights,
          providerId: this.id,
          channelId: doc.channelId,
          snippet: snippet(doc.text, evaluation.highlights),
        });
        emitted += 1;
        if (emitted >= limit) break;
      }

      results.sort(compareResults);
      const done = exhausted || emitted >= limit;

      if (results.length > 0 || done) {
        yield {
          providerId: this.id,
          results,
          exhausted: done,
          unsupported,
          postFiltered: plan.residual !== null,
        };
      }

      if (done) return;
      offset += rows.length;
    }
  }
}

/**
 * Coerce a driver timestamp to epoch milliseconds.
 *
 * Declaring a raw query's timestamp column `Date` and then calling `.getTime()` on it is a lie
 * TypeScript cannot catch, and it is the same lie that once made `listEvents` in `@lattice/core`
 * return a string where its signature promised a `Date`. Handling both shapes here costs one
 * `instanceof` per row and removes the trap from the seam entirely.
 */
function toEpochMillis(value: Date | string): number {
  if (value instanceof Date) return value.getTime();
  // Postgres renders `timestamptz` as `2026-08-10 19:13:53.111697+00`: a space separator and a
  // two-digit offset, neither of which is RFC 3339. `Date.parse` happens to accept it through
  // its implementation-defined fallback, but relying on that is relying on a footnote — so
  // normalise to a form every engine parses identically, and keep the fallback for anything
  // that does not match the expected shape.
  const normalised = value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  const millis = Date.parse(normalised);
  return Number.isNaN(millis) ? Date.parse(value) : millis;
}

function toDoc(row: MessageRow): MessageDoc {
  return {
    kind: 'message',
    id: row.id,
    channelId: row.channel_id,
    path: row.path,
    title: row.title,
    text: row.text,
    author: row.author,
    messageClass: row.class,
    isDecision: row.is_decision,
    hasThread: row.has_thread,
    createdAt: toEpochMillis(row.created_at),
    state: row.state,
    stateCategory: row.state_category,
    nodeKind: row.node_kind,
    facets: row.facets,
    assignee: row.assignee,
    pm: row.pm,
    objective: row.objective,
    archived: row.archived,
    hasChildren: row.has_children,
    hasBlocker: row.has_blocker,
    hasProgress: row.has_progress,
  };
}

const SNIPPET_RADIUS = 60;

function snippet(text: string, highlights: readonly { field: string; start: number }[]): string {
  const hit = highlights.find((highlight) => highlight.field === 'body');
  if (hit === undefined) return text.slice(0, SNIPPET_RADIUS * 2);
  const start = Math.max(0, hit.start - SNIPPET_RADIUS);
  const end = Math.min(text.length, hit.start + SNIPPET_RADIUS);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}
