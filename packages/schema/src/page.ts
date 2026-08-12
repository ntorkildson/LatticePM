import { z } from 'zod';

/**
 * The cursor convention, defined once because M2 is the milestone that needs one.
 *
 * Every list endpoint M1 shipped is unpaginated. That was correct for what they return — the
 * roots of a studio's tree, its workflows, its facet vocabulary, the people in it — all of which
 * are bounded by how many things a human made on purpose. Messages are not: a channel grows for
 * as long as the work lasts, and so do the references into a node and the digest under a branch.
 *
 * Three decisions, and they apply to every paginated list added from here on:
 *
 *   P1  KEYSET, NOT OFFSET. A cursor names a position — a timestamp and a row id — and the next
 *       page is everything strictly past it. An offset would be wrong in the specific way chat is
 *       wrong: someone posts while you are scrolling, every row shifts by one, and page two
 *       repeats a message page one already showed. A keyset is stable under concurrent writes
 *       because it does not count rows, it compares them.
 *
 *   P2  THE TIEBREAK IS PART OF THE CURSOR. Two messages can share a `created_at` to the
 *       microsecond — a paste of three lines, an import, a system message written in the same
 *       transaction — and a cursor on the timestamp alone would either skip one or loop forever
 *       on it. So the position is `(at, id)` and the comparison is lexicographic on the pair.
 *
 *   P3  OPAQUE. The wire form is base64url and clients must treat it as a token they received
 *       and hand back, never as a value to parse, compare, or construct. That is what leaves the
 *       server free to page a future endpoint by something other than a timestamp without
 *       breaking a client that had learned to read the old shape.
 *
 * The envelope stays the house shape: an object with one named array, never a bare array (see
 * the note above the list envelopes in `wire.ts`). `cursorPageFields` is what makes it a page.
 */

/** What a paginated endpoint returns when the caller does not ask for a size. */
export const PAGE_LIMIT_DEFAULT = 50;

/**
 * The ceiling, matched to `searchQuerySchema`'s so a client does not have to remember two
 * numbers. A caller wanting more than this wants the event log or an export, not a page.
 */
export const PAGE_LIMIT_MAX = 200;

/**
 * An opaque page cursor. base64url, so it survives a query string untouched.
 *
 * The length cap is a denial-of-service bound, not a format claim: a cursor this package
 * produces is well under 64 characters, and anything longer did not come from here.
 */
export const pageCursorSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[A-Za-z0-9_-]+$/, 'a page cursor is an opaque base64url token');
export type PageCursor = z.infer<typeof pageCursorSchema>;

/**
 * Which way a page walks.
 *
 * `newest` returns newest-first and the cursor means "older than this" — what a chat pane wants
 * as it scrolls back. `oldest` returns oldest-first and the cursor means "newer than this" —
 * what a client filling a gap after a dropped socket wants, and what reads as a story.
 */
export const pageOrderSchema = z.enum(['newest', 'oldest']);
export type PageOrder = z.infer<typeof pageOrderSchema>;

/**
 * Spread into a query schema: `z.object({ ...pageQueryFields, order: ... })`.
 *
 * `z.coerce` because these arrive as query-string text. It is spread rather than composed with
 * `.merge()` so the generated OpenAPI parameter list stays flat, which is how
 * `queryParameters()` in `apps/server/src/http/openapi.ts` reads a query schema.
 */
export const pageQueryFields = {
  limit: z.coerce.number().int().min(1).max(PAGE_LIMIT_MAX).default(PAGE_LIMIT_DEFAULT),
  /** Omit for the first page. Otherwise the `nextCursor` of the page before it, verbatim. */
  cursor: pageCursorSchema.optional(),
} as const;

/**
 * Spread into a page response schema.
 *
 * `hasMore` is not `nextCursor !== null` restated. A page can end exactly on the last row, and
 * the honest answers to "is there more" and "where would I resume" differ there: the cursor is
 * still meaningful (a later write lands past it) while `hasMore` is false right now.
 */
export const cursorPageFields = {
  /** Feed back as `cursor`. Null when the endpoint cannot resume — an empty page, for instance. */
  nextCursor: pageCursorSchema.nullable(),
  hasMore: z.boolean(),
} as const;

/** The position a cursor encodes: a sort timestamp plus the row id that breaks its ties (P2). */
export interface PagePosition {
  at: Date;
  id: string;
}

const CURSOR_SEPARATOR = '|';

function toBase64Url(value: string): string {
  return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): string {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  return atob(padded.padEnd(padded.length + ((4 - (padded.length % 4)) % 4), '='));
}

/**
 * Encode a position as a cursor.
 *
 * Lives here rather than in the server so that the SDK, a test, and a future CLI can all produce
 * a cursor the server will accept — and, more importantly, so there is exactly one definition of
 * what a cursor contains. `@lattice/schema` is browser-safe, which is why this uses `btoa`
 * rather than `Buffer`; both halves of the payload are ASCII by construction.
 */
export function encodePageCursor(position: PagePosition): PageCursor {
  return toBase64Url(`${position.at.toISOString()}${CURSOR_SEPARATOR}${position.id}`);
}

/**
 * Decode a cursor, or throw.
 *
 * Throws rather than returning null because there is exactly one caller shape — a route handler
 * that has just accepted a cursor it did not mint — and "the cursor is unreadable" is a 400 in
 * every one of them. A malformed cursor is a client bug or a tampered URL; neither deserves a
 * silent fall back to page one, which would look like data loss to whoever hit it.
 */
export function decodePageCursor(cursor: string): PagePosition {
  let decoded: string;
  try {
    decoded = fromBase64Url(cursor);
  } catch {
    throw new Error('page cursor is not valid base64url');
  }

  const separator = decoded.indexOf(CURSOR_SEPARATOR);
  if (separator === -1) throw new Error('page cursor is missing its tiebreak');

  const at = new Date(decoded.slice(0, separator));
  const id = decoded.slice(separator + 1);
  if (Number.isNaN(at.getTime())) throw new Error('page cursor has an unreadable timestamp');
  if (id === '') throw new Error('page cursor has an empty tiebreak');
  // The tiebreak is a row id, and every caller interpolates it into SQL as `::uuid`. Without
  // this check a hand-edited cursor reaches Postgres as `'notauuid'::uuid`, which raises 22P02 —
  // a SQLSTATE nothing maps, so the client gets a 500 for what this function's own contract says
  // is a 400. Validating the shape here keeps that promise in the one place that defines it.
  if (!UUID_PATTERN.test(id)) throw new Error('page cursor tiebreak is not a row id');

  return { at, id };
}

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
