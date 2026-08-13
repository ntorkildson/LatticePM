import { z } from 'zod';
import { pathSchema, stateCategorySchema, uuidSchema } from './primitives.js';
import { stateKeySchema } from './workflow.js';

/**
 * The wire contract between the server and the client-side node index (§6.3).
 *
 * This lives in `@lattice/schema` rather than in `@lattice/search` because two independent
 * pieces of code have to agree on it: the HTTP/WebSocket adapter that produces snapshots and
 * deltas, and the browser-side provider that consumes them. Neither should import the other.
 *
 * Nothing here describes *search*. The query language, the AST, the providers, and the ranking
 * model all live in `@lattice/search`; this file is only the shape of the synced corpus.
 */

/**
 * A cursor into the event log, as a decimal string.
 *
 * `event.seq` is a Postgres `bigint`. JSON has no bigint, and `Number` silently loses precision
 * past 2^53, so the wire form is a string and both ends convert with `BigInt()`. The schema
 * package deliberately does not use `z.bigint()` here — that would make the payload
 * un-JSON-serialisable, which is the opposite of what a wire schema is for.
 */
export const seqCursorSchema = z.string().regex(/^\d+$/, 'a sequence cursor is a decimal integer');
export type SeqCursor = z.infer<typeof seqCursorSchema>;

/**
 * One node as the client index holds it.
 *
 * These are exactly the columns the handover named — `path`, `title`, `state`, `state_category`,
 * `facets_resolved` — plus the identity and the few fields the ranking model and the field
 * filters need: `kind` for `kind:`, `assignee`/`pm`/`author` for `has:assignee`, `has:pm` and `from:`,
 * `updatedAt` for the recency boost and for `before:`/`after:`, `archived` so archived work can
 * be excluded without a second request.
 *
 * `objective` is optional and `body` is deliberately absent: node bodies are unbounded and the
 * point of shipping the corpus to the client is that it stays small (§6.2). A provider may be
 * given bodies if a caller has them, but the sync path never sends them.
 */
export const nodeSnapshotRowSchema = z.object({
  id: uuidSchema,
  path: pathSchema,
  title: z.string(),
  kind: z.string().min(1),
  /** The literal, user-defined workflow state. Never compared against a hard-coded list. */
  state: stateKeySchema,
  /** The fixed category the literal state rolls up to. This is what `is:` filters against. */
  stateCategory: stateCategorySchema,
  /**
   * `node.facets_resolved`: the effective set, inherited values included, since migration 0007.
   *
   * This is what gives the in-browser index inheritance without teaching it anything about
   * ancestry. The client has always matched `facet:` against this map; the map now holds the
   * resolved answer, so a node matches a facet set on an ancestor with no round trip.
   */
  facets: z.record(z.array(z.string())),
  /** Assignee (owner) handle, not id — the client index resolves `has:assignee` without a join. */
  assignee: z.string().nullable(),
  /**
   * PM handle, not id. The twin of `assignee`, and a handle for the same reason: `pm:dana` and
   * `has:pm` have to be answerable in the browser without a principal lookup.
   */
  pm: z.string().nullable(),
  /** Creating principal's handle. `from:` matches this for nodes. */
  author: z.string().nullable(),
  objective: z.string().nullable(),
  /** Epoch milliseconds. Feeds the recency boost and the `before:`/`after:` filters. */
  updatedAt: z.number().int(),
  archived: z.boolean(),
});
export type NodeSnapshotRow = z.infer<typeof nodeSnapshotRowSchema>;

const columnArrays = {
  id: z.array(uuidSchema),
  path: z.array(pathSchema),
  title: z.array(z.string()),
  kind: z.array(z.string()),
  state: z.array(stateKeySchema),
  stateCategory: z.array(stateCategorySchema),
  facets: z.array(z.record(z.array(z.string()))),
  assignee: z.array(z.string().nullable()),
  pm: z.array(z.string().nullable()),
  author: z.array(z.string().nullable()),
  objective: z.array(z.string().nullable()),
  updatedAt: z.array(z.number().int()),
  archived: z.array(z.boolean()),
};

export const NODE_SNAPSHOT_COLUMNS = Object.keys(columnArrays) as ReadonlyArray<
  keyof typeof columnArrays
>;

/**
 * The snapshot payload: a compact columnar body plus the `event.seq` it was built at (§6.3).
 *
 * Columnar rather than row-of-objects because the repeated key names dominate a row encoding at
 * this shape — twelve short keys per node, thousands of nodes — and because the client wants
 * parallel arrays anyway.
 */
export const nodeSnapshotSchema = z
  .object({
    /** The `event.seq` the snapshot was built at. Deltas resume from here. */
    version: seqCursorSchema,
    count: z.number().int().min(0),
    columns: z.object(columnArrays),
  })
  .superRefine((snapshot, ctx) => {
    for (const name of NODE_SNAPSHOT_COLUMNS) {
      const column = snapshot.columns[name];
      if (column.length !== snapshot.count) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['columns', name],
          message: `column '${name}' has ${column.length} entries but count is ${snapshot.count}`,
        });
      }
    }
  });
export type NodeSnapshot = z.infer<typeof nodeSnapshotSchema>;

/**
 * One ordered change to the node corpus.
 *
 * `prevSeq` is load-bearing and is not decoration. `event.seq` is `GENERATED ALWAYS AS IDENTITY`,
 * which is monotonic but *not gapless* — a rolled-back transaction burns a value (see
 * `docs/decisions.md`). So a client cannot detect a lost delta by checking `seq === version + 1`;
 * it would resync constantly. Each delta therefore states the version it applies *after*, and
 * the client's rule is exact: apply when `prevSeq === version`, ignore when `prevSeq < version`,
 * and treat `prevSeq > version` as a gap.
 */
export const nodeDeltaSchema = z.object({
  seq: seqCursorSchema,
  prevSeq: seqCursorSchema,
  upserts: z.array(nodeSnapshotRowSchema),
  deletes: z.array(uuidSchema),
});
export type NodeDelta = z.infer<typeof nodeDeltaSchema>;

/**
 * A replayed run of deltas, for a client catching up over HTTP after a socket drop.
 *
 * `resyncRequired` is how the server says "your cursor is below my retention floor"; the client's
 * only correct response is to re-fetch the whole snapshot. Everything else about reconciliation
 * is the two rules on `nodeDeltaSchema`.
 */
export const nodeDeltaPageSchema = z.object({
  fromSeq: seqCursorSchema,
  toSeq: seqCursorSchema,
  deltas: z.array(nodeDeltaSchema),
  /** True when `fromSeq` predates what the server can replay. The client must re-snapshot. */
  resyncRequired: z.boolean(),
  /** The oldest `seq` the server can still replay from, when it knows it. */
  retentionFloor: seqCursorSchema.nullable(),
});
export type NodeDeltaPage = z.infer<typeof nodeDeltaPageSchema>;
