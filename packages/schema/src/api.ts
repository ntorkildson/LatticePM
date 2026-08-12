import { z } from 'zod';
import {
  nodeRefSchema,
  pathSchema,
  queryFlagSchema,
  slugSchema,
  uuidSchema,
} from './primitives.js';
import { edgeKindSchema } from './edge.js';
import { seqCursorSchema } from './search.js';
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
  /**
   * An agent asked for a destructive operation; a proposal was created instead (§8.5).
   *
   * Not a failure the caller should retry. `details.proposal` carries the persisted proposal, so
   * an agent can report "I have asked for this and it is waiting on a human" rather than "the
   * call errored". Mapped to 202 by the HTTP adapter is the wrong shape — the write did not
   * happen — so it maps to a 4xx with this code and the proposal in the envelope.
   */
  'proposal_required',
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
 *
 * NOT every field in one patch costs the same permission. `assigneeId` and `pmId` are authorized
 * as `assign`, everything else here as `write`, and a patch that touches both needs both. See
 * `packages/core/src/patch.ts`.
 */
export const patchNodeInputSchema = z
  .object({
    title: z.string().min(1).max(500).optional(),
    slug: slugSchema.optional(),
    objective: z.string().max(2000).nullable().optional(),
    body: z.string().nullable().optional(),
    state: stateKeySchema.optional(),
    /** The owner. `assign`, not `write`. */
    assigneeId: uuidSchema.nullable().optional(),
    /** The PM. `assign`, not `write`. */
    pmId: uuidSchema.nullable().optional(),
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
// Search — the wire shapes, not an implementation
// ---------------------------------------------------------------------------

/**
 * The query AST of §6.1.
 *
 * The authoritative definition is `Query` in `@lattice/search/ast`, which is where the parser
 * and every provider live. This is the *wire* description of the same tree: it exists so the
 * HTTP layer can describe `/search` in OpenAPI, and so a lens or an agent can send a
 * pre-parsed query later, without `@lattice/schema` depending on `@lattice/search`.
 *
 * It is deliberately looser — `field` is a bare string here and a closed union there — because
 * a schema package that had to be edited every time the parser learned a filter would be a
 * schema package nobody edited.
 *
 * It is recursive, so it is not part of any route's request or response shape and must not
 * become one: the OpenAPI generator flattens a recursive branch to `any`. See
 * `apps/server/src/http/openapi.ts`.
 */
export type Query =
  | { op: 'all' }
  | { op: 'and'; terms: Query[] }
  | { op: 'or'; terms: Query[] }
  | { op: 'not'; term: Query }
  | { op: 'substr'; value: string; ci: boolean }
  | { op: 'phrase'; value: string }
  | { op: 'regex'; source: string; flags: string }
  | { op: 'glob'; field: 'path'; pattern: string }
  | { op: 'field'; field: string; cmp: string; value: string; key?: string };

export const querySchema: z.ZodType<Query> = z.lazy(() =>
  z.union([
    z.object({ op: z.literal('all') }),
    z.object({ op: z.literal('and'), terms: z.array(querySchema) }),
    z.object({ op: z.literal('or'), terms: z.array(querySchema) }),
    z.object({ op: z.literal('not'), term: querySchema }),
    z.object({ op: z.literal('substr'), value: z.string(), ci: z.boolean() }),
    z.object({ op: z.literal('phrase'), value: z.string() }),
    z.object({ op: z.literal('regex'), source: z.string(), flags: z.string() }),
    z.object({ op: z.literal('glob'), field: z.literal('path'), pattern: z.string() }),
    z.object({
      op: z.literal('field'),
      field: z.string(),
      cmp: z.string(),
      value: z.string(),
      key: z.string().optional(),
    }),
  ]),
);

export const searchResultKindSchema = z.enum(['node', 'message']);
export type SearchResultKind = z.infer<typeof searchResultKindSchema>;

/**
 * Where a term matched, as a half-open range into one field of the document.
 *
 * Ranges rather than pre-marked HTML because the server does not know how the client renders,
 * and because a `<mark>` in a JSON string is a sanitising problem waiting to be forgotten.
 */
export const searchHighlightSchema = z.object({
  field: z.enum(['path', 'title', 'objective', 'body', 'facet']),
  start: z.number().int().min(0),
  end: z.number().int().min(0),
});
export type SearchHighlight = z.infer<typeof searchHighlightSchema>;

/**
 * One additive contribution to a result's score.
 *
 * This ships to clients rather than staying a development affordance, because the ranking
 * model's whole justification is that it can be argued with (§6.5). "Why is the thing I wanted
 * fourth" needs an answer better than "the ranker decided", and the answer has to survive the
 * trip over HTTP to be worth anything.
 */
export const searchScoreComponentSchema = z.object({
  signal: z.string(),
  weight: z.number(),
  /** Human-readable: `segment 'UI'`, `title at 0`, `12 days old`. */
  detail: z.string(),
});
export type SearchScoreComponent = z.infer<typeof searchScoreComponentSchema>;

export const searchResultSchema = z.object({
  kind: searchResultKindSchema,
  id: uuidSchema,
  path: pathSchema.nullable(),
  title: z.string(),
  score: z.number(),
  components: z.array(searchScoreComponentSchema),
  highlights: z.array(searchHighlightSchema),
  /** The provider that produced this result. Survives merging, so a hybrid list is explicable. */
  providerId: z.string(),
  /** Message results only: the channel's node id. */
  channelId: uuidSchema.optional(),
  /** A short excerpt around the match, when the provider has the text to cut one from. */
  snippet: z.string().optional(),
});
export type SearchResult = z.infer<typeof searchResultSchema>;

export const searchQuerySchema = z.object({
  q: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
  kind: searchResultKindSchema.optional(),
  /**
   * Archived work is excluded by default; it is rarely what a search is looking for.
   *
   * `queryFlagSchema`, never `z.coerce.boolean()` — see the comment at its definition. This flag
   * carried that defect until M2 phase 4: `?includeArchived=false` is `Boolean('false')`, which
   * is `true`, so a search that asked to exclude archived work silently got more of it.
   */
  includeArchived: queryFlagSchema.optional(),
});
export type SearchQuery = z.infer<typeof searchQuerySchema>;

/**
 * A clause a provider could not evaluate, reported rather than silently dropped.
 *
 * `postFiltered: true` means the provider fetched candidates and applied the clause itself —
 * correct, just slower. `false` means the clause was ignored and the UI must say so instead of
 * presenting the list as an answer.
 *
 * The clause is identified by its `op` rather than carried whole. `Query` is recursive, and
 * nothing recursive belongs in a request or response shape here: the OpenAPI generator flattens
 * a recursive branch to `any`, which turns a documented field into an undocumented one. The op
 * is what a UI needs to say "regular expressions were applied after fetching, so this list may
 * be slower than usual".
 */
export const searchUnsupportedSchema = z.object({
  op: z.string(),
  providerId: z.string(),
  postFiltered: z.boolean(),
});
export type SearchUnsupported = z.infer<typeof searchUnsupportedSchema>;

/** A diagnostic from the query parser: the term is dropped, the rest of the query still runs. */
export const searchParseErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  /** Half-open `[start, end)` range into the submitted query text, for underlining it. */
  start: z.number().int().min(0),
  end: z.number().int().min(0),
  hint: z.string().optional(),
});
export type SearchParseError = z.infer<typeof searchParseErrorSchema>;

/**
 * `GET /search/deltas`.
 *
 * `after` is a decimal string because it is an `event.seq`, which is a Postgres bigint; a client
 * that round-trips it through `Number` loses precision at 2^53 and would then silently replay
 * the wrong window.
 */
export const searchDeltaQuerySchema = z.object({
  after: seqCursorSchema,
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});
export type SearchDeltaQuery = z.infer<typeof searchDeltaQuerySchema>;

export const searchResponseSchema = z.object({
  results: z.array(searchResultSchema),
  /** Opaque. Absent when the result set is exhausted. */
  cursor: z.string().nullable(),
  /** Provider ids that contributed. Empty when no engine is mounted. */
  providers: z.array(z.string()),
  /**
   * True when no search engine is mounted, so a client can tell "nothing matched" from "search
   * is not wired up" without guessing from an empty array.
   */
  unavailable: z.boolean(),
  /**
   * Terms the parser could not understand. Never fatal: the offending term is dropped and the
   * rest of the query runs, so a typo narrows the result set instead of erasing it.
   */
  errors: z.array(searchParseErrorSchema),
  /** Clauses no provider could evaluate natively. See `searchUnsupportedSchema`. */
  unsupported: z.array(searchUnsupportedSchema),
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
