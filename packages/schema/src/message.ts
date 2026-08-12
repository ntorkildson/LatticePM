import { z } from 'zod';
import { nodeRefSchema, pathSchema, queryFlagSchema, uuidSchema } from './primitives.js';
import { cursorPageFields, pageOrderSchema, pageQueryFields } from './page.js';

/**
 * Chat: messages, threads, decisions, `#path` references, digests, and read state.
 *
 * The table this describes has existed since 0001 and nothing has written to it. That is the
 * useful constraint on this file: the shape was reserved by someone who was not building chat,
 * so every field here has to be justified against a column that already exists rather than
 * invented alongside one. Where the reserved shape was right — a block body, a thread pointer,
 * the decision fields, a soft delete — this file is a mirror. Where it was missing something —
 * references, read cursors, the digest opt-in — 0005 added the table and this file describes it.
 *
 * Four things are worth saying before the shapes, because each one is a decision somebody will
 * otherwise try to undo:
 *
 *   M1  A BODY IS BLOCKS, NEVER RENDERED MARKDOWN. `message.body` is a jsonb array and 0001's
 *       comment is explicit about it. Storing HTML would make the search extractor a parser and
 *       every future renderer a sanitiser; storing markdown source would make "what did this
 *       message link to" a regex. Blocks are the form where a `#path` mention is data.
 *
 *   M2  A THREAD IS ONE LEVEL DEEP. `thread_ts` points at the message a reply hangs under, and a
 *       reply may not itself be replied to. This is not a limitation being deferred: a tree of
 *       replies is how a conversation stops being readable in order, and the node hierarchy is
 *       already the place where structure lives. If a thread needs sub-structure it needs a node.
 *
 *   M3  A DECISION IS A MESSAGE, PROMOTED. There is no separate decision table and there must not
 *       be one: the whole point is that the decision is the thing somebody actually said, in the
 *       place they said it, with the argument still above it. `is_decision`, `decided_by`,
 *       `decided_at`, `decision_note`, and `superseded_by` were all reserved in 0001, and
 *       `packages/core/src/brief.ts` surfaces them from exactly there.
 *
 *   M4  A REFERENCE IS BIDIRECTIONAL. `#Game.Inventory.UI` in a message about combat makes that
 *       message visible from the inventory node, and makes the inventory node visible from the
 *       message. One row serves both directions and 0005 indexes it both ways.
 */

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

/**
 * The keys `jsonb_block_text()` collects, mirrored from migration 0005.
 *
 * This is the registry the SQL function's comment calls "the registered text-bearing fields",
 * restated where a client can read it — a composer that puts its text under a key not on this
 * list produces a message nobody can find, and that failure is silent. The SQL is the authority;
 * this constant exists so a block-type author has somewhere to look that is not a migration.
 *
 * `src` is on the list because a code block carries its source there (it is the shape 0001's own
 * test fixture uses) and therefore an image's address lands in the index too. That is acceptable
 * noise — people do search for a filename they pasted. A block TYPE NAME is not acceptable, and
 * excluding those is what the narrowing in 0005 was actually about.
 */
export const MESSAGE_TEXT_FIELDS = [
  'text',
  'code',
  'src',
  'alt',
  'caption',
  'title',
  'label',
] as const;
export type MessageTextField = (typeof MESSAGE_TEXT_FIELDS)[number];

/**
 * One block.
 *
 * Deliberately open: `type` is required and a string, everything else passes through. The block
 * vocabulary belongs to whatever composes and renders messages, and a schema package that had to
 * be edited to add a callout block would be a schema package that gated the renderer. The
 * database agrees — the column is jsonb with no shape constraint — so validating harder here
 * would only mean rejecting a body Postgres would have stored.
 */
export const messageBlockSchema = z.object({ type: z.string().min(1) }).catchall(z.unknown());
export type MessageBlock = z.infer<typeof messageBlockSchema>;

export const MESSAGE_MAX_BLOCKS = 200;

/**
 * A body: at least one block.
 *
 * The floor is what makes "post an empty message" a validation error rather than a row nobody can
 * see. The ceiling is a bound on a single write, not an opinion about length; a document that
 * needs more than two hundred blocks is a node's `body`, which is text and unbounded.
 */
export const messageBodySchema = z.array(messageBlockSchema).min(1).max(MESSAGE_MAX_BLOCKS);
export type MessageBody = z.infer<typeof messageBodySchema>;

export const MESSAGE_CLASSES = ['user', 'system'] as const;
export const messageClassSchema = z.enum(MESSAGE_CLASSES);
export type MessageClass = z.infer<typeof messageClassSchema>;

// ---------------------------------------------------------------------------
// The message
// ---------------------------------------------------------------------------

export const messageSchema = z.object({
  id: uuidSchema,
  /** `channel.id`, which IS the node's id. There is no separate channel identifier (§1). */
  channelId: uuidSchema,
  authorId: uuidSchema,
  /** `system` messages are written by the service, never accepted from a caller. */
  class: messageClassSchema,
  body: messageBodySchema,
  /** The message this replies to, or null for a top-level message. One level only (M2). */
  threadTs: uuidSchema.nullable(),
  /** 0 for a message never edited; incremented per edit, so a client can detect a stale copy. */
  revision: z.number().int().min(0),
  isDecision: z.boolean(),
  decidedBy: uuidSchema.nullable(),
  decidedAt: z.date().nullable(),
  decisionNote: z.string().nullable(),
  /** Set on a decision that a later decision replaces. Points at the replacement. */
  supersededBy: uuidSchema.nullable(),
  createdAt: z.date(),
  editedAt: z.date().nullable(),
  /**
   * Soft delete. The row stays because `thread_ts` and `superseded_by` point at it and because a
   * deleted message that was a decision is part of how a decision was reached. A client renders a
   * tombstone; `body` is what the service chose to leave in it.
   */
  deletedAt: z.date().nullable(),
});
export type Message = z.infer<typeof messageSchema>;

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * Post a message.
 *
 * No `class`: a caller may only post `user` messages. System messages are how the service
 * narrates itself into a channel, and a client able to forge one could make the log lie.
 *
 * References are NOT an input. `#path` tokens are extracted from the body by
 * `parseReferences()` and resolved by `resolveNodeRef()`, both of which already exist — a client
 * that could supply the reference list separately from the text could make the two disagree.
 */
export const postMessageInputSchema = z.object({
  channel: nodeRefSchema,
  body: messageBodySchema,
  /** The message being replied to. Must be a top-level message in the same channel (M2). */
  threadTs: uuidSchema.optional(),
});
export type PostMessageInput = z.infer<typeof postMessageInputSchema>;

/** Edit replaces the whole body. A block-level patch would be a merge protocol nobody asked for. */
export const editMessageInputSchema = z.object({
  id: uuidSchema,
  body: messageBodySchema,
});
export type EditMessageInput = z.infer<typeof editMessageInputSchema>;

export const deleteMessageInputSchema = z.object({ id: uuidSchema });
export type DeleteMessageInput = z.infer<typeof deleteMessageInputSchema>;

/**
 * Promote a message to a pinned Decision.
 *
 * `supersedes` is what makes a decision list readable a year later: recording that this decision
 * replaces that one marks the older row's `superseded_by`, so the list can show what holds now
 * without deleting the history of how it got there.
 */
export const decideMessageInputSchema = z.object({
  id: uuidSchema,
  /** Why this is the decision. Rendered beside the message in the node's brief. */
  note: z.string().max(2000).optional(),
  /** A decision in the same node that this one replaces. */
  supersedes: uuidSchema.optional(),
});
export type DecideMessageInput = z.infer<typeof decideMessageInputSchema>;

/** Demote. Clears the decision fields; the message itself is untouched. */
export const undecideMessageInputSchema = z.object({ id: uuidSchema });
export type UndecideMessageInput = z.infer<typeof undecideMessageInputSchema>;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * A channel's messages, paginated.
 *
 * The first paginated list in this API. See `page.ts` for why the cursor is a keyset and not an
 * offset — chat is the exact case an offset gets wrong.
 *
 * `threadTs` omitted returns the channel's top level: messages with no `thread_ts`. Supplying it
 * returns that thread's replies. There is deliberately no "everything, flattened" mode; a reply
 * read out of its thread is a reply out of context.
 */
export const listChannelMessagesQuerySchema = z.object({
  ...pageQueryFields,
  order: pageOrderSchema.default('newest'),
  threadTs: uuidSchema.optional(),
  /** Tombstones. Off by default; a client that renders them asks for them. */
  includeDeleted: queryFlagSchema.default(false),
});
export type ListChannelMessagesQuery = z.infer<typeof listChannelMessagesQuerySchema>;

/**
 * A node's decisions.
 *
 * Superseded decisions are excluded by default because the question this answers is "what holds
 * now". `includeSuperseded` is for the reader asking how it got here.
 */
export const listDecisionsQuerySchema = z.object({
  ...pageQueryFields,
  /** Roll up decisions from every channel beneath this node as well as its own. */
  includeDescendants: queryFlagSchema.default(false),
  includeSuperseded: queryFlagSchema.default(false),
});
export type ListDecisionsQuery = z.infer<typeof listDecisionsQuerySchema>;

// ---------------------------------------------------------------------------
// References
// ---------------------------------------------------------------------------

export const messageReferenceSchema = z.object({
  id: uuidSchema,
  messageId: uuidSchema,
  /** The channel the message was posted in — i.e. the node doing the referring. */
  sourceChannelId: uuidSchema,
  targetNodeId: uuidSchema,
  /** The token exactly as typed, `#` and all, so a since-renamed target still reads honestly. */
  refText: z.string().min(1),
  createdAt: z.date(),
});
export type MessageReference = z.infer<typeof messageReferenceSchema>;

/** Just enough of a node to render a link without a second request. */
export const referencedNodeSchema = z.object({
  id: uuidSchema,
  path: pathSchema,
  title: z.string(),
});
export type ReferencedNode = z.infer<typeof referencedNodeSchema>;

/**
 * A mention pointing AT this node, hydrated.
 *
 * The message travels with the reference because the only useful rendering of "what has been
 * said about this node elsewhere" is the sentence somebody wrote, and fetching each one
 * separately would be one request per mention.
 */
export const inboundReferenceSchema = z.object({
  reference: messageReferenceSchema,
  message: messageSchema,
  /** The node whose channel the message was posted in. */
  source: referencedNodeSchema,
});
export type InboundReference = z.infer<typeof inboundReferenceSchema>;

/** A mention made BY one message. The message is already in hand, so only the target is hydrated. */
export const outboundReferenceSchema = z.object({
  reference: messageReferenceSchema,
  target: referencedNodeSchema,
});
export type OutboundReference = z.infer<typeof outboundReferenceSchema>;

export const listInboundReferencesQuerySchema = z.object({
  ...pageQueryFields,
  /** Include mentions of any node beneath this one, not only of this node. */
  includeDescendants: queryFlagSchema.default(false),
});
export type ListInboundReferencesQuery = z.infer<typeof listInboundReferencesQuerySchema>;

// ---------------------------------------------------------------------------
// The descendant digest
// ---------------------------------------------------------------------------

/**
 * Channel settings. One flag today; the table it sits on is where the next one goes.
 *
 * The digest is OPT-IN per node. A parent that mirrors everything said anywhere beneath it is a
 * channel nobody reads, and once nobody reads it the mention that mattered is lost with it.
 */
export const channelSettingsSchema = z.object({
  /** == the node's id. */
  channelId: uuidSchema,
  digestDescendants: z.boolean(),
  createdAt: z.date(),
});
export type ChannelSettings = z.infer<typeof channelSettingsSchema>;

export const setChannelDigestInputSchema = z.object({
  node: nodeRefSchema,
  digestDescendants: z.boolean(),
});
export type SetChannelDigestInput = z.infer<typeof setChannelDigestInputSchema>;

/**
 * One message in a digest, with the channel it came from.
 *
 * The path is what makes a digest legible: the same sentence means different things under
 * `Game.Audio` and under `Ops.Release`, and a reader scanning a rollup is orienting by where
 * before they read what.
 */
export const digestEntrySchema = z.object({
  message: messageSchema,
  channel: referencedNodeSchema,
});
export type DigestEntry = z.infer<typeof digestEntrySchema>;

/**
 * The digest query.
 *
 * It is a normal endpoint whether or not the node has opted in: the flag governs whether a
 * client MERGES the rollup into the channel view by default, not whether the rollup can be asked
 * for. "Show me what happened under here" is a reasonable question about any branch.
 */
export const channelDigestQuerySchema = z.object({
  ...pageQueryFields,
  /** Exclude this node's own channel and report only what is beneath it. */
  descendantsOnly: queryFlagSchema.default(false),
  includeDeleted: queryFlagSchema.default(false),
});
export type ChannelDigestQuery = z.infer<typeof channelDigestQuerySchema>;

// ---------------------------------------------------------------------------
// Read state
// ---------------------------------------------------------------------------

/**
 * Mark a channel read.
 *
 * `messageId` omitted means "everything currently in this channel", which is what closing a
 * channel view means. Supplying it marks up to that message and no further, which is what a
 * client that only scrolled part-way should send — marking past what somebody actually saw is
 * how an unread badge stops being trusted.
 */
export const markChannelReadInputSchema = z.object({
  channel: nodeRefSchema,
  messageId: uuidSchema.optional(),
});
export type MarkChannelReadInput = z.infer<typeof markChannelReadInputSchema>;

export const channelUnreadSchema = z.object({
  channelId: uuidSchema,
  path: pathSchema,
  title: z.string(),
  /** Null when this principal has never read the channel: everything in it is unread. */
  lastReadAt: z.date().nullable(),
  lastReadMessageId: uuidSchema.nullable(),
  unread: z.number().int().min(0),
  /** Null for a channel with no messages at all. Drives "quiet since" in a sidebar. */
  lastMessageAt: z.date().nullable(),
});
export type ChannelUnread = z.infer<typeof channelUnreadSchema>;

/**
 * Unread counts across channels.
 *
 * Unpaginated and capped, unlike the message lists: the answer is one row per channel with
 * anything unread, which is bounded by how many conversations a person is behind on. A studio
 * where that number needs a cursor has a problem this endpoint cannot solve.
 */
export const listUnreadQuerySchema = z.object({
  /** Restrict to one subtree. Omit for everywhere. */
  under: pathSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export type ListUnreadQuery = z.infer<typeof listUnreadQuerySchema>;

// ---------------------------------------------------------------------------
// Page envelopes (domain side)
// ---------------------------------------------------------------------------
// The wire forms live in `wire.ts` with the rest of the codecs. These are the same envelopes
// with `Date` still a `Date`, which is what `packages/core` returns and what the SDK hands back.

export const messagePageSchema = z.object({
  messages: z.array(messageSchema),
  ...cursorPageFields,
});
export type MessagePage = z.infer<typeof messagePageSchema>;

export const decisionPageSchema = z.object({
  decisions: z.array(messageSchema),
  ...cursorPageFields,
});
export type DecisionPage = z.infer<typeof decisionPageSchema>;

export const inboundReferencePageSchema = z.object({
  references: z.array(inboundReferenceSchema),
  ...cursorPageFields,
});
export type InboundReferencePage = z.infer<typeof inboundReferencePageSchema>;

export const digestPageSchema = z.object({
  entries: z.array(digestEntrySchema),
  /**
   * Whether this node opted in.
   *
   * The digest answers for any branch — "show me what happened under here" is a reasonable
   * question about any of them — so the flag cannot be inferred from the presence of entries.
   * It travels with the page because the flag is exactly what tells a client whether to MERGE
   * the rollup into the channel view by default, and asking for it separately would be a second
   * request to render one pane.
   */
  digestDescendants: z.boolean(),
  ...cursorPageFields,
});
export type DigestPage = z.infer<typeof digestPageSchema>;
