import { sql, type SQL } from 'drizzle-orm';
import type { Database } from '@lattice/db';
import { readNodeCorpusRows, readNodeDocs } from '@lattice/core';
import { docToRow, encodeSnapshot, type NodeDoc } from '@lattice/search';
import type { NodeDelta, NodeDeltaPage, NodeSnapshot, NodeSnapshotRow } from '@lattice/schema';

/**
 * The node corpus over HTTP (§6.3).
 *
 * The client's search index is a *synced snapshot*, not a cache: fetch the whole node corpus
 * once, then apply ordered deltas forever. That is only affordable because a node row is small
 * and bodies are excluded — messages, which grow without bound, stay on the server behind
 * `PgMessageProvider`.
 *
 * The projection itself is no longer here. `readNodeCorpusRows` and `readNodeDocs` in
 * `packages/core/src/corpus.ts` own the one definition of what a node looks like to a search
 * index, because `apps/mcp` indexes the same documents and a second SELECT would be a second
 * answer. What remains is the part that is genuinely about *serving a synced client*: chaining
 * deltas, and deciding which nodes an event touched.
 *
 * **`prevSeq` chains across deltas, not across events.** `event.seq` is monotonic but not
 * gapless — a rolled-back transaction burns a value — and not every event touches the node
 * corpus. So a client cannot detect a lost delta arithmetically. Each delta instead names the
 * version it applies *after*: the first in a page names the cursor the caller asked from, and
 * every later one names its predecessor's `seq`. `SnapshotSync` relies on exactly this and on
 * nothing else.
 */

/**
 * The whole node corpus plus the `event.seq` it was built at.
 *
 * The version and the rows come from one statement, and therefore from one MVCC snapshot: a
 * snapshot labelled newer than its contents is an index that never asks for the delta that would
 * fix it. See `packages/core/src/corpus.ts`.
 */
export async function buildNodeSnapshot(db: Database): Promise<NodeSnapshot> {
  const { docs, version } = await readNodeCorpusRows(db);
  return encodeSnapshot(docs, version);
}

/**
 * Event kinds whose effect reaches past the node the event names.
 *
 * A move rewrites every descendant's path; an archive with `includeDescendants` sets every
 * descendant's `archived_at`. Both write one event, naming only the node the caller acted on. A
 * client fed just that event keeps a subtree of stale paths — and stale paths are exactly what
 * `in:` and `path:` filters would then quietly answer from.
 *
 * `facet.set` and `facet.removed` joined the list in M4, and for exactly the same reason. Since
 * migration 0007 the corpus projects `node.facets_resolved`, so tagging an area with
 * `discipline:art` changes the document of every node beneath it while still writing one event
 * against the area. Left off this list, a synced client would show the ancestor gaining the facet
 * and every descendant silently not — an index that disagrees with the server about the query the
 * milestone exists to make work.
 *
 * The fan-out is deliberately unconditional rather than conditioned on `facet_key.inheritable` or
 * on the value having actually changed. Both conditions are knowable, and neither is worth
 * knowing: a non-inheritable key re-emits its subtree's documents unchanged, which costs one
 * projection and leaves every client's index bit-identical. Being over-broad here is free;
 * being under-broad is a stale index.
 */
const SUBTREE_KINDS: ReadonlySet<string> = new Set([
  'node.moved',
  'node.archived',
  'facet.set',
  'facet.removed',
]);

function uuidList(ids: readonly string[]): SQL {
  return sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
}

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

  const docs = await readNodeDocs(db, [...wanted]);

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
