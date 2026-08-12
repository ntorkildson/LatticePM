import { z } from 'zod';
import {
  channelDigestQuerySchema,
  channelSettingsChangeWireSchema,
  channelSettingsWireSchema,
  decideMessageInputSchema,
  decisionPageWireSchema,
  digestPageWireSchema,
  editMessageInputSchema,
  encodeChannelSettings,
  encodeChannelUnread,
  encodeDigestEntry,
  encodeInboundReference,
  encodeMessage,
  encodeOutboundReference,
  editedMessageWireSchema,
  eventAckWireSchema,
  inboundReferencePageWireSchema,
  listChannelMessagesQuerySchema,
  listDecisionsQuerySchema,
  listInboundReferencesQuerySchema,
  listUnreadQuerySchema,
  markChannelReadInputSchema,
  messagePageWireSchema,
  messageWireSchema,
  outboundReferenceListWireSchema,
  postMessageInputSchema,
  postedMessageWireSchema,
  readReceiptWireSchema,
  decidedMessageWireSchema,
  setChannelDigestInputSchema,
  unreadListWireSchema,
  uuidSchema,
} from '@lattice/schema';
import { nodeRefFromParam } from '../http/refs.js';
import type { Router } from '../http/route.js';

/**
 * Chat over HTTP.
 *
 * Handlers are four lines: parse, call the service, encode, return. Nothing here decides who may
 * post, what a `#path` resolves to, or whether a thread may nest — all three are in
 * `packages/core`, because the MCP server and a future CLI reach the same rules without going
 * through Fastify.
 *
 * Two conventions this file follows rather than reinvents:
 *
 *   - **A node addresses its channel.** `channel.id IS node.id`, so the reads hang off
 *     `/nodes/:ref/...` beside `brief`, `facets`, and `edges`, and take a UUID or a dot path
 *     through the same `nodeRefFromParam`. There is no `/channels/:id`, because there is no
 *     channel identifier to put in one. The two writes that name a channel in their BODY —
 *     marking read, toggling the digest — sit under `/channels/` because their input shape
 *     already carries the ref and duplicating it in the path would let the two disagree.
 *
 *   - **Message lists are keyset-paged**, per `page.ts`. An offset would be wrong here in a
 *     specific way: somebody posts while you scroll, every row shifts, and page two repeats a
 *     message from page one.
 *
 * New event kinds need nothing added here. `message.posted`, `reference.created` and the rest ride
 * the existing `LISTEN/NOTIFY` → `/ws` path as the same event objects `GET /events` returns, which
 * is the codebase's whole reconnect story; a parallel frame type for chat would mean a second
 * cursor and a second catch-up path.
 */

const refParams = z.object({ ref: z.string().min(1) });
const messageParams = z.object({ id: uuidSchema });

export function registerChatRoutes(router: Router): void {
  // -------------------------------------------------------------------------
  // Writing
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'POST',
      url: '/messages',
      operationId: 'postMessage',
      summary: 'Post a message to a node’s channel',
      description:
        'The body is a block array, never rendered markdown. `#Game.Inventory.UI` tokens in it are extracted, resolved through the alias table, and stored as `message_reference` rows in the same transaction — each one also emitting a `reference.created` event whose `node_id` is the TARGET, so the referenced node’s channel surfaces the mention live. A token that resolves to nothing is not an error: the message posts and the token comes back in `unresolvedReferences` so the composer can render it as plain text. `threadTs` replies to a top-level message in the same channel; threads are one level deep.',
      tags: ['chat'],
      body: postMessageInputSchema,
      responses: [
        { status: 201, schema: postedMessageWireSchema, description: 'The posted message.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ body, principal, deps }) => {
      const posted = await deps.service.postMessage(principal, body);
      return {
        status: 201,
        body: {
          message: encodeMessage(posted.message),
          references: posted.references.map(encodeOutboundReference),
          unresolvedReferences: posted.unresolvedReferences,
          eventSeq: posted.eventSeq.toString(),
        },
      };
    },
  );

  router.add(
    {
      method: 'PATCH',
      url: '/messages/:id',
      operationId: 'editMessage',
      summary: 'Edit a message',
      description:
        'Replaces the whole body and increments `revision`. Only the author may edit; an admin who disagrees deletes or replies, because an edit keeps the author’s name on the message. References are recomputed from the new body and reconciled — a mention that survived keeps its row and emits nothing, one that went emits `reference.removed`, a new one emits `reference.created`.',
      tags: ['chat'],
      params: messageParams,
      body: editMessageInputSchema.omit({ id: true }),
      responses: [
        { status: 200, schema: editedMessageWireSchema, description: 'The edited message.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ params, body, principal, deps }) => {
      const edited = await deps.service.editMessage(principal, { id: params.id, ...body });
      return {
        body: {
          message: encodeMessage(edited.message),
          references: edited.references.map(encodeOutboundReference),
          unresolvedReferences: edited.unresolvedReferences,
          eventSeqs: edited.eventSeqs.map((seq) => seq.toString()),
        },
      };
    },
  );

  router.add(
    {
      method: 'DELETE',
      url: '/messages/:id',
      operationId: 'deleteMessage',
      summary: 'Delete a message',
      description:
        'Soft delete: the row stays and `deleted_at` is what every read filters on. The author may delete their own; deleting somebody else’s is moderation and requires the admin role. The body is not destroyed — a thread hanging off a deleted parent has to stay readable, and the argument above a Decision is part of how it was reached.',
      tags: ['chat'],
      params: messageParams,
      responses: [
        { status: 200, schema: eventAckWireSchema, description: 'The emitted event sequence.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ params, principal, deps }) => {
      const deleted = await deps.service.deleteMessage(principal, { id: params.id });
      return { body: { eventSeq: deleted.eventSeq.toString() } };
    },
  );

  // -------------------------------------------------------------------------
  // Decisions
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'POST',
      url: '/messages/:id/decide',
      operationId: 'decideMessage',
      summary: 'Promote a message to a pinned Decision',
      description:
        'A Decision is a message promoted, never a second row: the point is that the decision is the thing somebody actually said, in the place they said it, with the argument still above it. It surfaces in the node’s brief. Authorized as `write` on the channel’s node rather than `post` — saying something is `post` and everyone may do it everywhere, but declaring what has been settled about a branch of the work is the same class of act as changing the node’s state. `supersedes` marks an earlier decision on the same node as replaced.',
      tags: ['chat'],
      params: messageParams,
      body: decideMessageInputSchema.omit({ id: true }),
      responses: [
        { status: 200, schema: decidedMessageWireSchema, description: 'The pinned Decision.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ params, body, principal, deps }) => {
      const decided = await deps.service.decideMessage(principal, { id: params.id, ...body });
      return { body: encodeDecided(decided) };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/messages/:id/undecide',
      operationId: 'undecideMessage',
      summary: 'Demote a Decision back to a message',
      description:
        'Clears the decision fields. Anything this decision superseded stops being marked superseded, because a decision list whose live entry points at a message that is no longer a decision claims that nothing holds.',
      tags: ['chat'],
      params: messageParams,
      body: z.object({}),
      responses: [
        { status: 200, schema: decidedMessageWireSchema, description: 'The demoted message.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ params, principal, deps }) => {
      const demoted = await deps.service.undecideMessage(principal, { id: params.id });
      return { body: encodeDecided(demoted) };
    },
  );

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'GET',
      url: '/messages/:id',
      operationId: 'getMessage',
      summary: 'Get one message',
      tags: ['chat'],
      params: messageParams,
      responses: [{ status: 200, schema: messageWireSchema, description: 'The message.' }],
      errors: [400, 401, 403, 404],
    },
    async ({ params, principal, deps }) => ({
      body: encodeMessage(await deps.service.getMessage(principal, params.id)),
    }),
  );

  router.add(
    {
      method: 'GET',
      url: '/messages/:id/references',
      operationId: 'listMessageReferences',
      summary: 'The nodes one message mentions',
      description:
        'Outbound half of the bidirectional reference. Unpaginated: a body is capped at 200 blocks.',
      tags: ['chat'],
      params: messageParams,
      responses: [
        {
          status: 200,
          schema: outboundReferenceListWireSchema,
          description: 'Resolved mentions, in the order they appear in the body.',
        },
      ],
      errors: [400, 401, 403, 404],
    },
    async ({ params, principal, deps }) => {
      const references = await deps.service.listOutboundReferences(principal, params.id);
      return { body: { references: references.map(encodeOutboundReference) } };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/nodes/:ref/messages',
      operationId: 'listChannelMessages',
      summary: 'A node’s channel, paginated',
      description:
        'Keyset pagination: `cursor` is an opaque token from the previous page’s `nextCursor`, never an offset. `order=newest` walks backwards (a chat pane scrolling up), `order=oldest` walks forwards (filling a gap after a dropped socket). Omitting `threadTs` returns the channel’s top level; supplying it returns that thread’s replies. There is no flattened mode — a reply read out of its thread is a reply out of context.',
      tags: ['chat'],
      params: refParams,
      query: listChannelMessagesQuerySchema,
      responses: [
        { status: 200, schema: messagePageWireSchema, description: 'One page of messages.' },
      ],
      errors: [400, 401, 403, 404],
    },
    async ({ params, query, principal, deps }) => {
      const page = await deps.service.listChannelMessages(
        principal,
        nodeRefFromParam(params.ref),
        query,
      );
      return {
        body: {
          messages: page.messages.map(encodeMessage),
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
        },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/nodes/:ref/decisions',
      operationId: 'listDecisions',
      summary: 'A node’s pinned Decisions',
      description:
        'Newest decision first. Superseded ones are excluded by default because the question this answers is what holds now; `includeSuperseded=true` is for the reader asking how it got here. `includeDescendants=true` rolls up the decisions made anywhere beneath the node.',
      tags: ['chat'],
      params: refParams,
      query: listDecisionsQuerySchema,
      responses: [
        { status: 200, schema: decisionPageWireSchema, description: 'One page of Decisions.' },
      ],
      errors: [400, 401, 403, 404],
    },
    async ({ params, query, principal, deps }) => {
      const page = await deps.service.listDecisions(principal, nodeRefFromParam(params.ref), query);
      return {
        body: {
          decisions: page.decisions.map(encodeMessage),
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
        },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/nodes/:ref/references',
      operationId: 'listNodeReferences',
      summary: 'What has been said about this node, from anywhere',
      description:
        'The inbound half of the bidirectional reference: every message in any channel that mentioned this node with a `#path`, newest first, each with the message and the channel it came from. `includeDescendants=true` widens it to mentions of anything beneath this node. Messages that have been deleted are excluded.',
      tags: ['chat'],
      params: refParams,
      query: listInboundReferencesQuerySchema,
      responses: [
        {
          status: 200,
          schema: inboundReferencePageWireSchema,
          description: 'One page of inbound mentions.',
        },
      ],
      errors: [400, 401, 403, 404],
    },
    async ({ params, query, principal, deps }) => {
      const page = await deps.service.listInboundReferences(
        principal,
        nodeRefFromParam(params.ref),
        query,
      );
      return {
        body: {
          references: page.references.map(encodeInboundReference),
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
        },
      };
    },
  );

  // -------------------------------------------------------------------------
  // The descendant digest and its opt-in
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'GET',
      url: '/nodes/:ref/digest',
      operationId: 'getChannelDigest',
      summary: 'Recent message activity across a node’s subtree',
      description:
        'A read-side view over the descendant channels, newest first — never a merge of message rows into the parent’s channel, which stays exactly its own. Answers for any branch, and reports `digestDescendants` so a client knows whether this node opted in and should therefore merge the rollup into its channel view by default. `descendantsOnly=true` excludes the node’s own channel.',
      tags: ['chat'],
      params: refParams,
      query: channelDigestQuerySchema,
      responses: [
        { status: 200, schema: digestPageWireSchema, description: 'One page of activity.' },
      ],
      errors: [400, 401, 403, 404],
    },
    async ({ params, query, principal, deps }) => {
      const page = await deps.service.getChannelDigest(
        principal,
        nodeRefFromParam(params.ref),
        query,
      );
      return {
        body: {
          entries: page.entries.map(encodeDigestEntry),
          digestDescendants: page.digestDescendants,
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
        },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/nodes/:ref/channel',
      operationId: 'getChannelSettings',
      summary: 'A channel’s settings',
      description:
        'One flag today. `channelId` is always the node’s id — a channel has no identifier of its own — and is returned so a caller never has to know that.',
      tags: ['chat'],
      params: refParams,
      responses: [{ status: 200, schema: channelSettingsWireSchema, description: 'The settings.' }],
      errors: [400, 401, 403, 404],
    },
    async ({ params, principal, deps }) => ({
      body: encodeChannelSettings(
        await deps.service.getChannelSettings(principal, nodeRefFromParam(params.ref)),
      ),
    }),
  );

  router.add(
    {
      method: 'POST',
      url: '/channels/digest',
      operationId: 'setChannelDigest',
      summary: 'Opt a node in or out of the descendant digest',
      description:
        'Off by default, and deliberately: a parent channel that mirrors everything said beneath it is a channel nobody reads, and once nobody reads it the mention that mattered is lost with it. Authorized as `write` on the node — this is a setting on the work, not something said in it.',
      tags: ['chat'],
      body: setChannelDigestInputSchema,
      responses: [
        {
          status: 200,
          schema: channelSettingsChangeWireSchema,
          description: 'The settings and the event.',
        },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ body, principal, deps }) => {
      const changed = await deps.service.setChannelDigest(principal, body);
      return {
        body: {
          settings: encodeChannelSettings(changed.settings),
          eventSeq: changed.eventSeq.toString(),
        },
      };
    },
  );

  // -------------------------------------------------------------------------
  // Read state
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'POST',
      url: '/channels/read',
      operationId: 'markChannelRead',
      summary: 'Move your read cursor in a channel',
      description:
        'Omitting `messageId` means "everything currently in this channel", and the cursor lands on the newest live message rather than on `now()`, so a message that arrives during the round trip stays unread. Supplying an older message moves the cursor backwards on purpose — that is "mark unread from here". Your own messages never count towards an unread total. This emits no event: a read cursor is per-principal and every subscriber would otherwise receive everybody else’s reading.',
      tags: ['chat'],
      body: markChannelReadInputSchema,
      responses: [
        { status: 200, schema: readReceiptWireSchema, description: 'The cursor and what is left.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ body, principal, deps }) => {
      const receipt = await deps.service.markChannelRead(principal, body);
      return {
        body: {
          channelId: receipt.channelId,
          lastReadAt: receipt.lastReadAt.toISOString(),
          lastReadMessageId: receipt.lastReadMessageId,
          unread: receipt.unread,
        },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/unread',
      operationId: 'listUnread',
      summary: 'Every channel you are behind on',
      description:
        'One row per channel with something unread, most recently active first. Unpaginated and capped, unlike the message lists: the answer is bounded by how many conversations a person is behind on rather than by how much has been said. `under` restricts it to one subtree.',
      tags: ['chat'],
      query: listUnreadQuerySchema,
      responses: [
        {
          status: 200,
          schema: unreadListWireSchema,
          description: 'Channels with unread messages.',
        },
      ],
      errors: [400, 401, 403],
    },
    async ({ query, principal, deps }) => {
      const channels = await deps.service.listUnread(principal, query);
      return { body: { channels: channels.map(encodeChannelUnread) } };
    },
  );
}

/** Both decision routes return the same shape; the encoding is one place rather than two. */
function encodeDecided(decided: {
  message: Parameters<typeof encodeMessage>[0];
  superseded: Parameters<typeof encodeMessage>[0] | null;
  eventSeq: bigint;
}): z.infer<typeof decidedMessageWireSchema> {
  return {
    message: encodeMessage(decided.message),
    superseded: decided.superseded === null ? null : encodeMessage(decided.superseded),
    eventSeq: decided.eventSeq.toString(),
  };
}
