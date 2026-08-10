import { z } from 'zod';
import { pathSchema, principalSchema, uuidSchema, type Principal } from './primitives.js';
import { edgeSchema, type Edge } from './edge.js';
import { eventSchema, type Event } from './event.js';
import { nodeFacetSchema, type NodeFacet } from './facet.js';
import { nodeDeltaSchema } from './search.js';
import { nodeSchema, stateRollupSchema, type Node } from './node.js';
import { facetVocabularyEntrySchema, nodeKindSchema } from './registry.js';
import { workflowSchema } from './workflow.js';

/**
 * JSON representations of the domain shapes, plus the codecs between them.
 *
 * Two domain types do not survive `JSON.stringify` intact. `Date` becomes an ISO string that
 * nothing turns back into a `Date`, and `bigint` throws outright. Rather than let each adapter
 * invent its own answer — the server writing one encoding, the SDK guessing at another, and
 * OpenAPI describing a third — the encoding is defined once, here, next to the shapes it
 * encodes.
 *
 * Every wire schema is built with `.extend()` from the domain schema, so a field added to `Node`
 * appears on the wire automatically and a field whose *type* changes fails to compile here. The
 * OpenAPI document is generated from these, which is what makes the spec describe the bytes on
 * the wire rather than the types in the process.
 */

/** RFC 3339. `Date.prototype.toISOString` produces exactly this. */
export const isoTimestampSchema = z.string().datetime({ offset: true });

/**
 * `event.seq` as a decimal string.
 *
 * A JSON number would be a silent precision bug at 2^53, and the cursor is the one value in the
 * system that every client stores and sends back. Strings compare wrong (`"9" > "10"`), so
 * clients that order by it must parse it — the SDK does, and `decodeEvent` hands back a bigint.
 */
export const seqStringSchema = z.string().regex(/^\d+$/, 'seq must be a decimal string');

const encodeDate = (value: Date): string => value.toISOString();
const decodeDate = (value: string): Date => new Date(value);

// ---------------------------------------------------------------------------
// Node
// ---------------------------------------------------------------------------

export const nodeWireSchema = nodeSchema.extend({
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  archivedAt: isoTimestampSchema.nullable(),
});
export type NodeWire = z.infer<typeof nodeWireSchema>;

export function encodeNode(node: Node): NodeWire {
  return {
    ...node,
    createdAt: encodeDate(node.createdAt),
    updatedAt: encodeDate(node.updatedAt),
    archivedAt: node.archivedAt === null ? null : encodeDate(node.archivedAt),
  };
}

export function decodeNode(wire: NodeWire): Node {
  return {
    ...wire,
    createdAt: decodeDate(wire.createdAt),
    updatedAt: decodeDate(wire.updatedAt),
    archivedAt: wire.archivedAt === null ? null : decodeDate(wire.archivedAt),
  };
}

export const resolvedNodeWireSchema = z.object({
  node: nodeWireSchema,
  viaAlias: z.boolean(),
  requestedPath: pathSchema.nullable(),
});
export type ResolvedNodeWire = z.infer<typeof resolvedNodeWireSchema>;

export const subtreeNodeWireSchema = z.object({
  node: nodeWireSchema,
  depth: z.number().int().min(0),
  childCount: z.number().int().min(0),
  rollup: stateRollupSchema,
});
export type SubtreeNodeWire = z.infer<typeof subtreeNodeWireSchema>;

export const nodeListWireSchema = z.object({ nodes: z.array(nodeWireSchema) });
export const subtreeWireSchema = z.object({ nodes: z.array(subtreeNodeWireSchema) });

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export const eventWireSchema = eventSchema.extend({
  seq: seqStringSchema,
  at: isoTimestampSchema,
});
export type EventWire = z.infer<typeof eventWireSchema>;

export function encodeEvent(event: Event): EventWire {
  return { ...event, seq: event.seq.toString(), at: encodeDate(event.at) };
}

export function decodeEvent(wire: EventWire): Event {
  return { ...wire, seq: BigInt(wire.seq), at: decodeDate(wire.at) };
}

export const eventPageWireSchema = z.object({
  events: z.array(eventWireSchema),
  /**
   * The `seq` to pass as `afterSeq` next time, or null when the caller has reached the end of
   * the log. Always the last returned `seq` — never a computed "expected next", because
   * `event.seq` is monotonic but not gapless: a rolled-back write burns a value, and treating a
   * gap as a lost event is the mistake this field exists to prevent.
   */
  nextCursor: seqStringSchema.nullable(),
});
export type EventPageWire = z.infer<typeof eventPageWireSchema>;

// ---------------------------------------------------------------------------
// Edges, facets, principals
// ---------------------------------------------------------------------------

export const edgeWireSchema = edgeSchema.extend({ createdAt: isoTimestampSchema });
export type EdgeWire = z.infer<typeof edgeWireSchema>;

export function encodeEdge(edge: Edge): EdgeWire {
  return { ...edge, createdAt: encodeDate(edge.createdAt) };
}

export function decodeEdge(wire: EdgeWire): Edge {
  return { ...wire, createdAt: decodeDate(wire.createdAt) };
}

export const nodeFacetWireSchema = nodeFacetSchema.extend({ setAt: isoTimestampSchema });
export type NodeFacetWire = z.infer<typeof nodeFacetWireSchema>;

export function encodeNodeFacet(facet: NodeFacet): NodeFacetWire {
  return { ...facet, setAt: encodeDate(facet.setAt) };
}

export function decodeNodeFacet(wire: NodeFacetWire): NodeFacet {
  return { ...wire, setAt: decodeDate(wire.setAt) };
}

export const principalWireSchema = principalSchema.extend({
  createdAt: isoTimestampSchema,
  disabledAt: isoTimestampSchema.nullable(),
});
export type PrincipalWire = z.infer<typeof principalWireSchema>;

export function encodePrincipal(principal: Principal): PrincipalWire {
  return {
    ...principal,
    createdAt: encodeDate(principal.createdAt),
    disabledAt: principal.disabledAt === null ? null : encodeDate(principal.disabledAt),
  };
}

export function decodePrincipal(wire: PrincipalWire): Principal {
  return {
    ...wire,
    createdAt: decodeDate(wire.createdAt),
    disabledAt: wire.disabledAt === null ? null : decodeDate(wire.disabledAt),
  };
}

// ---------------------------------------------------------------------------
// Write results
// ---------------------------------------------------------------------------

export const createdNodeWireSchema = z.object({
  node: nodeWireSchema,
  /** Always equal to `node.id`; returned so a caller never has to know that. */
  channelId: uuidSchema,
  eventSeq: seqStringSchema,
});
export type CreatedNodeWire = z.infer<typeof createdNodeWireSchema>;

export const movedNodeWireSchema = z.object({
  node: nodeWireSchema,
  fromPath: pathSchema,
  toPath: pathSchema,
  /** Nodes whose path was rewritten, the moved node included. */
  rewritten: z.number().int().min(0),
  eventSeq: seqStringSchema,
});
export type MovedNodeWire = z.infer<typeof movedNodeWireSchema>;

export const archivedNodesWireSchema = z.object({
  node: nodeWireSchema,
  archived: z.number().int().min(0),
  eventSeq: seqStringSchema,
});
export type ArchivedNodesWire = z.infer<typeof archivedNodesWireSchema>;

export const unarchivedNodesWireSchema = z.object({
  node: nodeWireSchema,
  restored: z.number().int().min(0),
  eventSeq: seqStringSchema,
});
export type UnarchivedNodesWire = z.infer<typeof unarchivedNodesWireSchema>;

export const patchedNodeWireSchema = z.object({
  node: nodeWireSchema,
  /** One per event the patch emitted, in order. Empty when the patch was a no-op. */
  eventSeqs: z.array(seqStringSchema),
});
export type PatchedNodeWire = z.infer<typeof patchedNodeWireSchema>;

export const facetChangeWireSchema = z.object({
  facet: nodeFacetWireSchema,
  eventSeq: seqStringSchema,
});
export type FacetChangeWire = z.infer<typeof facetChangeWireSchema>;

export const createdEdgeWireSchema = z.object({
  edge: edgeWireSchema,
  eventSeq: seqStringSchema,
});
export type CreatedEdgeWire = z.infer<typeof createdEdgeWireSchema>;

export const eventAckWireSchema = z.object({ eventSeq: seqStringSchema });
export type EventAckWire = z.infer<typeof eventAckWireSchema>;

// ---------------------------------------------------------------------------
// List envelopes
// ---------------------------------------------------------------------------
// Every list is an object with one named array, never a bare array. A top-level array has
// nowhere to put the cursor, the total, or the next flag that every one of these eventually
// grows, and changing the shape later breaks every client at once.

export const facetListWireSchema = z.object({ facets: z.array(nodeFacetWireSchema) });
export const edgeListWireSchema = z.object({ edges: z.array(edgeWireSchema) });
export const principalListWireSchema = z.object({ principals: z.array(principalWireSchema) });
export const workflowListWireSchema = z.object({ workflows: z.array(workflowSchema) });
export const nodeKindListWireSchema = z.object({ nodeKinds: z.array(nodeKindSchema) });
export const facetVocabularyWireSchema = z.object({
  facets: z.array(facetVocabularyEntrySchema),
});

// ---------------------------------------------------------------------------
// Realtime server frames
// ---------------------------------------------------------------------------

/**
 * What the server sends over `/ws`.
 *
 * The `event` frame carries the same object `GET /events` returns, byte for byte. That is the
 * property that makes catch-up trivial: a client that dropped the socket replays over HTTP from
 * its last `seq` and feeds the results through the same handler.
 *
 * The `nodeDelta` frame is the same idea applied to the client's search corpus: it carries the
 * same object `GET /search/deltas` returns, so the browser index has one apply path whether the
 * change arrived live or was replayed after a disconnect (§6.3). It travels *alongside* the
 * event frames on the same subscription rather than on a socket of its own, because a second
 * socket would be a second thing to authenticate, reconnect, and keep in order.
 */
export const wsServerFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ready'),
    principalId: uuidSchema,
    /** Highest `seq` at connect time, so a client knows where "now" is before it subscribes. */
    seq: seqStringSchema.nullable(),
  }),
  z.object({
    type: z.literal('subscribed'),
    id: z.string(),
    /** Last `seq` replayed for this subscription; live delivery begins after it. */
    replayedThrough: seqStringSchema.nullable(),
    replayed: z.number().int().min(0),
    /** True when replay stopped at the page limit and the client should catch up over HTTP. */
    truncated: z.boolean(),
  }),
  z.object({ type: z.literal('unsubscribed'), id: z.string() }),
  z.object({
    type: z.literal('event'),
    subscriptions: z.array(z.string()),
    event: eventWireSchema,
  }),
  z.object({
    type: z.literal('nodeDelta'),
    subscriptions: z.array(z.string()),
    delta: nodeDeltaSchema,
  }),
  z.object({ type: z.literal('pong') }),
  z.object({
    type: z.literal('error'),
    code: z.string(),
    message: z.string(),
    /** Set when the error was caused by one subscription rather than the connection. */
    id: z.string().optional(),
  }),
]);
export type WsServerFrame = z.infer<typeof wsServerFrameSchema>;
