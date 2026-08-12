import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { message, messageReference, node, type Executor, type MessageRow } from '@lattice/db';
import { parseNodeReferences } from '@lattice/vcs';
import {
  EVENT_EXCERPT_MAX_LENGTH,
  MESSAGE_TEXT_FIELDS,
  type DecideMessageInput,
  type DecisionPage,
  type DeleteMessageInput,
  type EditMessageInput,
  type InboundReference,
  type InboundReferencePage,
  type ListChannelMessagesQuery,
  type ListDecisionsQuery,
  type ListInboundReferencesQuery,
  type Message,
  type MessageBody,
  type MessagePage,
  type Node,
  type NodeRef,
  type OutboundReference,
  type PostMessageInput,
  type UndecideMessageInput,
} from '@lattice/schema';
import { authorize, type OperationContext } from './context.js';
import { ForbiddenError, NotFoundError, ValidationError } from './errors.js';
import { appendEvent } from './events.js';
import { resolveNodeRef } from './nodes.js';
import { requireProposal } from './proposal-gate.js';
import { keysetAnchor, pageFetchLimit, pagePosition, toPage } from './pagination.js';

/**
 * Chat: posting, editing, deleting, threading, `#path` references, and pinned Decisions.
 *
 * A channel is a node's channel and nothing else. There is no channel identifier, no channel
 * membership, and no chat structure above a message — `channel.id IS node.id` and the tree is
 * where structure lives. If a conversation needs to be split, it needs a node; that is the
 * product's stance and this file is written so that undoing it would be obvious rather than
 * incremental.
 *
 * Five decisions that are cheaper to state than to re-derive:
 *
 *   C1  THE VERBS. Posting is `post`, on the channel's node. Reading is `read`. Editing and
 *       deleting your own message are also `post` — editing your own sentence is the same act as
 *       saying it, and putting them behind `write` would let a contractor post in a subtree and
 *       then be unable to fix a typo in what they posted, which makes the post/write asymmetry
 *       absurd rather than intentional. Deleting somebody ELSE's message is moderation and is
 *       checked as `admin`. Promoting a message to a Decision is `write`, on the channel's node —
 *       see C3.
 *
 *   C2  EDITING IS THE AUTHOR'S, FULL STOP; DELETING IS THE AUTHOR'S OR AN ADMIN'S. An edit keeps
 *       `author_id` and the message keeps the author's name on it, so an admin editing somebody
 *       else's message would put words in their mouth in a log everyone else treats as a record
 *       of who said what. An admin who disagrees deletes it or replies to it. Deletion is
 *       different because it removes rather than rewrites, and moderation has to be possible.
 *
 *   C3  PROMOTING A DECISION IS `write`, NOT `post`. A Decision is not a thing said, it is the
 *       studio's record of what has been settled: it is pinned, it surfaces in the node's brief,
 *       and an agent orienting on the node reads it as fact. Saying something is `post` and
 *       everyone may do it everywhere; declaring what has been decided about this branch of the
 *       work is the same class of act as changing the node's state, which is `write`. So a
 *       contractor may argue in a channel they have no grant on and may not declare the outcome
 *       there. That is precisely the asymmetry the two verbs exist to express.
 *
 *   C4  A DELETE KEEPS THE BODY. `deleted_at` is the filter every read applies, and it is applied
 *       in exactly one place per query rather than by blanking the row. Destroying the text would
 *       make a thread hanging off a deleted parent unreadable and would erase the argument above
 *       a Decision, which 0005's comment names as part of how the Decision was reached. A soft
 *       delete that also destroys the content is a hard delete with extra steps.
 *
 *   C5  REFERENCES ARE DERIVED, ALWAYS. A client cannot supply them. Every write recomputes the
 *       whole set from the body it is storing, so the rows can never describe a body that is no
 *       longer there. Unresolvable tokens are NOT an error — a mention of a node that does not
 *       exist yet is a normal thing to type — and come back in `unresolvedReferences` so the
 *       composer can render them as plain text and say so in place.
 */

// ---------------------------------------------------------------------------
// Block text
// ---------------------------------------------------------------------------

/**
 * The prose fields a `#path` mention may appear in.
 *
 * A subset of `MESSAGE_TEXT_FIELDS`, which is the *search* registry: `code` and `src` are on that
 * list because people search for a snippet or a filename they pasted, and they are off this one
 * because a `#` in source code is a comment marker, a CSS colour, or a preprocessor directive —
 * never a mention. `parseNodeReferences` already masks fenced blocks and inline code spans inside
 * a text field; this is the same rule applied one level up, to a block whose whole content is
 * code.
 */
const REFERENCE_FIELDS: readonly string[] = ['text', 'alt', 'caption', 'title', 'label'];

/**
 * Flatten a block body to plain text.
 *
 * The JS twin of `jsonb_block_text()` (migration 0005): walk every object at any depth and take
 * the value of a key from a fixed list. It is a twin rather than a shared implementation because
 * one of them has to run inside an IMMUTABLE generated column and the other has to run before the
 * row exists. If the two ever disagree, the SQL is the authority — it is what search reads.
 *
 * `skipCodeBlocks` is the one place they deliberately differ, and only for reference extraction.
 */
function collectBlockText(
  value: unknown,
  fields: readonly string[],
  skipCodeBlocks: boolean,
  out: string[],
): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectBlockText(entry, fields, skipCodeBlocks, out);
    return;
  }
  if (value === null || typeof value !== 'object') return;

  const record = value as Record<string, unknown>;
  if (skipCodeBlocks && record.type === 'code') return;

  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === 'string') {
      if (fields.includes(key)) out.push(entry);
      continue;
    }
    collectBlockText(entry, fields, skipCodeBlocks, out);
  }
}

/** Everything searchable in a body, flattened. Mirrors `jsonb_block_text()`. */
export function messageText(body: MessageBody): string {
  const parts: string[] = [];
  collectBlockText(body, MESSAGE_TEXT_FIELDS, false, parts);
  return parts.join(' ');
}

/**
 * The short plain-text excerpt every message event carries.
 *
 * Never the body. `event.ts` explains why: the NOTIFY envelope is capped at 8000 bytes and
 * carries only a `seq`, and an excerpt is what lets a toast or an agent's changelog say what
 * happened without a second fetch.
 */
export function messageExcerpt(body: MessageBody): string {
  return messageText(body).replace(/\s+/g, ' ').trim().slice(0, EVENT_EXCERPT_MAX_LENGTH);
}

// ---------------------------------------------------------------------------
// References
// ---------------------------------------------------------------------------

export interface ResolvedReference {
  targetNodeId: string;
  targetPath: string;
  targetTitle: string;
  /** The token as typed, `#` and all, trailing punctuation trimmed. */
  refText: string;
  /** True when the typed path only resolved through `path_alias` (§7.3). */
  viaAlias: boolean;
}

export interface ExtractedReferences {
  resolved: ResolvedReference[];
  /** Tokens that parsed as a reference but named no node. Not an error; reported to the caller. */
  unresolved: string[];
}

/**
 * Parse `#path` tokens out of a body and resolve each one to a node.
 *
 * The parser is `parseNodeReferences` from `@lattice/vcs` — the same pure, exhaustively tested
 * one commit ingest uses, and the ONLY one in this repo. It already rejects `#1234` (issue-
 * tracker muscle memory that must not resolve to a node named `1234`), rejects `#Game..UI`
 * outright rather than degrading it to `#Game`, and masks fenced blocks and inline code spans so
 * a `#` in a snippet is never a mention. Writing a second parser here would mean chat and commit
 * linkage disagreeing about what a mention is.
 *
 * `trailerKeys: []` disables the `Lattice: Game.Inventory.UI` trailer form. That form is a commit
 * message convention; in chat, a line beginning "Lattice: " is a sentence, and every word after
 * the colon parses as a plausible one-segment path.
 *
 * Resolution goes through `resolveNodeRef`, so a mention typed against a path that has since
 * moved still lands on the node — and because the row stores the node's ID, a reference survives
 * every later move of its target with no repair.
 */
export async function extractReferences(
  exec: Executor,
  body: MessageBody,
): Promise<ExtractedReferences> {
  const parts: string[] = [];
  collectBlockText(body, REFERENCE_FIELDS, true, parts);
  const parsed = parseNodeReferences(parts.join('\n'), { trailerKeys: [] });

  const resolved: ResolvedReference[] = [];
  const unresolved: string[] = [];
  const seenTargets = new Set<string>();

  for (const reference of parsed) {
    const refText = `#${reference.path}`;
    let target;
    try {
      target = await resolveNodeRef(exec, { path: reference.path });
    } catch (error) {
      if (error instanceof NotFoundError) {
        unresolved.push(refText);
        continue;
      }
      throw error;
    }
    // UNIQUE (message_id, target_node_id): naming the same node three times is one reference, and
    // the first spelling is the one kept. Two different stale paths can resolve to one node.
    if (seenTargets.has(target.node.id)) continue;
    seenTargets.add(target.node.id);
    resolved.push({
      targetNodeId: target.node.id,
      targetPath: target.node.path,
      targetTitle: target.node.title,
      refText,
      viaAlias: target.viaAlias,
    });
  }

  return { resolved, unresolved };
}

interface ReferenceWrite {
  reference: OutboundReference;
  eventSeq: bigint;
}

async function insertReference(
  ctx: OperationContext,
  input: {
    messageId: string;
    sourceChannel: Node;
    target: ResolvedReference;
    excerpt: string;
  },
): Promise<ReferenceWrite> {
  const [row] = await ctx.exec
    .insert(messageReference)
    .values({
      messageId: input.messageId,
      sourceChannelId: input.sourceChannel.id,
      targetNodeId: input.target.targetNodeId,
      refText: input.target.refText,
    })
    .returning();
  if (!row) throw new Error('message_reference insert returned no row');

  // `node_id` is the TARGET, not the source channel. That single choice is the whole mechanism by
  // which a referenced node's channel surfaces the mention live: a subscriber watching the
  // inventory subtree learns that a message in the combat channel named it, with no new fanout
  // rule and no change to `/ws`. Do not "fix" this to the source channel.
  const eventSeq = await appendEvent(ctx.exec, {
    actorId: ctx.principal.id,
    nodeId: input.target.targetNodeId,
    kind: 'reference.created',
    payload: {
      reference_id: row.id,
      message_id: input.messageId,
      source_channel_id: input.sourceChannel.id,
      source_path: input.sourceChannel.path,
      target_node_id: input.target.targetNodeId,
      ref_text: input.target.refText,
      via_alias: input.target.viaAlias,
      author_id: ctx.principal.id,
      excerpt: input.excerpt,
    },
  });

  return {
    reference: {
      reference: {
        id: row.id,
        messageId: row.messageId,
        sourceChannelId: row.sourceChannelId,
        targetNodeId: row.targetNodeId,
        refText: row.refText,
        createdAt: row.createdAt,
      },
      target: {
        id: input.target.targetNodeId,
        path: input.target.targetPath,
        title: input.target.targetTitle,
      },
    },
    eventSeq,
  };
}

/**
 * Bring a message's reference rows into line with its body.
 *
 * On a post this inserts everything. On an edit it is a three-way reconciliation against what is
 * already stored, and the shape of it is the point:
 *
 *   - a target still mentioned keeps its ROW, its id, and its `created_at`, and emits no event.
 *     Re-inserting it would make an unrelated edit look, on the event log and in any UI driven by
 *     it, exactly like a fresh mention — which is how a notification becomes noise;
 *   - a target no longer mentioned has its row deleted and emits `reference.removed`;
 *   - a newly mentioned target is inserted and emits `reference.created`;
 *   - a kept target whose SPELLING changed (a stale path retyped as the current one, both
 *     resolving to the same node) has `ref_text` updated in place and still emits nothing. The
 *     reference did not appear or disappear; only the words did.
 */
async function reconcileReferences(
  ctx: OperationContext,
  input: {
    messageId: string;
    sourceChannel: Node;
    targets: readonly ResolvedReference[];
    excerpt: string;
  },
): Promise<{ references: OutboundReference[]; eventSeqs: bigint[] }> {
  const existing = await ctx.exec
    .select()
    .from(messageReference)
    .where(eq(messageReference.messageId, input.messageId));

  const wanted = new Map(input.targets.map((target) => [target.targetNodeId, target]));
  const eventSeqs: bigint[] = [];
  const kept = new Map<string, OutboundReference>();

  for (const row of existing) {
    const target = wanted.get(row.targetNodeId);
    if (target === undefined) {
      await ctx.exec.delete(messageReference).where(eq(messageReference.id, row.id));
      eventSeqs.push(
        await appendEvent(ctx.exec, {
          actorId: ctx.principal.id,
          nodeId: row.targetNodeId,
          kind: 'reference.removed',
          payload: {
            reference_id: row.id,
            message_id: row.messageId,
            source_channel_id: row.sourceChannelId,
            target_node_id: row.targetNodeId,
          },
        }),
      );
      continue;
    }

    if (row.refText !== target.refText) {
      await ctx.exec
        .update(messageReference)
        .set({ refText: target.refText })
        .where(eq(messageReference.id, row.id));
    }
    kept.set(row.targetNodeId, {
      reference: {
        id: row.id,
        messageId: row.messageId,
        sourceChannelId: row.sourceChannelId,
        targetNodeId: row.targetNodeId,
        refText: target.refText,
        createdAt: row.createdAt,
      },
      target: { id: target.targetNodeId, path: target.targetPath, title: target.targetTitle },
    });
  }

  const references: OutboundReference[] = [];
  // Ordered by the body, not by the table, so the list reads the way the message does.
  for (const target of input.targets) {
    const existingReference = kept.get(target.targetNodeId);
    if (existingReference !== undefined) {
      references.push(existingReference);
      continue;
    }
    const written = await insertReference(ctx, {
      messageId: input.messageId,
      sourceChannel: input.sourceChannel,
      target,
      excerpt: input.excerpt,
    });
    references.push(written.reference);
    eventSeqs.push(written.eventSeq);
  }

  return { references, eventSeqs };
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export function rowToMessage(row: MessageRow): Message {
  return {
    id: row.id,
    channelId: row.channelId,
    authorId: row.authorId,
    class: row.class,
    body: row.body as MessageBody,
    threadTs: row.threadTs,
    revision: row.revision,
    isDecision: row.isDecision,
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt,
    decisionNote: row.decisionNote,
    supersededBy: row.supersededBy,
    createdAt: row.createdAt,
    editedAt: row.editedAt,
    deletedAt: row.deletedAt,
  };
}

async function loadMessage(exec: Executor, id: string): Promise<MessageRow> {
  const [row] = await exec.select().from(message).where(eq(message.id, id)).limit(1);
  if (!row) throw new NotFoundError(`message ${id} not found`, { id });
  return row;
}

/** The node whose channel a message lives in. `channel.id IS node.id`, so this is a node read. */
async function loadChannelNode(exec: Executor, channelId: string): Promise<Node> {
  return (await resolveNodeRef(exec, { id: channelId })).node;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface PostedMessage {
  message: Message;
  references: OutboundReference[];
  unresolvedReferences: string[];
  eventSeq: bigint;
}

export async function postMessage(
  ctx: OperationContext,
  input: PostMessageInput,
): Promise<PostedMessage> {
  const channelNode = (await resolveNodeRef(ctx.exec, input.channel)).node;
  authorize(ctx, 'post', channelNode);

  if (input.threadTs !== undefined) {
    const parent = await loadMessage(ctx.exec, input.threadTs);
    if (parent.channelId !== channelNode.id) {
      throw new ValidationError(
        `message ${input.threadTs} is in a different channel; a reply belongs to the thread it hangs under`,
        { threadTs: input.threadTs, channelId: channelNode.id },
      );
    }
    if (parent.threadTs !== null) {
      // M2 in `@lattice/schema`'s message.ts: a thread is one level deep, deliberately. A tree of
      // replies is how a conversation stops being readable in order, and the node hierarchy is
      // already the place where structure lives.
      throw new ValidationError(
        `message ${input.threadTs} is itself a reply; threads are one level deep (reply to its parent instead)`,
        { threadTs: input.threadTs, parentThreadTs: parent.threadTs },
      );
    }
    if (parent.deletedAt !== null) {
      throw new ValidationError(`message ${input.threadTs} has been deleted`, {
        threadTs: input.threadTs,
      });
    }
  }

  const [row] = await ctx.exec
    .insert(message)
    .values({
      channelId: channelNode.id,
      authorId: ctx.principal.id,
      // `class` is not an input. A caller may only post `user`; `system` is how the service
      // narrates itself into a channel, and a client able to forge one could make the log lie.
      class: 'user',
      body: input.body,
      ...(input.threadTs === undefined ? {} : { threadTs: input.threadTs }),
    })
    .returning();
  if (!row) throw new Error('message insert returned no row');

  const posted = rowToMessage(row);
  const excerpt = messageExcerpt(posted.body);
  const { resolved, unresolved } = await extractReferences(ctx.exec, posted.body);

  const eventSeq = await appendEvent(ctx.exec, {
    actorId: ctx.principal.id,
    nodeId: channelNode.id,
    kind: 'message.posted',
    payload: {
      message_id: posted.id,
      channel_id: channelNode.id,
      author_id: posted.authorId,
      class: posted.class,
      thread_ts: posted.threadTs,
      excerpt,
      reference_count: resolved.length,
    },
  });

  const references: OutboundReference[] = [];
  for (const target of resolved) {
    const written = await insertReference(ctx, {
      messageId: posted.id,
      sourceChannel: channelNode,
      target,
      excerpt,
    });
    references.push(written.reference);
  }

  return { message: posted, references, unresolvedReferences: unresolved, eventSeq };
}

export interface EditedMessage {
  message: Message;
  references: OutboundReference[];
  unresolvedReferences: string[];
  /** The edit itself, then one per reference added or removed. */
  eventSeqs: bigint[];
}

export async function editMessage(
  ctx: OperationContext,
  input: EditMessageInput,
): Promise<EditedMessage> {
  const existing = await loadMessage(ctx.exec, input.id);
  const channelNode = await loadChannelNode(ctx.exec, existing.channelId);
  authorize(ctx, 'post', channelNode);

  if (existing.authorId !== ctx.principal.id) {
    // C2. Not an authorizer decision, because it is not about power: no role edits somebody
    // else's words, including an admin's.
    throw new ForbiddenError(
      `message ${input.id} was written by somebody else; only its author may edit it (an admin may delete it)`,
      { action: 'post', principalId: ctx.principal.id, messageId: input.id },
    );
  }
  if (existing.deletedAt !== null) {
    throw new ValidationError(`message ${input.id} has been deleted`, { id: input.id });
  }

  const [row] = await ctx.exec
    .update(message)
    .set({ body: input.body, revision: existing.revision + 1, editedAt: sql`now()` })
    .where(eq(message.id, input.id))
    .returning();
  if (!row) throw new Error('message update returned no row');

  const edited = rowToMessage(row);
  const excerpt = messageExcerpt(edited.body);
  const { resolved, unresolved } = await extractReferences(ctx.exec, edited.body);

  const editSeq = await appendEvent(ctx.exec, {
    actorId: ctx.principal.id,
    nodeId: channelNode.id,
    kind: 'message.edited',
    payload: {
      message_id: edited.id,
      channel_id: channelNode.id,
      author_id: edited.authorId,
      revision: edited.revision,
      excerpt,
      reference_count: resolved.length,
      // A pinned Decision's excerpt is cut from this body, so an edit to one changes what the
      // brief and the Decisions strip say. Without this the client cannot tell which edits
      // matter to that list.
      is_decision: edited.isDecision,
      // A target that is still mentioned gets no reference event — nothing appeared or
      // disappeared — but the words the referenced node displays did change.
      reference_targets: resolved.map((target) => target.targetNodeId),
    },
  });

  const { references, eventSeqs } = await reconcileReferences(ctx, {
    messageId: edited.id,
    sourceChannel: channelNode,
    targets: resolved,
    excerpt,
  });

  return {
    message: edited,
    references,
    unresolvedReferences: unresolved,
    eventSeqs: [editSeq, ...eventSeqs],
  };
}

export async function deleteMessage(
  ctx: OperationContext,
  input: DeleteMessageInput,
): Promise<{ message: Message; eventSeq: bigint }> {
  const existing = await loadMessage(ctx.exec, input.id);
  const channelNode = await loadChannelNode(ctx.exec, existing.channelId);
  authorize(ctx, 'post', channelNode);

  if (existing.authorId !== ctx.principal.id) {
    // Moderation. Routed through the seam as `admin` rather than compared against
    // `principal.role` here, so there stays exactly one place that decides what a role may do.
    authorize(ctx, 'admin', null);

    // The gate (§8.5), and only on this branch. An agent deleting its OWN message is tidying up
    // after itself; an agent removing a sentence somebody else said is editing the record of a
    // conversation, which is exactly the class of act §8.5 exists for. Reachable only for an
    // agent that is also an admin — the `authorize` above sees to that — which is rare and
    // precisely the case where the gate earns its keep.
    requireProposal(ctx, {
      operation: 'deleteMessage',
      params: { id: existing.id },
      target: channelNode,
    });
  }

  if (existing.deletedAt !== null) {
    // Refused rather than quietly re-answered, for the same reason `removeFacet` refuses to
    // remove a facet that is not there: a second `message.deleted` in the log for one deletion
    // would be a lie about what happened, and there is no earlier `eventSeq` to hand back
    // instead. The caller's retry gets a message that says the state is already what it wanted.
    throw new ValidationError(`message ${input.id} has already been deleted`, {
      id: input.id,
      deletedAt: existing.deletedAt.toISOString(),
    });
  }

  // C4: the body survives. `deleted_at` is what every read filters on.
  const [row] = await ctx.exec
    .update(message)
    .set({ deletedAt: sql`now()` })
    .where(eq(message.id, input.id))
    .returning();
  if (!row) throw new Error('message delete returned no row');

  // The reference ROWS stay — see C4; `deleted_at` is the filter and `listInboundReferences`
  // already applies it — but the mention has stopped being visible on the node it named, and
  // this event's `node_id` is the source channel, so nothing else would tell that node.
  const targets = await ctx.exec
    .select({ targetNodeId: messageReference.targetNodeId })
    .from(messageReference)
    .where(eq(messageReference.messageId, row.id));

  const eventSeq = await appendEvent(ctx.exec, {
    actorId: ctx.principal.id,
    nodeId: channelNode.id,
    kind: 'message.deleted',
    payload: {
      message_id: row.id,
      channel_id: channelNode.id,
      author_id: row.authorId,
      deleted_by: ctx.principal.id,
      was_decision: row.isDecision,
      reference_targets: targets.map((target) => target.targetNodeId),
    },
  });

  return { message: rowToMessage(row), eventSeq };
}

/**
 * Post a `system` message: the service narrating itself into a channel.
 *
 * NOT authorized, and that is the point — this is not the caller speaking, it is Lattice saying
 * that something happened. The caller's own authorization has already been decided by whatever
 * operation is narrating; making the announcement depend on the caller's `post` verb would mean a
 * token scoped to `['write']` could perform a gated operation and produce no visible record of it,
 * which is the one thing an announcement exists to prevent.
 *
 * `authorId` is the principal the announcement is ABOUT — the agent that proposed something — so
 * the channel reads "inv-pm asked to archive this" with the agent's name on it. `class = 'system'`
 * is what distinguishes it from something the agent said (0006 G4 explains why this is not a new
 * message class).
 *
 * No `#path` reference extraction: a system message describes an operation, and its paths are
 * rendered text rather than mentions somebody chose to make.
 */
export async function postSystemMessage(
  exec: Executor,
  input: { channelId: string; authorId: string; body: MessageBody },
): Promise<{ message: Message; eventSeq: bigint }> {
  const [row] = await exec
    .insert(message)
    .values({
      channelId: input.channelId,
      authorId: input.authorId,
      class: 'system',
      body: input.body,
    })
    .returning();
  if (!row) throw new Error('system message insert returned no row');

  const posted = rowToMessage(row);
  const eventSeq = await appendEvent(exec, {
    actorId: input.authorId,
    nodeId: input.channelId,
    kind: 'message.posted',
    payload: {
      message_id: posted.id,
      channel_id: posted.channelId,
      author_id: posted.authorId,
      class: posted.class,
      thread_ts: null,
      excerpt: messageExcerpt(posted.body),
      reference_count: 0,
    },
  });

  return { message: posted, eventSeq };
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

export interface DecidedMessage {
  message: Message;
  /** The decision this one replaced, already carrying its `supersededBy`. */
  superseded: Message | null;
  eventSeq: bigint;
}

export async function decideMessage(
  ctx: OperationContext,
  input: DecideMessageInput,
): Promise<DecidedMessage> {
  const existing = await loadMessage(ctx.exec, input.id);
  const channelNode = await loadChannelNode(ctx.exec, existing.channelId);
  // C3. `write`, not `post`: this records what the studio has settled about this branch of the
  // work, and it is read as fact by everything that reads the node's brief.
  authorize(ctx, 'write', channelNode);

  if (existing.deletedAt !== null) {
    throw new ValidationError(`message ${input.id} has been deleted`, { id: input.id });
  }

  let superseded: Message | null = null;
  if (input.supersedes !== undefined) {
    if (input.supersedes === input.id) {
      throw new ValidationError('a decision cannot supersede itself', { id: input.id });
    }
    const older = await loadMessage(ctx.exec, input.supersedes);
    if (older.channelId !== existing.channelId) {
      throw new ValidationError(
        `message ${input.supersedes} is a decision in a different channel; a decision supersedes one on the same node`,
        { supersedes: input.supersedes, channelId: existing.channelId },
      );
    }
    if (!older.isDecision) {
      throw new ValidationError(`message ${input.supersedes} is not a decision`, {
        supersedes: input.supersedes,
      });
    }
    const [row] = await ctx.exec
      .update(message)
      .set({ supersededBy: input.id })
      .where(eq(message.id, input.supersedes))
      .returning();
    superseded = row === undefined ? null : rowToMessage(row);
  }

  const [row] = await ctx.exec
    .update(message)
    .set({
      isDecision: true,
      decidedBy: ctx.principal.id,
      decidedAt: sql`now()`,
      decisionNote: input.note ?? null,
    })
    .where(eq(message.id, input.id))
    .returning();
  if (!row) throw new Error('decide update returned no row');

  const decided = rowToMessage(row);
  const eventSeq = await appendEvent(ctx.exec, {
    actorId: ctx.principal.id,
    nodeId: channelNode.id,
    kind: 'message.decided',
    payload: {
      message_id: decided.id,
      channel_id: channelNode.id,
      decided_by: ctx.principal.id,
      note: decided.decisionNote,
      supersedes: input.supersedes ?? null,
      excerpt: messageExcerpt(decided.body),
    },
  });

  return { message: decided, superseded, eventSeq };
}

export async function undecideMessage(
  ctx: OperationContext,
  input: UndecideMessageInput,
): Promise<DecidedMessage> {
  const existing = await loadMessage(ctx.exec, input.id);
  const channelNode = await loadChannelNode(ctx.exec, existing.channelId);
  authorize(ctx, 'write', channelNode);

  if (!existing.isDecision) {
    throw new ValidationError(`message ${input.id} is not a decision`, { id: input.id });
  }

  // Demoting a decision un-supersedes whatever it replaced. Leaving the older row marked
  // superseded by a message that is no longer a decision would make the decision list claim that
  // nothing holds, which is worse than either state on its own.
  await ctx.exec
    .update(message)
    .set({ supersededBy: null })
    .where(eq(message.supersededBy, input.id));

  const [row] = await ctx.exec
    .update(message)
    .set({ isDecision: false, decidedBy: null, decidedAt: null, decisionNote: null })
    .where(eq(message.id, input.id))
    .returning();
  if (!row) throw new Error('undecide update returned no row');

  const demoted = rowToMessage(row);
  const eventSeq = await appendEvent(ctx.exec, {
    actorId: ctx.principal.id,
    nodeId: channelNode.id,
    kind: 'message.undecided',
    payload: {
      message_id: demoted.id,
      channel_id: channelNode.id,
      decided_by: ctx.principal.id,
      note: null,
      supersedes: null,
      excerpt: messageExcerpt(demoted.body),
    },
  });

  return { message: demoted, superseded: null, eventSeq };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function getMessage(ctx: OperationContext, id: string): Promise<Message> {
  const row = await loadMessage(ctx.exec, id);
  authorize(ctx, 'read', await loadChannelNode(ctx.exec, row.channelId));
  return rowToMessage(row);
}

/**
 * One channel's messages, newest-first by default.
 *
 * `threadTs` omitted returns the channel's TOP LEVEL — messages with no `thread_ts` — not
 * everything flattened. A reply read out of its thread is a reply out of context, and a client
 * that wants a thread asks for it by its root.
 */
export async function listChannelMessages(
  ctx: OperationContext,
  ref: NodeRef,
  query: ListChannelMessagesQuery,
): Promise<MessagePage> {
  const channelNode = (await resolveNodeRef(ctx.exec, ref)).node;
  authorize(ctx, 'read', channelNode);

  const conditions = [eq(message.channelId, channelNode.id)];
  conditions.push(
    query.threadTs === undefined ? isNull(message.threadTs) : eq(message.threadTs, query.threadTs),
  );
  if (!query.includeDeleted) conditions.push(isNull(message.deletedAt));

  const newest = query.order === 'newest';
  const position = pagePosition(query.cursor);
  if (position !== null) {
    const anchor = keysetAnchor('message', 'created_at', position);
    conditions.push(
      newest
        ? sql`(${message.createdAt}, ${message.id}) < ${anchor}`
        : sql`(${message.createdAt}, ${message.id}) > ${anchor}`,
    );
  }

  const rows = await ctx.exec
    .select()
    .from(message)
    .where(and(...conditions))
    .orderBy(
      newest ? desc(message.createdAt) : asc(message.createdAt),
      newest ? desc(message.id) : asc(message.id),
    )
    .limit(pageFetchLimit(query.limit));

  const page = toPage(rows.map(rowToMessage), query.limit, (row) => ({
    at: row.createdAt,
    id: row.id,
  }));
  return { messages: page.items, nextCursor: page.nextCursor, hasMore: page.hasMore };
}

/**
 * A node's pinned Decisions, newest decision first.
 *
 * Superseded ones are excluded by default because the question this answers is "what holds now".
 * `includeDescendants` rolls up the decisions made anywhere beneath the node, which is the read
 * that makes a decision on a leaf visible from the area it belongs to without any copying.
 */
export async function listDecisions(
  ctx: OperationContext,
  ref: NodeRef,
  query: ListDecisionsQuery,
): Promise<DecisionPage> {
  const target = (await resolveNodeRef(ctx.exec, ref)).node;
  authorize(ctx, 'read', target);

  const conditions = [
    eq(message.isDecision, true),
    isNull(message.deletedAt),
    query.includeDescendants
      ? sql`${message.channelId} IN (SELECT d.id FROM node d WHERE d.path <@ ${target.path}::ltree)`
      : eq(message.channelId, target.id),
  ];
  if (!query.includeSuperseded) conditions.push(isNull(message.supersededBy));

  const position = pagePosition(query.cursor);
  if (position !== null) {
    conditions.push(
      sql`(${message.decidedAt}, ${message.id}) < ${keysetAnchor('message', 'decided_at', position)}`,
    );
  }

  const rows = await ctx.exec
    .select()
    .from(message)
    .where(and(...conditions))
    .orderBy(desc(message.decidedAt), desc(message.id))
    .limit(pageFetchLimit(query.limit));

  const page = toPage(rows.map(rowToMessage), query.limit, (row) => ({
    // `decided_at` is non-null on every row here: the query filters `is_decision`, and nothing
    // sets one without the other. The fallback keeps a cursor mintable if somebody writes SQL
    // directly rather than making the page silently unresumable.
    at: row.decidedAt ?? row.createdAt,
    id: row.id,
  }));
  return { decisions: page.items, nextCursor: page.nextCursor, hasMore: page.hasMore };
}

/**
 * The mentions pointing AT a node, from anywhere in the tree.
 *
 * This is the other half of "a reference is bidirectional", and it is what makes a `#path` in a
 * combat channel visible from the inventory node it named. Deleted messages are excluded: a
 * mention whose sentence is gone is not a mention.
 */
export async function listInboundReferences(
  ctx: OperationContext,
  ref: NodeRef,
  query: ListInboundReferencesQuery,
): Promise<InboundReferencePage> {
  const target = (await resolveNodeRef(ctx.exec, ref)).node;
  authorize(ctx, 'read', target);

  const conditions = [
    query.includeDescendants
      ? sql`${messageReference.targetNodeId} IN (SELECT d.id FROM node d WHERE d.path <@ ${target.path}::ltree)`
      : eq(messageReference.targetNodeId, target.id),
    isNull(message.deletedAt),
  ];

  const position = pagePosition(query.cursor);
  if (position !== null) {
    conditions.push(
      sql`(${messageReference.createdAt}, ${messageReference.id}) < ${keysetAnchor('message_reference', 'created_at', position)}`,
    );
  }

  const rows = await ctx.exec
    .select({
      reference: messageReference,
      message,
      source: { id: node.id, path: node.path, title: node.title },
    })
    .from(messageReference)
    .innerJoin(message, eq(message.id, messageReference.messageId))
    .innerJoin(node, eq(node.id, messageReference.sourceChannelId))
    .where(and(...conditions))
    .orderBy(desc(messageReference.createdAt), desc(messageReference.id))
    .limit(pageFetchLimit(query.limit));

  const inbound: InboundReference[] = rows.map((row) => ({
    reference: {
      id: row.reference.id,
      messageId: row.reference.messageId,
      sourceChannelId: row.reference.sourceChannelId,
      targetNodeId: row.reference.targetNodeId,
      refText: row.reference.refText,
      createdAt: row.reference.createdAt,
    },
    message: rowToMessage(row.message),
    source: row.source,
  }));

  const page = toPage(inbound, query.limit, (entry) => ({
    at: entry.reference.createdAt,
    id: entry.reference.id,
  }));
  return { references: page.items, nextCursor: page.nextCursor, hasMore: page.hasMore };
}

/** The mentions made BY one message. Unpaginated: a body is capped at 200 blocks. */
export async function listOutboundReferences(
  ctx: OperationContext,
  messageId: string,
): Promise<OutboundReference[]> {
  const row = await loadMessage(ctx.exec, messageId);
  authorize(ctx, 'read', await loadChannelNode(ctx.exec, row.channelId));

  const rows = await ctx.exec
    .select({
      reference: messageReference,
      target: { id: node.id, path: node.path, title: node.title },
    })
    .from(messageReference)
    .innerJoin(node, eq(node.id, messageReference.targetNodeId))
    .where(eq(messageReference.messageId, messageId))
    .orderBy(asc(messageReference.createdAt), asc(messageReference.id));

  return rows.map((entry) => ({
    reference: {
      id: entry.reference.id,
      messageId: entry.reference.messageId,
      sourceChannelId: entry.reference.sourceChannelId,
      targetNodeId: entry.reference.targetNodeId,
      refText: entry.reference.refText,
      createdAt: entry.reference.createdAt,
    },
    target: entry.target,
  }));
}
