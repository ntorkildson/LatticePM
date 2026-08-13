import { sql, type SQL } from 'drizzle-orm';
import type { Executor } from '@lattice/db';
import type { NodeDoc } from '@lattice/search';
import { authorize, type OperationContext } from './context.js';

/**
 * The node corpus, as a search index wants it.
 *
 * One projection, two readers. `apps/server` turns this into `GET /search/snapshot` and the
 * delta stream that keeps a browser's `LocalNodeProvider` current (§6.3); `apps/mcp` feeds it
 * straight into a `LocalNodeProvider` of its own, because an MCP server holding the corpus in
 * memory *is* the client in §6.2's hybrid design — it just happens to live next to the database.
 *
 * The projection is here rather than in either adapter because the alternative is two SELECTs
 * that have to agree about what a node looks like to a search index, forever. It is not in
 * `@lattice/search`: that package deliberately takes no database driver, which is what lets the
 * same provider run in a browser.
 *
 * `NodeDoc` is imported from `@lattice/search` rather than restated. That import is a type and a
 * vocabulary, not a transport — `@lattice/search` is a pure library over `@lattice/schema` with
 * no driver, no socket, and no framework — so §13's boundary is untouched, and there is exactly
 * one definition of what an indexed node is.
 *
 * Two things in here are load-bearing and easy to get subtly wrong.
 *
 * **A corpus read's version and its contents must come from one database snapshot.** If the rows
 * are read and *then* `max(event.seq)` is taken, the result is labelled with a version newer
 * than its contents — and a client that believes it is current never asks for the delta that
 * would fix it. That is a silently stale index, the worst outcome available here. So the version
 * and the rows are read by a single statement: Postgres gives one statement one MVCC snapshot,
 * and the two values cannot disagree.
 *
 * **Archived nodes are included.** "Include archived" is a per-query toggle in the language
 * (`is:archived`, `has:archived`); filtering here would make it unanswerable.
 *
 * **Facets come from `node.facets_resolved`.** They used to be aggregated from `node_facet` by a
 * join right here, because the resolved column was `{}` on every row and projecting it shipped an
 * index in which `facet:discipline=art` — the design's own example query — matched nothing, on
 * the client and over MCP alike. Migration 0007 made the column real and trigger-maintained, so
 * the join is gone and this projection carries the *effective* set: inherited from ancestors,
 * plus the node's own, minus its own negations.
 *
 * That one-word change is what gives the browser's `LocalNodeProvider` inheritance for free. The
 * client index has always matched `facet:` against whatever this column contained; it now
 * contains the right answer, so a node matches a facet set on an ancestor without the client
 * learning anything about ancestry, and without a round trip.
 *
 * It also puts the two surfaces back in agreement: `packages/search/src/pg/sql.ts` pushes
 * `facet:` down to the same column. One filter, one meaning, whichever surface asked.
 */

/**
 * The projection, shared by every corpus read so they cannot drift.
 *
 * `updated_at` becomes epoch milliseconds in SQL rather than in JavaScript because the row
 * travels through `to_jsonb`, and a timestamp crossing that boundary as text would have to be
 * parsed back — the exact round trip that `listEvents` once got wrong.
 */
const NODE_DOC_SELECT = sql`
  SELECT n.id                                              AS id,
         n.path::text                                      AS path,
         n.title                                           AS title,
         n.kind                                            AS "nodeKind",
         n.state                                           AS state,
         n.state_category                                  AS "stateCategory",
         n.facets_resolved                                 AS facets,
         assignee.handle                                   AS assignee,
         pm.handle                                         AS pm,
         author.handle                                     AS author,
         n.objective                                       AS objective,
         (extract(epoch FROM n.updated_at) * 1000)::bigint AS "updatedAt",
         (n.archived_at IS NOT NULL)                       AS archived
    FROM node n
    LEFT JOIN principal assignee ON assignee.id = n.assignee_id
    LEFT JOIN principal pm       ON pm.id = n.pm_id
    LEFT JOIN principal author   ON author.id = n.created_by`;

/** The shape `to_jsonb` produces from the projection above. */
interface DocRow {
  id: string;
  path: string;
  title: string;
  nodeKind: string;
  state: string;
  stateCategory: NodeDoc['stateCategory'];
  facets: Record<string, string[]> | null;
  assignee: string | null;
  pm: string | null;
  author: string | null;
  objective: string | null;
  updatedAt: number;
  archived: boolean;
}

function toDoc(row: DocRow): NodeDoc {
  return {
    kind: 'node',
    id: row.id,
    path: row.path,
    title: row.title,
    nodeKind: row.nodeKind,
    state: row.state,
    stateCategory: row.stateCategory,
    facets: row.facets ?? {},
    assignee: row.assignee,
    pm: row.pm,
    author: row.author,
    objective: row.objective,
    updatedAt: Number(row.updatedAt),
    archived: row.archived,
  };
}

function uuidList(ids: readonly string[]): SQL {
  return sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
}

export interface NodeCorpus {
  /** Every node, archived included, bodies excluded. Ordered by path. */
  docs: NodeDoc[];
  /** The `event.seq` the corpus was read at. `0n` when the log is empty. */
  version: bigint;
}

/**
 * The whole node corpus plus the `event.seq` it was built at, in one statement.
 *
 * Authorised as an ordinary read, which is what makes an MCP `search` backed by this refuse a
 * disabled principal in the same breath as every other tool. A corpus that could be read without
 * `authorize()` would be the one hole in the tree.
 */
export async function readNodeCorpus(ctx: OperationContext): Promise<NodeCorpus> {
  authorize(ctx, 'read', null);
  return readNodeCorpusRows(ctx.exec);
}

/** The unauthorised read, for adapters that have already established the principal's reach. */
export async function readNodeCorpusRows(exec: Executor): Promise<NodeCorpus> {
  const result = await exec.execute<{ version: string | bigint | null; rows: DocRow[] }>(sql`
    SELECT (SELECT max(e.seq) FROM event e)                              AS version,
           coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.path), '[]'::jsonb) AS rows
      FROM (${NODE_DOC_SELECT}) s
  `);

  const row = result.rows[0];
  // An aggregate over a subquery with no GROUP BY always produces exactly one row, even when
  // the corpus is empty. Asserting keeps the failure legible if that ever stops being true.
  if (row === undefined) throw new Error('corpus query returned no row');

  return {
    docs: row.rows.map(toDoc),
    version: row.version === null || row.version === undefined ? 0n : BigInt(row.version),
  };
}

/** Documents for a specific set of node ids. The delta path; ids that no longer exist are absent. */
export async function readNodeDocs(
  exec: Executor,
  ids: readonly string[],
): Promise<Map<string, NodeDoc>> {
  const docs = new Map<string, NodeDoc>();
  if (ids.length === 0) return docs;

  const rows = await exec.execute<{ doc: DocRow }>(sql`
    SELECT to_jsonb(s) AS doc
      FROM (${NODE_DOC_SELECT}) s
     WHERE s.id IN (${uuidList(ids)})
  `);
  for (const row of rows.rows) {
    const doc = toDoc(row.doc);
    docs.set(doc.id, doc);
  }
  return docs;
}
