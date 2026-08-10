import { z } from 'zod';
import { nodeRefSchema, pathSchema, slugSchema, uuidSchema } from './primitives.js';
import { edgeKindSchema } from './edge.js';
import { stateKeySchema } from './workflow.js';

/**
 * Request and response vocabulary shared by the HTTP server and the SDK.
 *
 * Nothing here redefines a node, a state, an event, or a workflow — those live in their own
 * files and this module composes them. What it adds is the shapes that only exist because there
 * is an API: a patch document, an error envelope, a cursor page, the search contract, and the
 * WebSocket frame vocabulary.
 */

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * The error envelope every non-2xx response carries.
 *
 * `code` is the domain error code from `packages/core` verbatim, never an HTTP-specific string.
 * A client switches on `code`; the status is for the parts of the stack that only speak HTTP.
 */
export const apiErrorCodeSchema = z.enum([
  'not_found',
  'conflict',
  'validation',
  'forbidden',
  'cycle',
  'invalid_state',
  'invalid_transition',
  'unauthenticated',
  'rate_limited',
  'internal',
]);
export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;

export const apiErrorSchema = z.object({
  error: z.object({
    code: apiErrorCodeSchema,
    message: z.string(),
    /** Structured context. `validStates`, `cycle`, the conflicting path, and so on. */
    details: z.record(z.unknown()),
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

/**
 * A node patch.
 *
 * Explicit `null` clears a nullable field; an absent key leaves it alone. That distinction is
 * why this is not `Partial<Node>` — `{ objective: null }` and `{}` have to mean different things
 * or there is no way to unset an objective.
 *
 * `state` and `slug` are accepted here even though they have dedicated operations, because a
 * client editing a node form should not have to fan a single save out into three calls. The
 * service applies them in one transaction and emits the same events the dedicated calls do.
 */
export const patchNodeInputSchema = z
  .object({
    title: z.string().min(1).max(500).optional(),
    slug: slugSchema.optional(),
    objective: z.string().max(2000).nullable().optional(),
    body: z.string().nullable().optional(),
    state: stateKeySchema.optional(),
    assigneeId: uuidSchema.nullable().optional(),
    progress: z.number().int().min(0).max(100).nullable().optional(),
    ext: z.record(z.unknown()).optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, 'a patch must change at least one field');
export type PatchNodeInput = z.infer<typeof patchNodeInputSchema>;

/** `PATCH /nodes/:ref` — the ref comes from the URL, the rest from the body. */
export const patchNodeRequestSchema = z.object({
  node: nodeRefSchema,
  patch: patchNodeInputSchema,
});
export type PatchNodeRequest = z.infer<typeof patchNodeRequestSchema>;

export const deleteEdgeInputSchema = z.object({ id: uuidSchema });
export type DeleteEdgeInput = z.infer<typeof deleteEdgeInputSchema>;

export const listEdgesQuerySchema = z.object({
  kind: edgeKindSchema.optional(),
  direction: z.enum(['in', 'out', 'both']).default('both'),
});
export type ListEdgesQuery = z.infer<typeof listEdgesQuerySchema>;

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export const healthSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  version: z.string(),
  /** Present on `/ready`; absent on the liveness probe, which does not touch Postgres. */
  database: z.enum(['up', 'down']).optional(),
  /** Highest `event.seq` the database has issued, when known. Cheap smoke test for a client. */
  eventSeq: z.string().nullable().optional(),
});
export type Health = z.infer<typeof healthSchema>;

// ---------------------------------------------------------------------------
// Search — the seam, not an implementation
// ---------------------------------------------------------------------------

/**
 * The query AST of §6.1. It lives in `@lattice/schema` rather than in `@lattice/search` so that
 * the HTTP layer can describe `/search` in OpenAPI without depending on a package it must not
 * reach into, and so a second provider cannot quietly grow a second AST.
 */
export type Query =
  | { op: 'and'; terms: Query[] }
  | { op: 'or'; terms: Query[] }
  | { op: 'not'; term: Query }
  | { op: 'substr'; value: string; ci: boolean }
  | { op: 'phrase'; value: string }
  | { op: 'regex'; source: string; flags: string }
  | { op: 'glob'; field: 'path'; pattern: string }
  | { op: 'field'; field: string; cmp: string; value: string };

export const querySchema: z.ZodType<Query> = z.lazy(() =>
  z.union([
    z.object({ op: z.literal('and'), terms: z.array(querySchema) }),
    z.object({ op: z.literal('or'), terms: z.array(querySchema) }),
    z.object({ op: z.literal('not'), term: querySchema }),
    z.object({ op: z.literal('substr'), value: z.string(), ci: z.boolean() }),
    z.object({ op: z.literal('phrase'), value: z.string() }),
    z.object({ op: z.literal('regex'), source: z.string(), flags: z.string() }),
    z.object({ op: z.literal('glob'), field: z.literal('path'), pattern: z.string() }),
    z.object({ op: z.literal('field'), field: z.string(), cmp: z.string(), value: z.string() }),
  ]),
);

export const searchResultKindSchema = z.enum(['node', 'message']);
export type SearchResultKind = z.infer<typeof searchResultKindSchema>;

export const searchResultSchema = z.object({
  kind: searchResultKindSchema,
  id: uuidSchema,
  path: pathSchema.nullable(),
  title: z.string(),
  score: z.number(),
  highlights: z.array(z.string()),
});
export type SearchResult = z.infer<typeof searchResultSchema>;

export const searchQuerySchema = z.object({
  q: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
  kind: searchResultKindSchema.optional(),
});
export type SearchQuery = z.infer<typeof searchQuerySchema>;

export const searchResponseSchema = z.object({
  results: z.array(searchResultSchema),
  /** Opaque. Absent when the result set is exhausted. */
  cursor: z.string().nullable(),
  /** Provider ids that contributed. Empty while `@lattice/search` is not mounted. */
  providers: z.array(z.string()),
  /**
   * True when no provider is mounted, so a client can tell "nothing matched" from "search is
   * not wired up yet" without guessing from an empty array.
   */
  unavailable: z.boolean(),
});
export type SearchResponse = z.infer<typeof searchResponseSchema>;

// ---------------------------------------------------------------------------
// Realtime frames
// ---------------------------------------------------------------------------

/**
 * What a client may send over `/ws`.
 *
 * A subscription is one of three shapes — everything, one node, or a subtree by path prefix —
 * and carries an optional `afterSeq`. With `afterSeq` the server replays from the log before it
 * streams anything live, which is the entire reconnect story: no separate sync protocol, no
 * reconciliation, one cursor.
 */
export const wsSubscribeFrameSchema = z.object({
  type: z.literal('subscribe'),
  /** Echoed on the acknowledgement so a client can match it. */
  id: z.string().min(1).max(64).optional(),
  scope: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('all') }),
    z.object({ mode: z.literal('node'), nodeId: uuidSchema }),
    z.object({ mode: z.literal('subtree'), path: pathSchema }),
  ]),
  /** Exclusive lower bound for replay. Omit to receive live events only. */
  afterSeq: z.string().regex(/^\d+$/).optional(),
});
export type WsSubscribeFrame = z.infer<typeof wsSubscribeFrameSchema>;

export const wsUnsubscribeFrameSchema = z.object({
  type: z.literal('unsubscribe'),
  id: z.string().min(1).max(64),
});

export const wsPingFrameSchema = z.object({ type: z.literal('ping') });

export const wsClientFrameSchema = z.discriminatedUnion('type', [
  wsSubscribeFrameSchema,
  wsUnsubscribeFrameSchema,
  wsPingFrameSchema,
]);
export type WsClientFrame = z.infer<typeof wsClientFrameSchema>;
