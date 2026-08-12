import { sql, type SQL } from 'drizzle-orm';
import { decodePageCursor, encodePageCursor, type PagePosition } from '@lattice/schema';
import { ValidationError } from './errors.js';

/**
 * Keyset paging, applied.
 *
 * `@lattice/schema`'s `page.ts` defines what a cursor *is* — an opaque base64url token carrying
 * `(at, id)`, compared as a pair — and says why chat cannot be paged by offset. This module is
 * the half that runs inside a query: turning a caller's cursor into a bound, asking for one row
 * more than was requested, and turning the surplus into `hasMore` and a `nextCursor`.
 *
 * Two things are deliberate and easy to get wrong:
 *
 *   1. **Fetch limit + 1, never `count(*)`.** A count is a second scan of the same rows for a
 *      boolean, and on a channel that grows without bound it is the expensive half of the query.
 *      One extra row answers "is there more" exactly, at the cost of one row.
 *
 *   2. **The cursor is minted from the last row RETURNED, not from the surplus row.** Off by one
 *      here means a message is silently skipped between pages, which is the failure mode nobody
 *      reports because it looks like nothing happened.
 *
 *   3. **The ROW ID is the anchor; the timestamp is a fallback.** This one cost an afternoon.
 *      A `PagePosition` carries a JavaScript `Date`, and a `Date` has millisecond resolution while
 *      a Postgres `timestamptz` has microsecond resolution — so `encodePageCursor` writes a
 *      timestamp that is the FLOOR of the row's real one, and `created_at > cursor` then matches
 *      the very row the cursor came from. Pages overlapped by one message, reproducibly, and only
 *      when the microseconds happened to be non-zero, which is almost always. Truncating the
 *      comparison to milliseconds would fix it and would also throw away the index, because
 *      `ORDER BY date_trunc(...)` cannot read `(channel_id, created_at DESC)`. So `keysetAnchor`
 *      looks the anchor row's exact timestamp up by its id — one scalar subquery, evaluated once,
 *      leaving the outer comparison a plain row constructor the planner can still drive an index
 *      with. The cursor's timestamp survives as the fallback for a row that has gone.
 *
 * A malformed cursor is a `ValidationError` — a 400 — rather than a silent fall back to page one.
 * `decodePageCursor` throws for the reason its own comment gives: a client that receives page one
 * when it asked to resume has been shown data loss.
 */

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** Decode a caller's cursor, or null when they are asking for the first page. */
export function pagePosition(cursor: string | undefined): PagePosition | null {
  if (cursor === undefined) return null;
  try {
    return decodePageCursor(cursor);
  } catch (error) {
    throw new ValidationError(
      `cursor is not a page cursor this API issued: ${error instanceof Error ? error.message : 'unreadable'}`,
      { cursor },
    );
  }
}

/**
 * The `(timestamp, id)` pair a keyset comparison is made against.
 *
 * Compare a row against it with a row constructor, in the direction the query is walking:
 *
 * ```ts
 * sql`(${message.createdAt}, ${message.id}) < ${keysetAnchor('message', 'created_at', position)}`
 * ```
 *
 * `relation` and `column` are interpolated as identifiers and must therefore be literals in the
 * calling code — never a value that reached the process from outside it. Every caller in this
 * package passes a constant; keep it that way.
 */
export function keysetAnchor(relation: string, column: string, position: PagePosition): SQL {
  return sql`(
    COALESCE(
      (SELECT anchor.${sql.raw(column)} FROM ${sql.raw(relation)} anchor
        WHERE anchor.id = ${position.id}::uuid),
      ${position.at.toISOString()}::timestamptz
    ),
    ${position.id}::uuid
  )`;
}

/**
 * How many rows to ask the database for, given how many the caller wants.
 *
 * Always one more. Pair with `toPage`, which drops it again.
 */
export function pageFetchLimit(limit: number): number {
  return limit + 1;
}

/**
 * Trim an over-fetched row set into a page.
 *
 * `position` names the sort key of a row so the cursor can be minted from the last one kept.
 * It is the caller's job because only the caller knows which column the query ordered by.
 */
export function toPage<T>(
  rows: readonly T[],
  limit: number,
  position: (row: T) => PagePosition,
): Page<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : [...rows];
  const last = items.at(-1);
  return {
    items,
    // NON-NULL EVEN WHEN `hasMore` IS FALSE, and that is the contract rather than an oversight:
    // `cursorPageFields` in `@lattice/schema` says the two answer different questions. "Is there
    // more right now" is `hasMore`; "where would I resume" is still meaningful on the last page,
    // because a later write lands past this position and a client polling a live channel wants
    // exactly that token. Null only when there is no row to mint one from.
    //
    // THE COROLLARY, because it has already caught one client: paging on `nextCursor !== null`
    // never terminates cleanly. Ask `hasMore`.
    nextCursor: last === undefined ? null : encodePageCursor(position(last)),
    hasMore,
  };
}
