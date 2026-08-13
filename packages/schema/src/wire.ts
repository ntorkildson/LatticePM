import { z } from 'zod';
import {
  nodeRefSchema,
  pathSchema,
  principalSchema,
  stateCategorySchema,
  uuidSchema,
  type Principal,
} from './primitives.js';
import {
  authSessionSchema,
  inviteSchema,
  pathGrantSchema,
  sessionSchema,
  type Invite,
  type PathGrant,
  type Session,
} from './auth.js';
import { edgeSchema, type Edge } from './edge.js';
import { eventSchema, type Event } from './event.js';
import {
  nodeFacetSchema,
  resolvedFacetSchema,
  type NodeFacet,
  type ResolvedFacet,
} from './facet.js';
import {
  channelSettingsSchema,
  channelUnreadSchema,
  digestEntrySchema,
  inboundReferenceSchema,
  messageReferenceSchema,
  messageSchema,
  outboundReferenceSchema,
  type ChannelSettings,
  type ChannelUnread,
  type DigestEntry,
  type InboundReference,
  type Message,
  type MessageReference,
  type OutboundReference,
} from './message.js';
import {
  formatLensGroupBy,
  lensEvaluationSchema,
  lensGroupByExprSchema,
  lensRowSchema,
  parseLensGroupBy,
  type Lens,
  type LensEvaluation,
} from './lens.js';
import { cursorPageFields } from './page.js';
import { proposalSchema, type Proposal } from './proposal.js';
import { apiTokenSchema, issueTokenScopeInputSchema, type ApiToken } from './token.js';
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

export const resolvedFacetWireSchema = resolvedFacetSchema.extend({
  setAt: isoTimestampSchema.nullable(),
});
export type ResolvedFacetWire = z.infer<typeof resolvedFacetWireSchema>;

export function encodeResolvedFacet(facet: ResolvedFacet): ResolvedFacetWire {
  return { ...facet, setAt: facet.setAt === null ? null : encodeDate(facet.setAt) };
}

export function decodeResolvedFacet(wire: ResolvedFacetWire): ResolvedFacet {
  return { ...wire, setAt: wire.setAt === null ? null : decodeDate(wire.setAt) };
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
// The node brief
// ---------------------------------------------------------------------------

/**
 * The orienting read (§8.4), on the wire.
 *
 * The brief is computed in `packages/core` — `getNodeBrief` — precisely so that it is not an MCP
 * feature. `GET /nodes/:ref/brief` and the `node_brief` tool are two serialisations of one
 * function, which is what stops an agent being able to see something a human cannot.
 *
 * Only three fields need encoding at all: `activity.recent[].seq` and `cursor` are `event.seq`
 * values and therefore bigints, and the timestamps are `Date`s. Everything else is already JSON.
 */

const briefNodeRefSchema = z.object({
  id: uuidSchema,
  path: pathSchema,
  title: z.string(),
});

export const briefStateWireSchema = z.object({
  key: z.string(),
  label: z.string(),
  category: stateCategorySchema,
  /** The workflow the key is drawn from. Its full state list is in `GET /workflows`. */
  workflow: z.string(),
});

export const briefChildWireSchema = briefNodeRefSchema.extend({
  state: z.string(),
  category: stateCategorySchema,
  assignee: z.string().nullable(),
  childCount: z.number().int().min(0),
});

export const briefEdgeRefWireSchema = briefNodeRefSchema.extend({
  edgeId: uuidSchema,
  state: z.string(),
  category: stateCategorySchema,
  note: z.string().nullable(),
});

/**
 * A non-`blocks` edge, with the two fields that make it renderable.
 *
 * `kind` is open text rather than `edgeKindSchema` for the same reason `event.kind` is: a plugin
 * will add one, and a client that 500s on an edge kind it has not heard of is a client that
 * breaks when somebody installs something.
 */
export const briefRelatedEdgeWireSchema = briefEdgeRefWireSchema.extend({
  kind: z.string().min(1),
  /** From this node's point of view: `out` means this node is the edge's source. */
  direction: z.enum(['in', 'out']),
});

/**
 * A pinned Decision, as the brief carries it.
 *
 * Not a `Message`. The brief is the one read an agent is expected to make before every action,
 * and its cost has to stay low enough that it is not rationed — so a decision arrives as who
 * settled it, when, why, and a capped plain-text excerpt of what was actually said, rather than
 * as a block body a reader would have to render to understand. `messageId` is there so anything
 * that needs the full message can fetch exactly the ones it cares about.
 */
export const briefDecisionWireSchema = z.object({
  messageId: uuidSchema,
  /** The handle of whoever pinned it, not their id: the brief is read by humans and agents. */
  decidedBy: z.string().nullable(),
  decidedAt: isoTimestampSchema,
  /** Why this is the decision, if the person who pinned it said. */
  note: z.string().nullable(),
  /** Plain text flattened out of the blocks, capped. Never the body. */
  excerpt: z.string(),
});

export const briefEventWireSchema = z.object({
  seq: seqStringSchema,
  at: isoTimestampSchema,
  kind: z.string(),
  /** The node the event is about, which for a subtree brief is often not the brief's node. */
  path: pathSchema.nullable(),
  actor: z.string().nullable(),
  payload: z.record(z.unknown()),
});

export const nodeBriefWireSchema = z.object({
  node: nodeWireSchema,
  state: briefStateWireSchema,
  assignee: principalWireSchema.nullable(),
  parent: briefNodeRefSchema.nullable(),
  /** True when the caller reached this node through a stale path (§7.3). */
  viaAlias: z.boolean(),
  requestedPath: pathSchema.nullable(),
  facets: z.object({
    /**
     * Every facet that applies to this node, inherited values included.
     *
     * `node.facets_resolved` verbatim — the column `facet:` matches — so a brief cannot disagree
     * with the search that found the node. This key was `direct` and carried authored rows only;
     * see the header of `packages/core/src/brief.ts` for why it is one key rather than two, and
     * why provenance stays on `GET /nodes/:ref/facets` where every entry names its `source`.
     */
    resolved: z.record(z.array(z.string())),
    /** Explicit "this node does not carry the value an ancestor set". Usually empty. */
    negated: z.record(z.array(z.string())),
  }),
  children: z.object({
    count: z.number().int().min(0),
    byCategory: stateRollupSchema,
    /** Blocked first, then active, then the rest: what a reader needs to see, capped. */
    notable: z.array(briefChildWireSchema),
  }),
  /** Every descendant, not just direct children, so a depth limit never makes a count lie. */
  descendants: stateRollupSchema,
  /** Incoming `blocks` edges whose source is still live. These are what stop work here. */
  blockers: z.array(briefEdgeRefWireSchema),
  /** Incoming `blocks` edges already satisfied — a count, because nobody needs the list. */
  resolvedBlockers: z.number().int().min(0),
  /** Outgoing `blocks` edges: what this node is holding up. */
  blocking: z.array(briefEdgeRefWireSchema),
  /** Non-`blocks` edges, counted by kind. The whole truth, however many there are. */
  relatedCounts: z.record(z.number().int().min(0)),
  /**
   * The same edges, listed and capped.
   *
   * `relatedCounts` stays authoritative; this is its renderable prefix, so a client can draw a
   * node's links without a request per node while a node with forty `references` still reports
   * forty. Added in M4 alongside lenses, which surface the same shape per result row.
   */
  related: z.array(briefRelatedEdgeWireSchema),
  /**
   * Pinned Decisions on this node's channel, most recently decided first, capped.
   *
   * M1 left this out and said so explicitly: chat was out of scope, and `"decisions": []` would
   * have told an agent that nobody had decided anything — a claim about the studio rather than
   * about the milestone. Chat exists now, so an empty array means what it says. Superseded and
   * deleted decisions are excluded: the question a brief answers is what holds now.
   */
  decisions: z.array(briefDecisionWireSchema),
  activity: z.object({
    events7d: z.number().int().min(0),
    lastEventAt: isoTimestampSchema.nullable(),
    /** Oldest-first, so it reads as a story. */
    recent: z.array(briefEventWireSchema),
  }),
  /**
   * The log position this brief was taken at. Feed it to `GET /events?afterSeq=` rather than
   * re-reading the brief.
   */
  cursor: seqStringSchema.nullable(),
});
export type NodeBriefWire = z.infer<typeof nodeBriefWireSchema>;

/**
 * Domain brief to wire brief.
 *
 * Typed against the structural shape rather than importing `NodeBrief` from `@lattice/core`:
 * `@lattice/schema` sits below core and must not depend on it. The compiler still checks the
 * whole thing at the call site, because the argument has to be assignable.
 */
export function encodeNodeBrief(brief: {
  node: Node;
  state: z.infer<typeof briefStateWireSchema>;
  assignee: Principal | null;
  parent: z.infer<typeof briefNodeRefSchema> | null;
  viaAlias: boolean;
  requestedPath: string | null;
  facets: { resolved: Record<string, string[]>; negated: Record<string, string[]> };
  children: {
    count: number;
    byCategory: z.infer<typeof stateRollupSchema>;
    notable: z.infer<typeof briefChildWireSchema>[];
  };
  descendants: z.infer<typeof stateRollupSchema>;
  blockers: z.infer<typeof briefEdgeRefWireSchema>[];
  resolvedBlockers: number;
  blocking: z.infer<typeof briefEdgeRefWireSchema>[];
  relatedCounts: Record<string, number>;
  related: z.infer<typeof briefRelatedEdgeWireSchema>[];
  decisions: {
    messageId: string;
    decidedBy: string | null;
    decidedAt: Date;
    note: string | null;
    excerpt: string;
  }[];
  activity: {
    events7d: number;
    lastEventAt: Date | null;
    recent: {
      seq: bigint;
      at: Date;
      kind: string;
      path: string | null;
      actor: string | null;
      payload: Record<string, unknown>;
    }[];
  };
  cursor: bigint | null;
}): NodeBriefWire {
  return {
    ...brief,
    node: encodeNode(brief.node),
    assignee: brief.assignee === null ? null : encodePrincipal(brief.assignee),
    decisions: brief.decisions.map((decision) => ({
      ...decision,
      decidedAt: encodeDate(decision.decidedAt),
    })),
    activity: {
      events7d: brief.activity.events7d,
      lastEventAt:
        brief.activity.lastEventAt === null ? null : encodeDate(brief.activity.lastEventAt),
      recent: brief.activity.recent.map((event) => ({
        ...event,
        seq: event.seq.toString(),
        at: encodeDate(event.at),
      })),
    },
    cursor: brief.cursor === null ? null : brief.cursor.toString(),
  };
}

/**
 * Wire brief to domain brief.
 *
 * `NodeBrief` in `@lattice/core` is the shape this reconstructs; it cannot be named here, because
 * `@lattice/schema` sits below core and depending on it would invert the stack. The structural
 * type is checked at the SDK's call site instead, which is where it matters.
 */
export type NodeBriefDecoded = Omit<
  NodeBriefWire,
  'node' | 'assignee' | 'decisions' | 'activity' | 'cursor'
> & {
  node: Node;
  assignee: Principal | null;
  decisions: (Omit<z.infer<typeof briefDecisionWireSchema>, 'decidedAt'> & { decidedAt: Date })[];
  activity: {
    events7d: number;
    lastEventAt: Date | null;
    recent: (Omit<z.infer<typeof briefEventWireSchema>, 'seq' | 'at'> & {
      seq: bigint;
      at: Date;
    })[];
  };
  cursor: bigint | null;
};

export function decodeNodeBrief(wire: NodeBriefWire): NodeBriefDecoded {
  return {
    ...wire,
    node: decodeNode(wire.node),
    assignee: wire.assignee === null ? null : decodePrincipal(wire.assignee),
    decisions: wire.decisions.map((decision) => ({
      ...decision,
      decidedAt: decodeDate(decision.decidedAt),
    })),
    activity: {
      events7d: wire.activity.events7d,
      lastEventAt:
        wire.activity.lastEventAt === null ? null : decodeDate(wire.activity.lastEventAt),
      recent: wire.activity.recent.map((event) => ({
        ...event,
        seq: BigInt(event.seq),
        at: decodeDate(event.at),
      })),
    },
    cursor: wire.cursor === null ? null : BigInt(wire.cursor),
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
// Auth: sessions, invites, grants
// ---------------------------------------------------------------------------
// No secret appears in any shape below. A session token lives in an httpOnly cookie the client
// never reads; an invite token is returned once, by `createdInviteWireSchema`, and is not
// reachable from any read path.

export const sessionWireSchema = sessionSchema.extend({
  createdAt: isoTimestampSchema,
  lastSeenAt: isoTimestampSchema,
  expiresAt: isoTimestampSchema,
  revokedAt: isoTimestampSchema.nullable(),
});
export type SessionWire = z.infer<typeof sessionWireSchema>;

export function encodeSession(session: Session): SessionWire {
  return {
    ...session,
    createdAt: encodeDate(session.createdAt),
    lastSeenAt: encodeDate(session.lastSeenAt),
    expiresAt: encodeDate(session.expiresAt),
    revokedAt: session.revokedAt === null ? null : encodeDate(session.revokedAt),
  };
}

export function decodeSession(wire: SessionWire): Session {
  return {
    ...wire,
    createdAt: decodeDate(wire.createdAt),
    lastSeenAt: decodeDate(wire.lastSeenAt),
    expiresAt: decodeDate(wire.expiresAt),
    revokedAt: wire.revokedAt === null ? null : decodeDate(wire.revokedAt),
  };
}

export const authSessionWireSchema = authSessionSchema.extend({
  principal: principalWireSchema,
  session: sessionWireSchema.nullable(),
});
export type AuthSessionWire = z.infer<typeof authSessionWireSchema>;

/**
 * The session list, plus which of them is asking.
 *
 * `currentSessionId` rides on the envelope rather than as a `current` flag on each row, so
 * `Session` stays a fact about a session instead of a fact about who is looking at it. It is
 * nullable for the same reason `authSession.session` is: a bearer token has no session row.
 */
export const sessionListWireSchema = z.object({
  sessions: z.array(sessionWireSchema),
  currentSessionId: uuidSchema.nullable(),
});
export type SessionListWire = z.infer<typeof sessionListWireSchema>;

export const inviteWireSchema = inviteSchema.extend({
  createdAt: isoTimestampSchema,
  expiresAt: isoTimestampSchema,
  revokedAt: isoTimestampSchema.nullable(),
  acceptedAt: isoTimestampSchema.nullable(),
});
export type InviteWire = z.infer<typeof inviteWireSchema>;

export function encodeInvite(invite: Invite): InviteWire {
  return {
    ...invite,
    createdAt: encodeDate(invite.createdAt),
    expiresAt: encodeDate(invite.expiresAt),
    revokedAt: invite.revokedAt === null ? null : encodeDate(invite.revokedAt),
    acceptedAt: invite.acceptedAt === null ? null : encodeDate(invite.acceptedAt),
  };
}

export function decodeInvite(wire: InviteWire): Invite {
  return {
    ...wire,
    createdAt: decodeDate(wire.createdAt),
    expiresAt: decodeDate(wire.expiresAt),
    revokedAt: wire.revokedAt === null ? null : decodeDate(wire.revokedAt),
    acceptedAt: wire.acceptedAt === null ? null : decodeDate(wire.acceptedAt),
  };
}

/** The only response in the API that carries an invite secret. There is no second way to read it. */
export const createdInviteWireSchema = z.object({
  invite: inviteWireSchema,
  token: z.string().min(1),
  eventSeq: seqStringSchema,
});
export type CreatedInviteWire = z.infer<typeof createdInviteWireSchema>;

export const inviteListWireSchema = z.object({ invites: z.array(inviteWireSchema) });

export const pathGrantWireSchema = pathGrantSchema.extend({
  grantedAt: isoTimestampSchema,
  revokedAt: isoTimestampSchema.nullable(),
});
export type PathGrantWire = z.infer<typeof pathGrantWireSchema>;

export function encodePathGrant(grant: PathGrant): PathGrantWire {
  return {
    ...grant,
    grantedAt: encodeDate(grant.grantedAt),
    revokedAt: grant.revokedAt === null ? null : encodeDate(grant.revokedAt),
  };
}

export function decodePathGrant(wire: PathGrantWire): PathGrant {
  return {
    ...wire,
    grantedAt: decodeDate(wire.grantedAt),
    revokedAt: wire.revokedAt === null ? null : decodeDate(wire.revokedAt),
  };
}

export const pathGrantListWireSchema = z.object({ grants: z.array(pathGrantWireSchema) });

export const registeredPrincipalWireSchema = z.object({
  principal: principalWireSchema,
  /** True when this registration claimed an unclaimed instance and took the admin role with it. */
  claimedInstance: z.boolean(),
  eventSeq: seqStringSchema,
});
export type RegisteredPrincipalWire = z.infer<typeof registeredPrincipalWireSchema>;

// ---------------------------------------------------------------------------
// API tokens
// ---------------------------------------------------------------------------
// One shape carries a secret and it is the response to a mint, exactly as with invites. Every
// other shape here is `ApiToken`, which has no field a secret could live in.

export const apiTokenWireSchema = apiTokenSchema.extend({
  createdAt: isoTimestampSchema,
  lastUsedAt: isoTimestampSchema.nullable(),
  expiresAt: isoTimestampSchema.nullable(),
  revokedAt: isoTimestampSchema.nullable(),
});
export type ApiTokenWire = z.infer<typeof apiTokenWireSchema>;

export function encodeApiToken(token: ApiToken): ApiTokenWire {
  return {
    ...token,
    createdAt: encodeDate(token.createdAt),
    lastUsedAt: token.lastUsedAt === null ? null : encodeDate(token.lastUsedAt),
    expiresAt: token.expiresAt === null ? null : encodeDate(token.expiresAt),
    revokedAt: token.revokedAt === null ? null : encodeDate(token.revokedAt),
  };
}

export function decodeApiToken(wire: ApiTokenWire): ApiToken {
  return {
    ...wire,
    createdAt: decodeDate(wire.createdAt),
    lastUsedAt: wire.lastUsedAt === null ? null : decodeDate(wire.lastUsedAt),
    expiresAt: wire.expiresAt === null ? null : decodeDate(wire.expiresAt),
    revokedAt: wire.revokedAt === null ? null : decodeDate(wire.revokedAt),
  };
}

/**
 * A node reference in a JSON body, in the plainest form a caller can write it.
 *
 * `nodeRefSchema` is `{ id }` or `{ path }` — unambiguous, and tiresome to type in a scope that
 * is mostly a list of paths. A BARE STRING is accepted here and discriminated by exactly the
 * rule `nodeRefFromParam` uses on a URL segment: a UUID contains hyphens and no dots, a path is
 * dot-separated and its segments may not begin with a hyphen, and no string is both. So
 * `["Game.Audio", { id: "9f3c…" }]` is one list of two refs.
 *
 * The parsed output is a plain `NodeRef` either way, so nothing downstream learns that the
 * shorthand exists.
 */
const nodeRefArgSchema = z.union([
  nodeRefSchema,
  z
    .string()
    .min(1)
    .transform((value, ctx) => {
      if (uuidSchema.safeParse(value).success) return { id: value };
      const path = pathSchema.safeParse(value);
      if (path.success) return { path: path.data };
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `'${value}' is neither a UUID nor a valid dot path`,
      });
      return z.NEVER;
    }),
]);

/**
 * `POST /tokens`.
 *
 * `principalId` defaults to the caller; naming somebody else is an `admin` action, which is the
 * one authority question minting asks. `scope` names subtrees by `NodeRef` — a uuid, a dot path,
 * or the bare string form above — and each is resolved to a `(nodeId, path)` pair at mint time,
 * so a path that names no node is refused here rather than becoming a scope entry that silently
 * matches nothing.
 */
export const issueTokenRequestSchema = z.object({
  name: z.string().min(1).max(200),
  principalId: uuidSchema.optional(),
  expiresAt: isoTimestampSchema.optional(),
  scope: issueTokenScopeInputSchema.extend({ paths: z.array(nodeRefArgSchema).min(1) }).optional(),
});
export type IssueTokenRequest = z.infer<typeof issueTokenRequestSchema>;

/**
 * The only response in this API that carries an API token secret, and there is no second way to
 * read it: `apiTokenSchema` has no plaintext field, so no list or get could ever grow one.
 *
 * This is also why `POST /tokens` is NOT marked `idempotent` — see the note on the route.
 */
export const issuedTokenWireSchema = z.object({
  apiToken: apiTokenWireSchema,
  /** Shown once. Nothing recovers it afterwards; only its sha256 is stored. */
  token: z.string().min(1),
});
export type IssuedTokenWire = z.infer<typeof issuedTokenWireSchema>;

export const apiTokenListWireSchema = z.object({ tokens: z.array(apiTokenWireSchema) });
export type ApiTokenListWire = z.infer<typeof apiTokenListWireSchema>;

export const revokedTokenWireSchema = z.object({ revoked: z.boolean() });
export type RevokedTokenWire = z.infer<typeof revokedTokenWireSchema>;

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

export const proposalWireSchema = proposalSchema.extend({
  createdAt: isoTimestampSchema,
  decidedAt: isoTimestampSchema.nullable(),
  appliedAt: isoTimestampSchema.nullable(),
});
export type ProposalWire = z.infer<typeof proposalWireSchema>;

export function encodeProposal(proposal: Proposal): ProposalWire {
  return {
    ...proposal,
    createdAt: encodeDate(proposal.createdAt),
    decidedAt: proposal.decidedAt === null ? null : encodeDate(proposal.decidedAt),
    appliedAt: proposal.appliedAt === null ? null : encodeDate(proposal.appliedAt),
  };
}

export function decodeProposal(wire: ProposalWire): Proposal {
  return {
    ...wire,
    createdAt: decodeDate(wire.createdAt),
    decidedAt: wire.decidedAt === null ? null : decodeDate(wire.decidedAt),
    appliedAt: wire.appliedAt === null ? null : decodeDate(wire.appliedAt),
  };
}

export const proposalListWireSchema = z.object({ proposals: z.array(proposalWireSchema) });
export type ProposalListWire = z.infer<typeof proposalListWireSchema>;

/**
 * A decision and what it emitted.
 *
 * `eventSeqs` is plural because approving is two events — `proposal.approved`, then
 * `proposal.applied` — plus whatever the underlying operation emitted in between. A single
 * `eventSeq` would have to choose one of them, and a client resuming from the feed needs the
 * highest, not the first.
 */
export const decidedProposalWireSchema = z.object({
  proposal: proposalWireSchema,
  eventSeqs: z.array(seqStringSchema),
});
export type DecidedProposalWire = z.infer<typeof decidedProposalWireSchema>;

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

export const messageWireSchema = messageSchema.extend({
  decidedAt: isoTimestampSchema.nullable(),
  createdAt: isoTimestampSchema,
  editedAt: isoTimestampSchema.nullable(),
  deletedAt: isoTimestampSchema.nullable(),
});
export type MessageWire = z.infer<typeof messageWireSchema>;

export function encodeMessage(message: Message): MessageWire {
  return {
    ...message,
    decidedAt: message.decidedAt === null ? null : encodeDate(message.decidedAt),
    createdAt: encodeDate(message.createdAt),
    editedAt: message.editedAt === null ? null : encodeDate(message.editedAt),
    deletedAt: message.deletedAt === null ? null : encodeDate(message.deletedAt),
  };
}

export function decodeMessage(wire: MessageWire): Message {
  return {
    ...wire,
    decidedAt: wire.decidedAt === null ? null : decodeDate(wire.decidedAt),
    createdAt: decodeDate(wire.createdAt),
    editedAt: wire.editedAt === null ? null : decodeDate(wire.editedAt),
    deletedAt: wire.deletedAt === null ? null : decodeDate(wire.deletedAt),
  };
}

export const messageReferenceWireSchema = messageReferenceSchema.extend({
  createdAt: isoTimestampSchema,
});
export type MessageReferenceWire = z.infer<typeof messageReferenceWireSchema>;

export function encodeMessageReference(reference: MessageReference): MessageReferenceWire {
  return { ...reference, createdAt: encodeDate(reference.createdAt) };
}

export function decodeMessageReference(wire: MessageReferenceWire): MessageReference {
  return { ...wire, createdAt: decodeDate(wire.createdAt) };
}

export const inboundReferenceWireSchema = inboundReferenceSchema.extend({
  reference: messageReferenceWireSchema,
  message: messageWireSchema,
});
export type InboundReferenceWire = z.infer<typeof inboundReferenceWireSchema>;

export function encodeInboundReference(inbound: InboundReference): InboundReferenceWire {
  return {
    ...inbound,
    reference: encodeMessageReference(inbound.reference),
    message: encodeMessage(inbound.message),
  };
}

export function decodeInboundReference(wire: InboundReferenceWire): InboundReference {
  return {
    ...wire,
    reference: decodeMessageReference(wire.reference),
    message: decodeMessage(wire.message),
  };
}

export const outboundReferenceWireSchema = outboundReferenceSchema.extend({
  reference: messageReferenceWireSchema,
});
export type OutboundReferenceWire = z.infer<typeof outboundReferenceWireSchema>;

export function encodeOutboundReference(outbound: OutboundReference): OutboundReferenceWire {
  return { ...outbound, reference: encodeMessageReference(outbound.reference) };
}

export function decodeOutboundReference(wire: OutboundReferenceWire): OutboundReference {
  return { ...wire, reference: decodeMessageReference(wire.reference) };
}

export const digestEntryWireSchema = digestEntrySchema.extend({ message: messageWireSchema });
export type DigestEntryWire = z.infer<typeof digestEntryWireSchema>;

export function encodeDigestEntry(entry: DigestEntry): DigestEntryWire {
  return { ...entry, message: encodeMessage(entry.message) };
}

export function decodeDigestEntry(wire: DigestEntryWire): DigestEntry {
  return { ...wire, message: decodeMessage(wire.message) };
}

export const channelSettingsWireSchema = channelSettingsSchema.extend({
  createdAt: isoTimestampSchema,
});
export type ChannelSettingsWire = z.infer<typeof channelSettingsWireSchema>;

export function encodeChannelSettings(settings: ChannelSettings): ChannelSettingsWire {
  return { ...settings, createdAt: encodeDate(settings.createdAt) };
}

export function decodeChannelSettings(wire: ChannelSettingsWire): ChannelSettings {
  return { ...wire, createdAt: decodeDate(wire.createdAt) };
}

/** What toggling the digest returns: the settings, plus the event the change emitted. */
export const channelSettingsChangeWireSchema = z.object({
  settings: channelSettingsWireSchema,
  eventSeq: seqStringSchema,
});
export type ChannelSettingsChangeWire = z.infer<typeof channelSettingsChangeWireSchema>;

export const channelUnreadWireSchema = channelUnreadSchema.extend({
  lastReadAt: isoTimestampSchema.nullable(),
  lastMessageAt: isoTimestampSchema.nullable(),
});
export type ChannelUnreadWire = z.infer<typeof channelUnreadWireSchema>;

export function encodeChannelUnread(unread: ChannelUnread): ChannelUnreadWire {
  return {
    ...unread,
    lastReadAt: unread.lastReadAt === null ? null : encodeDate(unread.lastReadAt),
    lastMessageAt: unread.lastMessageAt === null ? null : encodeDate(unread.lastMessageAt),
  };
}

export function decodeChannelUnread(wire: ChannelUnreadWire): ChannelUnread {
  return {
    ...wire,
    lastReadAt: wire.lastReadAt === null ? null : decodeDate(wire.lastReadAt),
    lastMessageAt: wire.lastMessageAt === null ? null : decodeDate(wire.lastMessageAt),
  };
}

// --- chat write results -----------------------------------------------------

/**
 * What posting returns.
 *
 * The resolved references come back with the message because the composer needs to know which of
 * the `#path` tokens it sent actually resolved — a typo that resolved to nothing is the single
 * most likely thing to go wrong with a mention, and finding out on the next page load is finding
 * out too late.
 */
export const postedMessageWireSchema = z.object({
  message: messageWireSchema,
  references: z.array(outboundReferenceWireSchema),
  /** Tokens that parsed as references but matched no node, so the client can say so in place. */
  unresolvedReferences: z.array(z.string()),
  eventSeq: seqStringSchema,
});
export type PostedMessageWire = z.infer<typeof postedMessageWireSchema>;

export const editedMessageWireSchema = z.object({
  message: messageWireSchema,
  references: z.array(outboundReferenceWireSchema),
  unresolvedReferences: z.array(z.string()),
  /** One per event the edit emitted — the edit itself plus any reference added or removed. */
  eventSeqs: z.array(seqStringSchema),
});
export type EditedMessageWire = z.infer<typeof editedMessageWireSchema>;

export const decidedMessageWireSchema = z.object({
  message: messageWireSchema,
  /** The decision this one replaced, already updated with its `supersededBy`. */
  superseded: messageWireSchema.nullable(),
  eventSeq: seqStringSchema,
});
export type DecidedMessageWire = z.infer<typeof decidedMessageWireSchema>;

export const readReceiptWireSchema = z.object({
  channelId: uuidSchema,
  lastReadAt: isoTimestampSchema,
  lastReadMessageId: uuidSchema.nullable(),
  unread: z.number().int().min(0),
});
export type ReadReceiptWire = z.infer<typeof readReceiptWireSchema>;

// ---------------------------------------------------------------------------
// Lenses
// ---------------------------------------------------------------------------

/**
 * A lens on the wire.
 *
 * Two fields need a codec and the second one is the interesting one. `node` is a `Node`, so it
 * carries `Date`s. `groupBy` is a discriminated union in the domain and the *expression* on the
 * wire — `state`, `facet:discipline`, `path:2` — which is what the `lens.group_by` column holds
 * and what the design doc writes in its worked example. Sending the union instead would put a
 * second encoding of one value in front of every client, and the string is the form people type.
 * `parseLensGroupBy` / `formatLensGroupBy` in `lens.ts` are the only door between the two.
 *
 * `compiled` is deliberately absent; see the header of `lens.ts`.
 */
export const lensWireSchema = z.object({
  node: nodeWireSchema,
  query: z.string().min(1),
  groupBy: lensGroupByExprSchema.nullable(),
  pinned: z.boolean(),
});
export type LensWire = z.infer<typeof lensWireSchema>;

export function encodeLens(lens: Lens): LensWire {
  return {
    node: encodeNode(lens.node),
    query: lens.query,
    groupBy: lens.groupBy === null ? null : formatLensGroupBy(lens.groupBy),
    pinned: lens.pinned,
  };
}

export function decodeLens(wire: LensWire): Lens {
  return {
    node: decodeNode(wire.node),
    query: wire.query,
    // The refinement on `lensGroupByExprSchema` has already guaranteed this parses. The fallback
    // is for a response that reached a client without validation, and it says "no grouping"
    // rather than throwing halfway through decoding a page of lenses.
    groupBy: wire.groupBy === null ? null : parseLensGroupBy(wire.groupBy),
    pinned: wire.pinned,
  };
}

export const createdLensWireSchema = z.object({
  lens: lensWireSchema,
  /** Always equal to `lens.node.id`; returned so a caller never has to know that. */
  channelId: uuidSchema,
  eventSeq: seqStringSchema,
});
export type CreatedLensWire = z.infer<typeof createdLensWireSchema>;

export const updatedLensWireSchema = z.object({
  lens: lensWireSchema,
  eventSeq: seqStringSchema,
});
export type UpdatedLensWire = z.infer<typeof updatedLensWireSchema>;

export const lensRowWireSchema = lensRowSchema.extend({ node: nodeWireSchema });
export type LensRowWire = z.infer<typeof lensRowWireSchema>;

export const lensEvaluationWireSchema = lensEvaluationSchema.extend({
  lens: lensWireSchema.nullable(),
  rows: z.array(lensRowWireSchema),
});
export type LensEvaluationWire = z.infer<typeof lensEvaluationWireSchema>;

export function encodeLensEvaluation(evaluation: LensEvaluation): LensEvaluationWire {
  return {
    ...evaluation,
    lens: evaluation.lens === null ? null : encodeLens(evaluation.lens),
    rows: evaluation.rows.map((row) => ({ ...row, node: encodeNode(row.node) })),
  };
}

export function decodeLensEvaluation(wire: LensEvaluationWire): LensEvaluation {
  return {
    ...wire,
    lens: wire.lens === null ? null : decodeLens(wire.lens),
    rows: wire.rows.map((row) => ({ ...row, node: decodeNode(row.node) })),
  };
}

// ---------------------------------------------------------------------------
// List envelopes
// ---------------------------------------------------------------------------
// Every list is an object with one named array, never a bare array. A top-level array has
// nowhere to put the cursor, the total, or the next flag that every one of these eventually
// grows, and changing the shape later breaks every client at once.
//
// The paginated ones spread `cursorPageFields` (see `page.ts`); the unpaginated ones are
// unpaginated because their length is bounded by how many things a human made on purpose.

export const messagePageWireSchema = z.object({
  messages: z.array(messageWireSchema),
  ...cursorPageFields,
});
export type MessagePageWire = z.infer<typeof messagePageWireSchema>;

export const decisionPageWireSchema = z.object({
  decisions: z.array(messageWireSchema),
  ...cursorPageFields,
});
export type DecisionPageWire = z.infer<typeof decisionPageWireSchema>;

export const inboundReferencePageWireSchema = z.object({
  references: z.array(inboundReferenceWireSchema),
  ...cursorPageFields,
});
export type InboundReferencePageWire = z.infer<typeof inboundReferencePageWireSchema>;

export const outboundReferenceListWireSchema = z.object({
  references: z.array(outboundReferenceWireSchema),
});

export const digestPageWireSchema = z.object({
  entries: z.array(digestEntryWireSchema),
  /** Whether this node opted in, and therefore whether a client merges the rollup by default. */
  digestDescendants: z.boolean(),
  ...cursorPageFields,
});
export type DigestPageWire = z.infer<typeof digestPageWireSchema>;

export const unreadListWireSchema = z.object({ channels: z.array(channelUnreadWireSchema) });

/**
 * `GET /nodes/:ref/facets`.
 *
 * Every entry is a superset of the authored-row shape this returned before inheritance landed, so
 * a client reading `key`, `value`, and `negated` is unaffected. What changed is the population:
 * the list now also contains values inherited from ancestors, each tagged `origin: 'inherited'`
 * and carrying the ancestor in `source`. A caller that wants only what this node itself asserts
 * filters on `origin !== 'inherited'`.
 */
export const facetListWireSchema = z.object({ facets: z.array(resolvedFacetWireSchema) });
export const edgeListWireSchema = z.object({ edges: z.array(edgeWireSchema) });

/**
 * `GET /lenses`.
 *
 * Unpaginated, and it is on the bounded side of the line `page.ts` draws: a lens is something a
 * person wrote on purpose to name a concern, and a studio that has hundreds of them has a
 * taxonomy problem rather than a pagination problem. The *results* of a lens are paginated, which
 * is the list that actually grows without bound.
 */
export const lensListWireSchema = z.object({ lenses: z.array(lensWireSchema) });
export type LensListWire = z.infer<typeof lensListWireSchema>;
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
