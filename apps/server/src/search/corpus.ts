import { sql, type SQL } from 'drizzle-orm';
import type { Database } from '@lattice/db';
import { docToRow, encodeSnapshot, type NodeDoc } from '@lattice/search';
import type { NodeDelta, NodeDeltaPage, NodeSnapshot, NodeSnapshotRow } from '@lattice/schema';

/**
 * The node corpus, as the client index wants it (§6.3).
 *
 * The client's search index is a *synced snapshot*, not a cache: fetch the whole node corpus
 * once, then apply ordered deltas forever. That is only affordable because a node row is small
 * and bodies are excluded — messages, which grow without bound, stay on the server behind
 * `PgMessageProvider`.
 *
 * Two things in here are load-bearing and easy to get subtly wrong.
 *
 * **A snapshot's version and its contents must come from one database snapshot.** If the rows
 * are read and *then* `max(event.seq)` is taken, a write landing in between produces a snapshot
 * labelled with a version newer than its contents — and the client, believing it is current,
 * never asks for the delta that would fix it. That is a silently stale index, the worst outcome
 * available here. So the version and the rows are read by a single statement: Postgres gives one
 * statement one MVCC snapshot, and the two values cannot disagree.
 *
 * **`prevSeq` chains across deltas, not across events.** `event.seq` is monotonic but not
 * gapless — a rolled-back transaction burns a value — and not every event touches the node
 * corpus. So a client cannot detect a lost delta arithmetically. Each delta instead names the
 * version it applies *after*: the first in a page names the cursor the caller asked from, and
 * every later one names its predecessor's `seq`. `SnapshotSync` relies on exactly this and on
 * nothing else.
 */

/**
 * The projection, shared by the snapshot and the delta reads so the two cannot drift.
 *
 * `updated_at` becomes epoch milliseconds in SQL rather than in JavaScript because the row
 * travels through `to_jsonb`, and a timestamp crossing that boundary as text would have to be
 * parsed back — the exact round trip that `listEvents` in `packages/core` once got wrong.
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
         author.handle                                     AS author,
         n.objective                                       AS objective,
         (extract(epoch FROM n.updated_at) * 1000)::bigint AS "updatedAt",
         (n.archived_at IS NOT NULL)                       AS archived
    FROM node n
    LEFT JOIN principal assignee ON assignee.id = n.assignee_id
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

/**
 * The whole node corpus plus the `event.seq` it was built at.
 *
 * Archived nodes are included. "Include archived" is a per-query toggle in the language
 * (`is:archived`, `has:archived`), and a round trip to the server to answer it would defeat the
 * point of holding the corpus locally at all.
 */
export async function buildNodeSnapshot(db: Database): Promise<NodeSnapshot> {
  const result = await db.execute<{ version: string | bigint | null; rows: DocRow[] }>(sql`
    SELECT (SELECT max(e.seq) FROM event e)                              AS version,
           coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.path), '[]'::jsonb) AS rows
      FROM (${NODE_DOC_SELECT}) s
  `);

  const row = result.rows[0];
  // An aggregate over a subquery with no GROUP BY always produces exactly one row, even when
  // the corpus is empty. Asserting keeps the failure legible if that ever stops being true.
  if (row === undefined) throw new Error('snapshot query returned no row');

  const version = row.version === null || row.version === undefined ? 0n : BigInt(row.version);
  return encodeSnapshot(row.rows.map(toDoc), version);
}

/**
 * Event kinds whose effect reaches past the node the event names.
 *
 * A move rewrites every descendant's path; an archive with `includeDescendants` sets every
 * descendant's `archived_at`. Both write one event, naming only the node the caller acted on. A
 * client fed just that event keeps a subtree of stale paths — and stale paths are exactly what
 * `in:` and `path:` filters would then quietly answer from.
 */
const SUBTREE_KINDS: ReadonlySet<string> = new Set(['node.moved', 'node.archived']);

export const DEFAULT_DELTA_LIMIT = 500;
export const MAX_DELTA_LIMIT = 1000;

/** One event's effect on the corpus, before it is given a place in a chain. */
export interface DeltaEntry {
  seq: bigint;
  upserts: NodeSnapshotRow[];
  deletes: string[];
}

interface CorpusEvent {
  seq: bigint;
  nodeId: string;
  kind: string;
}

/**
 * Turn events into unchained corpus changes.
 *
 * Each entry carries the affected rows *as they are now*. Carrying current rows rather than
 * historical ones is a deliberate simplification with a bounded consequence: applying a whole
 * page leaves the client exactly correct, while an intermediate entry may describe a row's final
 * state rather than its state at that `seq`. Deltas are applied in order and never rendered
 * individually, so nothing observes the difference — and the alternative is a temporal table
 * nobody asked for.
 */
async function buildEntries(db: Database, events: readonly CorpusEvent[]): Promise<DeltaEntry[]> {
  if (events.length === 0) return [];

  const subtreeRoots = [
    ...new Set(events.filter((e) => SUBTREE_KINDS.has(e.kind)).map((e) => e.nodeId)),
  ];

  // Which nodes each subtree-scoped event covers, by id only. Resolving ids first and fetching
  // documents once afterwards keeps the wide projection off the join.
  const members = new Map<string, string[]>();
  if (subtreeRoots.length > 0) {
    const rows = await db.execute<{ root_id: string; member_id: string }>(sql`
      SELECT root.id AS root_id, d.id AS member_id
        FROM node root
        JOIN node d ON d.path <@ root.path
       WHERE root.id IN (${uuidList(subtreeRoots)})
       ORDER BY root.id, d.path
    `);
    for (const row of rows.rows) {
      const list = members.get(row.root_id);
      if (list === undefined) members.set(row.root_id, [row.member_id]);
      else list.push(row.member_id);
    }
  }

  const wanted = new Set<string>();
  for (const event of events) {
    if (SUBTREE_KINDS.has(event.kind)) {
      for (const id of members.get(event.nodeId) ?? []) wanted.add(id);
      // The root itself, so a move of a node that has since been deleted still produces a delete.
      wanted.add(event.nodeId);
    } else {
      wanted.add(event.nodeId);
    }
  }

  const docs = new Map<string, NodeDoc>();
  if (wanted.size > 0) {
    const rows = await db.execute<{ doc: DocRow }>(sql`
      SELECT to_jsonb(s) AS doc
        FROM (${NODE_DOC_SELECT}) s
       WHERE s.id IN (${uuidList([...wanted])})
    `);
    for (const row of rows.rows) {
      const doc = toDoc(row.doc);
      docs.set(doc.id, doc);
    }
  }

  return events.map((event) => {
    const ids = SUBTREE_KINDS.has(event.kind)
      ? (members.get(event.nodeId) ?? [event.nodeId])
      : [event.nodeId];
    const upserts = ids
      .map((id) => docs.get(id))
      .filter((doc): doc is NodeDoc => doc !== undefined)
      .map(docToRow);
    // A node that no longer exists is a delete. In M1 nothing hard-deletes a node — `archiveNode`
    // sets a flag — so this is the path a future delete already has rather than one it has to
    // invent.
    const deletes = upserts.length === 0 ? [event.nodeId] : [];
    return { seq: event.seq, upserts, deletes };
  });
}

/** Give a run of entries their `prevSeq` chain, starting from the caller's cursor. */
export function chainDeltas(entries: readonly DeltaEntry[], afterSeq: bigint): NodeDelta[] {
  const deltas: NodeDelta[] = [];
  let prevSeq = afterSeq;
  for (const entry of entries) {
    deltas.push({
      seq: entry.seq.toString(),
      prevSeq: prevSeq.toString(),
      upserts: entry.upserts,
      deletes: entry.deletes,
    });
    prevSeq = entry.seq;
  }
  return deltas;
}

/** Replay the corpus forward from a cursor. The `GET /search/deltas` handler is one call. */
export async function buildNodeDeltaPage(
  db: Database,
  afterSeq: bigint,
  limit: number = DEFAULT_DELTA_LIMIT,
): Promise<NodeDeltaPage> {
  const capped = Math.min(Math.max(Math.trunc(limit), 1), MAX_DELTA_LIMIT);

  const eventRows = await db.execute<{
    seq: string | bigint;
    node_id: string | null;
    kind: string;
  }>(
    sql`
      SELECT e.seq, e.node_id, e.kind
        FROM event e
       WHERE e.seq > ${afterSeq.toString()}::bigint
       ORDER BY e.seq ASC
       LIMIT ${capped}
    `,
  );

  const page: NodeDeltaPage = {
    fromSeq: afterSeq.toString(),
    toSeq: afterSeq.toString(),
    deltas: [],
    // M1 has no retention floor: `event` is append-only and nothing deletes from it, so every
    // cursor is replayable and a client never has to re-snapshot for this reason.
    resyncRequired: false,
    retentionFloor: null,
  };
  if (eventRows.rows.length === 0) return page;

  const scanned = eventRows.rows.map((row) => ({
    seq: typeof row.seq === 'bigint' ? row.seq : BigInt(row.seq),
    nodeId: row.node_id,
    kind: row.kind,
  }));

  // Events that name no node — the log keeps rows for deleted nodes with `node_id` nulled —
  // produce no delta but still advance `toSeq`. Reporting the scanned range rather than the
  // delta range is what stops a client re-reading the same window forever.
  const touched = scanned.filter(
    (event): event is CorpusEvent => event.nodeId !== null,
  ) as CorpusEvent[];

  const entries = await buildEntries(db, touched);
  return {
    ...page,
    toSeq: scanned[scanned.length - 1]!.seq.toString(),
    deltas: chainDeltas(entries, afterSeq),
  };
}

/**
 * Corpus changes for a specific set of `seq` values, unchained.
 *
 * The live WebSocket path. The hub already knows which events it is fanning out, and it must
 * chain `prevSeq` per subscription rather than globally — two subscribers at different cursors
 * need different chains through the same stream — so this returns entries and lets it.
 */
export async function buildDeltaEntriesForSeqs(
  db: Database,
  seqs: readonly bigint[],
): Promise<DeltaEntry[]> {
  if (seqs.length === 0) return [];
  const rows = await db.execute<{ seq: string | bigint; node_id: string | null; kind: string }>(sql`
    SELECT e.seq, e.node_id, e.kind
      FROM event e
     WHERE e.seq IN (${sql.join(
       seqs.map((seq) => sql`${seq.toString()}::bigint`),
       sql`, `,
     )})
       AND e.node_id IS NOT NULL
     ORDER BY e.seq ASC
  `);

  return buildEntries(
    db,
    rows.rows.map((row) => ({
      seq: typeof row.seq === 'bigint' ? row.seq : BigInt(row.seq),
      nodeId: row.node_id!,
      kind: row.kind,
    })),
  );
}
