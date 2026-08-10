import { sql } from 'drizzle-orm';
import { type Executor, event } from '@lattice/db';
import type { Event, EventKind, ListEventsOptions } from '@lattice/schema';

/**
 * The append-only event log.
 *
 * Every mutation in this package writes exactly one event, in the same transaction as the write
 * it describes. That is the whole contract, and it is what makes the log usable as a delivery
 * mechanism: a consumer that has seen `seq = N` has seen every committed change up to N, with no
 * possibility of a write that produced no event or an event whose write rolled back.
 *
 * Nothing deletes from this table.
 */

/**
 * Coerce a driver timestamp to a `Date`.
 *
 * Drizzle installs its own type parsers on the node-postgres connection so that its column
 * mappers own the conversion. A consequence nobody wants: raw `execute` queries hand back
 * timestamps as strings like `2026-08-10 19:13:53.111697+00`, so a function that reads `at` from
 * a raw query and declares it a `Date` is lying — and the lie only surfaces at the first caller
 * who calls a `Date` method on it, which was `toISOString` in the HTTP encoder.
 */
function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export interface AppendEventInput {
  actorId: string | null;
  nodeId: string | null;
  kind: EventKind | (string & {});
  payload?: Record<string, unknown>;
}

export async function appendEvent(exec: Executor, input: AppendEventInput): Promise<bigint> {
  const [row] = await exec
    .insert(event)
    .values({
      actorId: input.actorId,
      nodeId: input.nodeId,
      kind: input.kind,
      payload: input.payload ?? {},
    })
    .returning({ seq: event.seq });

  // The insert has a RETURNING clause and no ON CONFLICT, so this is unreachable; asserting
  // rather than non-null-asserting keeps the failure legible if that ever stops being true.
  if (!row) throw new Error('event insert returned no row');
  return row.seq;
}

/**
 * The highest sequence number the log has issued, or null on an empty log.
 *
 * The value a client anchors on before it subscribes: everything at or below it is history it
 * can fetch, everything above it will arrive on the socket.
 */
export async function maxEventSeq(exec: Executor): Promise<bigint | null> {
  const result = await exec.execute<{ seq: string | bigint | null }>(
    sql`SELECT max(e.seq) AS seq FROM event e`,
  );
  const value = result.rows[0]?.seq;
  if (value === null || value === undefined) return null;
  return typeof value === 'bigint' ? value : BigInt(value);
}

/**
 * Fetch specific events by sequence number.
 *
 * The realtime adapter's hydration path: `LISTEN/NOTIFY` carries an envelope only, because the
 * payload limit is 8000 bytes and an event body is unbounded. The adapter reads the envelope,
 * calls this, and pushes the same object `GET /events` returns — so a client has one event shape
 * and one cursor no matter which transport delivered it.
 */
export async function getEventsBySeq(exec: Executor, seqs: readonly bigint[]): Promise<Event[]> {
  if (seqs.length === 0) return [];
  const list = sql.join(
    seqs.map((seq) => sql`${seq.toString()}::bigint`),
    sql`, `,
  );
  const result = await exec.execute<{
    seq: string | bigint;
    at: Date | string;
    actor_id: string | null;
    node_id: string | null;
    kind: string;
    payload: Record<string, unknown>;
  }>(sql`
    SELECT e.seq, e.at, e.actor_id, e.node_id, e.kind, e.payload
      FROM event e
     WHERE e.seq IN (${list})
     ORDER BY e.seq ASC
  `);

  return result.rows.map((row) => ({
    seq: typeof row.seq === 'bigint' ? row.seq : BigInt(row.seq),
    at: toDate(row.at),
    actorId: row.actor_id,
    nodeId: row.node_id,
    kind: row.kind,
    payload: row.payload ?? {},
  }));
}

export interface ListEventsFilter extends Omit<ListEventsOptions, 'limit'> {
  limit?: number;
  /** Include events for every node beneath `nodeId` as well as the node itself. */
  includeSubtree?: boolean;
}

/**
 * Read the log forward from a cursor.
 *
 * Ascending by `seq` because every consumer of this is replaying, not browsing: the WebSocket
 * client catching up after a dropped connection, an agent polling `changelog`, an integration
 * resuming from its high-water mark.
 */
export async function listEvents(exec: Executor, options: ListEventsFilter = {}): Promise<Event[]> {
  const limit = Math.min(options.limit ?? 100, 1000);
  const conditions = [sql`true`];

  if (options.afterSeq !== undefined) {
    conditions.push(sql`e.seq > ${options.afterSeq.toString()}::bigint`);
  }
  if (options.nodeId !== undefined) {
    conditions.push(
      options.includeSubtree === true
        ? sql`(e.node_id = ${options.nodeId}::uuid OR e.node_id IN (
             SELECT d.id FROM node d, node r WHERE r.id = ${options.nodeId}::uuid AND d.path <@ r.path))`
        : sql`e.node_id = ${options.nodeId}::uuid`,
    );
  }

  const where = sql.join(conditions, sql` AND `);
  const result = await exec.execute<{
    seq: string | bigint;
    at: Date | string;
    actor_id: string | null;
    node_id: string | null;
    kind: string;
    payload: Record<string, unknown>;
  }>(sql`
    SELECT e.seq, e.at, e.actor_id, e.node_id, e.kind, e.payload
      FROM event e
     WHERE ${where}
     ORDER BY e.seq ASC
     LIMIT ${limit}
  `);

  return result.rows.map((row) => ({
    seq: typeof row.seq === 'bigint' ? row.seq : BigInt(row.seq),
    at: toDate(row.at),
    actorId: row.actor_id,
    nodeId: row.node_id,
    kind: row.kind,
    payload: row.payload ?? {},
  }));
}
