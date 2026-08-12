import { z } from 'zod';
import type { MessageBody } from '@lattice/schema';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';
import { toToolError } from '../errors.js';
import { encodeMessage, jsonResult } from '../format.js';
import { toNodeRef } from '../refs.js';
import { assigneeHandles } from './tree.js';

/**
 * `message_post`, `messages_list`, `decisions_list` — the chat surface, which M2 shipped with
 * zero MCP tools.
 *
 * That gap was not cosmetic. Every node has a channel, the argument for why a node is in the
 * state it is lives there, a Decision is a message somebody promoted, and — since M3 — an agent's
 * own proposals are announced there. An agent that could not read a channel could not see the
 * answer to its own request; an agent that could not post could do work nobody could find the
 * reason for.
 *
 * THE `#path` PARSER IS NOT REIMPLEMENTED HERE, and there is nowhere in this file it could be.
 * `postMessage` extracts references from the body it is given, using `parseNodeReferences` from
 * `@lattice/vcs` — the same parser commit ingest uses, which already knows that `#1234` is not a
 * node, that a `#` inside a code span is not a mention, and that `#Game..UI` is an error rather
 * than `#Game`. This tool hands over text and reports what came back, including the tokens that
 * named nothing, so an agent learns it typed a path that does not exist instead of believing it
 * linked something.
 *
 * BODIES ARE BLOCKS AND THIS TOOL TAKES A STRING. A message body is a jsonb block array, never
 * rendered markdown — that contract is `@lattice/schema`'s and it is why a mention can be data.
 * The composer in `apps/web` produces one text block from what a person typed, and this produces
 * the same shape from what an agent wrote, so a message from either surface is the same kind of
 * object. Rich block vocabularies belong to whatever renders them; an agent writing prose does
 * not need one, and a tool schema listing block types is tokens spent on every call to serve a
 * case that has not arrived.
 */
export function registerChatTools(server: McpServer, deps: McpDeps): void {
  registerMessagePost(server, deps);
  registerMessagesList(server, deps);
  registerDecisionsList(server, deps);
}

/**
 * One text block, matching `apps/web/src/lib/message-body.ts` exactly.
 *
 * The one rule with teeth: the text has to sit under a key in `MESSAGE_TEXT_FIELDS`, the registry
 * `jsonb_block_text()` collects. A block carrying its text anywhere else produces a message that
 * is unsearchable and whose mentions are never extracted, and the failure is completely silent.
 */
function textBody(text: string): MessageBody {
  return [{ type: 'text', spans: [{ text }] }];
}

function registerMessagePost(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'message_post',
    {
      title: 'Post to a node channel',
      description:
        "Say something in a node's channel. Every node has one, and it is where the reason a " +
        'node is in the state it is belongs — say what you did and why, on the node you did it ' +
        'on. A `#Game.Inventory.UI` token anywhere in the text becomes a real reference: the ' +
        'message shows up on that node as well as this one, stale paths resolve, and the result ' +
        'reports both what resolved and any `#token` that named nothing. `#1234` is not a ' +
        'reference and text inside backticks is never scanned. Posting costs `post`, which is ' +
        'open to every principal — you can comment on a node you may not change.',
      inputSchema: {
        node: z
          .string()
          .describe('Node path or UUID. The channel IS the node; there is no separate channel id.'),
        text: z
          .string()
          .min(1)
          .max(20_000)
          .describe('What to say. Plain text; #path tokens become references.'),
        replyTo: z
          .string()
          .uuid()
          .optional()
          .describe(
            'A message id in the same channel, to reply in its thread. Threads are one level ' +
              'deep: reply to a top-level message, never to a reply.',
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ node, text, replyTo }) => {
      try {
        const posted = await deps.service.postMessage(deps.caller, {
          channel: toNodeRef(node),
          body: textBody(text),
          ...(replyTo === undefined ? {} : { threadTs: replyTo }),
        });

        return jsonResult({
          id: posted.message.id,
          at: posted.message.createdAt.toISOString(),
          ...(posted.message.threadTs === null ? {} : { replyTo: posted.message.threadTs }),
          ...(posted.references.length === 0
            ? {}
            : { references: posted.references.map((entry) => entry.target.path) }),
          // Reported rather than swallowed: a `#token` that resolved to nothing is almost always
          // a path an agent got wrong, and silence would let it believe it had linked something.
          ...(posted.unresolvedReferences.length === 0
            ? {}
            : { unresolvedReferences: posted.unresolvedReferences }),
          eventSeq: posted.eventSeq.toString(),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function registerMessagesList(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'messages_list',
    {
      title: "Read a node's channel",
      description:
        "A page of a node's channel, newest first by default, with each message flattened to its " +
        'text and its author given as a handle. Omit `thread` for the top level; pass a message ' +
        "id to read that thread's replies. Paginate by feeding `nextCursor` back as `cursor` — " +
        'the cursor is opaque and stable under concurrent posting, so a page never repeats a ' +
        'message. Read this after a destructive call comes back as a proposal: the proposal is ' +
        "announced in the target node's channel and the human's answer arrives there.",
      inputSchema: {
        node: z.string().describe('Node path or UUID. The channel is the node.'),
        limit: z.number().int().min(1).max(200).default(20),
        cursor: z.string().optional().describe('`nextCursor` from a previous page, verbatim.'),
        order: z
          .enum(['newest', 'oldest'])
          .default('newest')
          .describe('`oldest` reads as a story; `newest` is what a chat pane shows.'),
        thread: z
          .string()
          .uuid()
          .optional()
          .describe("A top-level message id: returns that thread's replies instead."),
        includeDeleted: z.boolean().default(false).describe('Include tombstones.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ node, limit, cursor, order, thread, includeDeleted }) => {
      try {
        const page = await deps.service.listChannelMessages(deps.caller, toNodeRef(node), {
          limit,
          order,
          includeDeleted,
          ...(cursor === undefined ? {} : { cursor }),
          ...(thread === undefined ? {} : { threadTs: thread }),
        });

        const authors = await assigneeHandles(
          deps,
          page.messages.map((message) => message.authorId),
        );

        return jsonResult({
          messages: page.messages.map((message) =>
            encodeMessage(message, authors.get(message.authorId) ?? null),
          ),
          ...(page.hasMore ? { hasMore: true, nextCursor: page.nextCursor } : {}),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function registerDecisionsList(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'decisions_list',
    {
      title: 'Pinned Decisions on a node',
      description:
        'The Decisions that hold on a node, most recently settled first. A Decision is not a ' +
        'separate record: it is a message somebody promoted, in the place they said it, with the ' +
        'argument still above it in the channel. Superseded ones are excluded by default because ' +
        'the question is what holds NOW; `includeSuperseded` is for reading how it got here. ' +
        '`includeDescendants` rolls up everything decided beneath this node, which is how a ' +
        'decision made on a leaf is visible from the area it belongs to.',
      inputSchema: {
        node: z.string().describe('Node path or UUID.'),
        limit: z.number().int().min(1).max(200).default(20),
        cursor: z.string().optional().describe('`nextCursor` from a previous page, verbatim.'),
        includeDescendants: z.boolean().default(false),
        includeSuperseded: z.boolean().default(false),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ node, limit, cursor, includeDescendants, includeSuperseded }) => {
      try {
        const page = await deps.service.listDecisions(deps.caller, toNodeRef(node), {
          limit,
          includeDescendants,
          includeSuperseded,
          ...(cursor === undefined ? {} : { cursor }),
        });

        const deciders = await assigneeHandles(deps, [
          ...page.decisions.map((message) => message.authorId),
          ...page.decisions.map((message) => message.decidedBy),
        ]);

        return jsonResult({
          decisions: page.decisions.map((message) => ({
            ...encodeMessage(message, deciders.get(message.authorId) ?? null),
            ...(message.decidedBy === null
              ? {}
              : { decidedBy: deciders.get(message.decidedBy) ?? message.decidedBy }),
            ...(message.decidedAt === null ? {} : { decidedAt: message.decidedAt.toISOString() }),
          })),
          ...(page.hasMore ? { hasMore: true, nextCursor: page.nextCursor } : {}),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}
