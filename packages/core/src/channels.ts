import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { channel, message, node } from '@lattice/db';
import type {
  ChannelDigestQuery,
  ChannelSettings,
  ChannelUnread,
  DigestEntry,
  DigestPage,
  ListUnreadQuery,
  MarkChannelReadInput,
  NodeRef,
  SetChannelDigestInput,
} from '@lattice/schema';
import { authorize, type OperationContext } from './context.js';
import { NotFoundError, ValidationError } from './errors.js';
import { appendEvent } from './events.js';
import { rowToMessage } from './messages.js';
import { resolveNodeRef } from './nodes.js';
import { keysetAnchor, pageFetchLimit, pagePosition, toPage } from './pagination.js';

/**
 * The channel: its one setting, the descendant digest, and read state.
 *
 * `channel.id IS node.id`. There is no channel identifier, no channel list, and no way to create
 * or delete one — `createNode` makes a channel in the same transaction as the node and a move
 * relabels it rather than migrating it. Everything in this file therefore takes a `NodeRef` and
 * addresses a channel by the node it belongs to, which is also why there is no `getChannel`: the
 * node IS the channel, and `getNode` already exists.
 *
 * Three things worth stating before the code:
 *
 *   D1  THE DIGEST IS A READ-SIDE VIEW, NEVER A WRITE. Nothing in this file copies, mirrors, or
 *       re-posts a message into an ancestor's channel. `getChannelDigest` is one query over the
 *       subtree; `listChannelMessages` on the parent returns the parent's own messages and only
 *       those, whether or not the digest is on. A rollup that wrote rows would double every
 *       message per opted-in ancestor, would need a repair pass on every move, and would make
 *       "delete this message" a fanout problem. It is a SELECT.
 *
 *   D2  THE OPT-IN GOVERNS MERGING, NOT AVAILABILITY. `digest_descendants` is off by default
 *       because a parent channel that mirrors everything said beneath it is a channel nobody
 *       reads, and once nobody reads it the mention that mattered is lost with it. But "show me
 *       what happened under here" is a reasonable question about any branch, so the digest
 *       answers for any node and REPORTS the flag alongside its entries. A client merges the
 *       rollup into the channel view by default only when the flag is set.
 *
 *   D3  READ STATE IS ONE ROW PER (CHANNEL, PRINCIPAL) AND NOTHING ELSE. Not a row per message.
 *       An unread count is `count(*) WHERE created_at > last_read_at`, which needs no join and
 *       stays correct when the message that was last read is later deleted. A per-message read
 *       table would be the largest table in the system within a month and would answer the same
 *       question no better.
 */

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function getChannelSettings(
  ctx: OperationContext,
  ref: NodeRef,
): Promise<ChannelSettings> {
  const target = (await resolveNodeRef(ctx.exec, ref)).node;
  authorize(ctx, 'read', target);

  const [row] = await ctx.exec.select().from(channel).where(eq(channel.id, target.id)).limit(1);
  // Unreachable through any write path in this package — `createNode` inserts the channel inside
  // the node's transaction — so this is a corruption report, not a normal 404.
  if (!row) {
    throw new NotFoundError(`node '${target.path}' has no channel row`, { nodeId: target.id });
  }
  return {
    channelId: row.id,
    digestDescendants: row.digestDescendants,
    createdAt: row.createdAt,
  };
}

/**
 * Turn the descendant digest on or off for one node.
 *
 * `write`, not `post`: this is a setting on the work, and the person who decides that an area
 * wants the firehose is the person who can change the area. Saying something in the channel is a
 * different act with a different verb.
 */
export async function setChannelDigest(
  ctx: OperationContext,
  input: SetChannelDigestInput,
): Promise<{ settings: ChannelSettings; eventSeq: bigint }> {
  const target = (await resolveNodeRef(ctx.exec, input.node)).node;
  authorize(ctx, 'write', target);

  const [row] = await ctx.exec
    .update(channel)
    .set({ digestDescendants: input.digestDescendants })
    .where(eq(channel.id, target.id))
    .returning();
  if (!row) {
    throw new NotFoundError(`node '${target.path}' has no channel row`, { nodeId: target.id });
  }

  const eventSeq = await appendEvent(ctx.exec, {
    actorId: ctx.principal.id,
    nodeId: target.id,
    kind: 'channel.digest.changed',
    payload: { channel_id: target.id, digest_descendants: row.digestDescendants },
  });

  return {
    settings: {
      channelId: row.id,
      digestDescendants: row.digestDescendants,
      createdAt: row.createdAt,
    },
    eventSeq,
  };
}

// ---------------------------------------------------------------------------
// The descendant digest
// ---------------------------------------------------------------------------

/**
 * Recent message activity across a node's subtree, newest first.
 *
 * One statement: `message JOIN node ON node.id = message.channel_id WHERE node.path <@ :root`.
 * The planner has two ways to run it and 0005 made sure both are served — `node_path_gist` finds
 * the descendants when the subtree is small, and `message_recent_idx` reads globally newest-first
 * when the subtree is most of the tree, which is exactly what a root-level digest is. That second
 * index exists because a leading equality column cannot be skipped, so the existing
 * `(channel_id, created_at DESC)` index cannot answer a global ordering.
 *
 * Soft deletes are respected (D1 of `message.ts`: the row stays, `deleted_at` is the filter), and
 * the page is a keyset on `(created_at, id)` like every other message list.
 */
export async function getChannelDigest(
  ctx: OperationContext,
  ref: NodeRef,
  query: ChannelDigestQuery,
): Promise<DigestPage> {
  const target = (await resolveNodeRef(ctx.exec, ref)).node;
  authorize(ctx, 'read', target);

  // The channel row directly, rather than `getChannelSettings`: that would resolve the node a
  // second time and re-run the authorization above, for one boolean.
  const [settings] = await ctx.exec
    .select({ digestDescendants: channel.digestDescendants })
    .from(channel)
    .where(eq(channel.id, target.id))
    .limit(1);
  if (!settings) {
    throw new NotFoundError(`node '${target.path}' has no channel row`, { nodeId: target.id });
  }

  const conditions = [sql`${node.path} <@ ${target.path}::ltree`];
  if (query.descendantsOnly) conditions.push(sql`${node.id} <> ${target.id}::uuid`);
  if (!query.includeDeleted) conditions.push(isNull(message.deletedAt));

  const position = pagePosition(query.cursor);
  if (position !== null) {
    conditions.push(
      sql`(${message.createdAt}, ${message.id}) < ${keysetAnchor('message', 'created_at', position)}`,
    );
  }

  const rows = await ctx.exec
    .select({ message, channel: { id: node.id, path: node.path, title: node.title } })
    .from(message)
    .innerJoin(node, eq(node.id, message.channelId))
    .where(and(...conditions))
    .orderBy(desc(message.createdAt), desc(message.id))
    .limit(pageFetchLimit(query.limit));

  const entries: DigestEntry[] = rows.map((row) => ({
    message: rowToMessage(row.message),
    channel: row.channel,
  }));

  const page = toPage(entries, query.limit, (entry) => ({
    at: entry.message.createdAt,
    id: entry.message.id,
  }));
  return {
    entries: page.items,
    digestDescendants: settings.digestDescendants,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
  };
}

// ---------------------------------------------------------------------------
// Read state
// ---------------------------------------------------------------------------

export interface ReadReceipt {
  channelId: string;
  lastReadAt: Date;
  lastReadMessageId: string | null;
  /** What is still unread in this channel after the mark. Usually zero; not always (D3). */
  unread: number;
}

/**
 * How many messages in a channel this principal has not seen.
 *
 * Your OWN messages never count. You have seen what you wrote, and a badge that lit up because
 * you posted is a badge people learn to ignore — which is the only way an unread count can fail.
 * The filter costs nothing: those rows are already being scanned.
 *
 * The cursor is read from `channel_read` inside this statement rather than passed in as a `Date`.
 * That is not tidiness: a JS `Date` is millisecond-resolution and a `timestamptz` is microsecond,
 * so a cursor that had been through JavaScript is the FLOOR of the timestamp it came from, and
 * `created_at > cursor` then counts the message that was just marked read. The comparison stays
 * in Postgres, where both sides are exact. Same trap as `keysetAnchor` in `pagination.ts`.
 */
async function unreadCount(ctx: OperationContext, channelId: string): Promise<number> {
  const result = await ctx.exec.execute<{ count: string | number }>(sql`
    SELECT count(*) AS count
      FROM message m
      LEFT JOIN channel_read cr
             ON cr.channel_id = m.channel_id AND cr.principal_id = ${ctx.principal.id}::uuid
     WHERE m.channel_id = ${channelId}::uuid
       AND m.deleted_at IS NULL
       AND m.author_id <> ${ctx.principal.id}::uuid
       AND m.created_at > COALESCE(cr.last_read_at, '-infinity'::timestamptz)
  `);
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * Move this principal's read cursor in one channel.
 *
 * `messageId` omitted means "everything currently in this channel", which is what closing a
 * channel view means, and the cursor is set to the newest live message's timestamp rather than to
 * `now()` — so a message that arrives during the round trip stays unread instead of being
 * silently marked seen.
 *
 * Supplying an OLDER message moves the cursor backwards on purpose. That is "mark unread from
 * here", which is a real affordance; the alternative — silently clamping forward — would make the
 * button do nothing and say nothing.
 *
 * Deliberately emits no event. A read cursor is per-principal noise on a broadcast log; every
 * subscriber would receive every other person's reading. If multi-tab unread sync ever matters,
 * this is the event to add.
 */
export async function markChannelRead(
  ctx: OperationContext,
  input: MarkChannelReadInput,
): Promise<ReadReceipt> {
  const target = (await resolveNodeRef(ctx.exec, input.channel)).node;
  authorize(ctx, 'read', target);

  let lastReadMessageId: string | null = null;

  if (input.messageId !== undefined) {
    const [row] = await ctx.exec
      .select()
      .from(message)
      .where(eq(message.id, input.messageId))
      .limit(1);
    if (!row) {
      throw new NotFoundError(`message ${input.messageId} not found`, { id: input.messageId });
    }
    if (row.channelId !== target.id) {
      throw new ValidationError(`message ${input.messageId} is not in channel '${target.path}'`, {
        messageId: input.messageId,
        channelId: target.id,
      });
    }
    lastReadMessageId = row.id;
  } else {
    const [newest] = await ctx.exec
      .select({ id: message.id })
      .from(message)
      .where(and(eq(message.channelId, target.id), isNull(message.deletedAt)))
      .orderBy(desc(message.createdAt), desc(message.id))
      .limit(1);
    lastReadMessageId = newest?.id ?? null;
  }

  // The cursor timestamp is COPIED FROM THE MESSAGE ROW INSIDE POSTGRES rather than carried out
  // through JavaScript and back. A `Date` truncates the microseconds off a `timestamptz`, so a
  // round-tripped cursor lands a fraction of a millisecond BEFORE the message it is supposed to
  // cover — and the message you just marked read stays unread, every time. An empty channel has
  // no row to copy from, so it falls back to the database's clock; never the caller's.
  const result = await ctx.exec.execute<{
    channel_id: string;
    last_read_at: Date | string;
    last_read_message_id: string | null;
  }>(sql`
    INSERT INTO channel_read (channel_id, principal_id, last_read_at, last_read_message_id)
    VALUES (
      ${target.id}::uuid,
      ${ctx.principal.id}::uuid,
      COALESCE(
        (SELECT m.created_at FROM message m WHERE m.id = ${lastReadMessageId}::uuid),
        now()
      ),
      ${lastReadMessageId}::uuid
    )
    ON CONFLICT (channel_id, principal_id) DO UPDATE
       SET last_read_at         = EXCLUDED.last_read_at,
           last_read_message_id = EXCLUDED.last_read_message_id,
           updated_at           = now()
    RETURNING channel_id, last_read_at, last_read_message_id
  `);
  const row = result.rows[0];
  if (!row) throw new Error('channel_read upsert returned no row');

  return {
    channelId: row.channel_id,
    lastReadAt: toDate(row.last_read_at),
    lastReadMessageId: row.last_read_message_id,
    unread: await unreadCount(ctx, target.id),
  };
}

/**
 * Every channel this principal is behind on, busiest-most-recent first.
 *
 * Unpaginated and capped, unlike the message lists: the answer is one row per channel with
 * something unread, bounded by how many conversations a person is behind on rather than by how
 * much has been said.
 *
 * Two shaping decisions, both measured on the seeded `game-studio` tree loaded with 48,000
 * messages across 12 channels:
 *
 *   U1  DRIVEN FROM `node`, NOT FROM `message`. The obvious shape is a CTE —
 *       `SELECT channel_id, max(created_at) FROM message WHERE deleted_at IS NULL GROUP BY 1` —
 *       and it reads the entire live message table on every call: 48 ms, 19,349 buffers, growing
 *       without bound. Driving from `node` costs one index probe per node instead, and the node
 *       count is the number of things a studio made on purpose. Both laterals read
 *       `message_channel_time_idx (channel_id, created_at DESC) WHERE deleted_at IS NULL`.
 *
 *   U2  `m.created_at > COALESCE(cr.last_read_at, '-infinity')` RATHER THAN
 *       `(cr.last_read_at IS NULL OR m.created_at > cr.last_read_at)`. They mean the same thing
 *       and cost two orders of magnitude apart. An `OR` over an outer reference is not an index
 *       condition, so the planner bitmap-scans every message in the channel and filters: 26 ms
 *       and 17,904 buffers for a reader who is fully caught up — i.e. for the answer "nothing".
 *       The `COALESCE` is a plain comparison the index range can start at: 0.3 ms, 38 buffers.
 *
 * What stays expensive, honestly: a principal who has NEVER opened a busy channel. There is no
 * cursor to start the range at, so the count is the channel, and twelve channels of four thousand
 * is 69 ms. That is the cost of the true answer to "how far behind am I on everything"; the fix
 * when it matters is a cap that renders `99+`, not a different query.
 *
 * `WHERE u.unread > 0` is what makes the result "channels you are behind on" rather than "every
 * channel" — a node nobody has written in scores zero and drops out.
 */
export async function listUnread(
  ctx: OperationContext,
  query: ListUnreadQuery,
): Promise<ChannelUnread[]> {
  authorize(ctx, 'read', null);

  const scope = query.under === undefined ? sql`` : sql`AND n.path <@ ${query.under}::ltree`;

  const result = await ctx.exec.execute<{
    channel_id: string;
    path: string;
    title: string;
    last_read_at: Date | string | null;
    last_read_message_id: string | null;
    unread: string | number;
    last_message_at: Date | string | null;
  }>(sql`
    SELECT n.id                    AS channel_id,
           n.path::text            AS path,
           n.title                 AS title,
           cr.last_read_at         AS last_read_at,
           cr.last_read_message_id AS last_read_message_id,
           u.unread                AS unread,
           w.last_message_at       AS last_message_at
      FROM node n
      LEFT JOIN channel_read cr
             ON cr.channel_id = n.id AND cr.principal_id = ${ctx.principal.id}::uuid
      CROSS JOIN LATERAL (
        SELECT count(*) AS unread
          FROM message m
         WHERE m.channel_id = n.id
           AND m.deleted_at IS NULL
           AND m.created_at > COALESCE(cr.last_read_at, '-infinity'::timestamptz)
           AND m.author_id <> ${ctx.principal.id}::uuid
      ) u
      CROSS JOIN LATERAL (
        SELECT m.created_at AS last_message_at
          FROM message m
         WHERE m.channel_id = n.id
           AND m.deleted_at IS NULL
         ORDER BY m.created_at DESC
         LIMIT 1
      ) w
     WHERE u.unread > 0
       ${scope}
     ORDER BY w.last_message_at DESC
     LIMIT ${query.limit}
  `);

  return result.rows.map((row) => ({
    channelId: row.channel_id,
    path: row.path,
    title: row.title,
    lastReadAt: row.last_read_at === null ? null : toDate(row.last_read_at),
    lastReadMessageId: row.last_read_message_id,
    unread: Number(row.unread),
    lastMessageAt: row.last_message_at === null ? null : toDate(row.last_message_at),
  }));
}

/**
 * Raw `execute` hands timestamps back as strings — Drizzle installs its own type parsers and they
 * only run for its own column mappers. Declaring a `Date` and returning a string is the bug
 * `events.ts` records; coerce at the source.
 */
function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}
