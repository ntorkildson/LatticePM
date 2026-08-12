import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Message } from '@lattice/sdk';
import {
  useChannelMessages,
  useDecideMessage,
  useDeleteMessage,
  useEditMessage,
  usePostMessage,
} from '../../api/chat.js';
import { describeError } from '../../lib/errors.js';
import { textBody } from '../../lib/message-body.js';
import { useLattice } from '../../state/lattice.js';
import { useToasts } from '../toast.js';
import { Composer } from './Composer.js';
import { MessageView } from './MessageView.js';

/**
 * The channel's own messages, and nothing else's.
 *
 * This list is exactly one node's conversation. It is not merged with a descendant's, not with a
 * parent's, and not with the mentions that point at this node — those are separate views for the
 * same reason a channel is a node's channel and not a board: the moment a list is a mix, nobody
 * can say what posting into it means.
 *
 * **Newest-first pages, rendered oldest-at-the-top.** The server pages backwards from now, which
 * is what a chat pane scrolling back wants; the render reverses so the newest message sits at the
 * bottom where a conversation ends. Scrolling to the top fetches the next page, and the scroll
 * position is pinned by height difference afterwards — otherwise prepending forty messages throws
 * the reader somewhere they were not.
 *
 * **Threads are one level deep** and load on demand. There is no reply count on a message in the
 * API, so an unopened thread cannot advertise itself; once opened it stays counted for the
 * session, and a reply arriving live opens nothing but does refresh what is open.
 */

/** How close to the top counts as "asking for more". One row's worth of slack. */
const LOAD_MORE_PX = 120;

export function MessageList({
  nodeId,
  highlightMessageId,
}: {
  nodeId: string;
  highlightMessageId: string | null;
}): React.JSX.Element {
  const { session } = useLattice();
  const toasts = useToasts();
  const page = useChannelMessages(nodeId, null);
  const post = usePostMessage();
  const edit = useEditMessage();
  const remove = useDeleteMessage();
  const decide = useDecideMessage();

  const [openThread, setOpenThread] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** Height before a page was prepended, so the reader stays on the message they were reading. */
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const stuckToBottom = useRef(true);

  const myId = session?.principal.id ?? null;
  const isAdmin = session?.principal.role === 'admin';

  // Pages arrive newest-first, and so do the messages inside each page. One reverse of the
  // flattened list is the whole transformation.
  const messages = useMemo(() => {
    const flat: Message[] = [];
    for (const chunk of page.data?.pages ?? []) flat.push(...chunk.messages);
    return flat.reverse();
  }, [page.data]);

  const { fetchNextPage, hasNextPage, isFetchingNextPage } = page;
  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (element === null) return;
    stuckToBottom.current =
      element.scrollHeight - element.scrollTop - element.clientHeight < LOAD_MORE_PX;
    if (element.scrollTop < LOAD_MORE_PX && hasNextPage && !isFetchingNextPage) {
      anchor.current = { height: element.scrollHeight, top: element.scrollTop };
      void fetchNextPage();
    }
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    if (anchor.current !== null) {
      element.scrollTop = anchor.current.top + (element.scrollHeight - anchor.current.height);
      anchor.current = null;
      return;
    }
    // A new message pulls the view down only when the reader was already at the bottom. Yanking
    // somebody out of the message they were reading is how a chat pane becomes unusable.
    if (stuckToBottom.current) element.scrollTop = element.scrollHeight;
  }, [messages]);

  // Land on the message a search hit or a mention pointed at, once it is in the DOM.
  useEffect(() => {
    if (highlightMessageId === null) return;
    const target = scrollRef.current?.querySelector(`[data-message-id="${highlightMessageId}"]`);
    target?.scrollIntoView({ block: 'center' });
    stuckToBottom.current = false;
  }, [highlightMessageId, messages]);

  const fail = (error: unknown): void => {
    toasts.push({ tone: 'error', message: describeError(error) });
  };

  /**
   * Promote a message to a Decision, or demote it.
   *
   * Offered to everyone, and refused by the server for a contractor with no grant — deciding is
   * `write` on the node, not `post`, because a Decision is the studio's record of what has been
   * settled rather than a thing somebody said. The refusal names the role, the verb and the node,
   * so showing the button and surfacing that sentence tells the reader more than hiding it would.
   */
  const promote = (messageId: string, next: boolean): void => {
    decide.mutate(
      { messageId, channelId: nodeId, threadTs: null, decide: next },
      {
        onError: fail,
        onSuccess: () =>
          toasts.push({
            tone: 'info',
            message: next ? 'Pinned as a Decision.' : 'No longer a Decision.',
            action: {
              label: 'Undo',
              run: () =>
                decide.mutate(
                  { messageId, channelId: nodeId, threadTs: null, decide: !next },
                  { onError: fail },
                ),
            },
          }),
      },
    );
  };

  const submit = (text: string, threadTs?: string): void => {
    post.mutate(
      { channelId: nodeId, body: textBody(text), ...(threadTs === undefined ? {} : { threadTs }) },
      {
        onSuccess: (result) => {
          stuckToBottom.current = true;
          if (result.unresolvedReferences.length > 0) {
            // Told now, in the room, rather than on the next page load. A mention typo is the
            // single most likely thing to go wrong with chat.
            toasts.push({
              tone: 'info',
              message: `Posted. ${result.unresolvedReferences.join(', ')} ${
                result.unresolvedReferences.length === 1 ? 'matches no node' : 'match no nodes'
              }, so it stayed text.`,
            });
          }
        },
        onError: fail,
      },
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={onScroll}
        data-testid="message-list"
        className="min-h-0 flex-1 overflow-auto"
      >
        {hasNextPage && (
          <div className="px-3 py-2 text-center text-[11px] text-ink-faint">
            {isFetchingNextPage ? 'loading older…' : 'scroll up for older messages'}
          </div>
        )}
        {page.isLoading && <p className="p-3 text-ink-dim">Loading the channel…</p>}
        {page.isError && (
          <p className="p-3 text-danger" role="alert">
            {describeError(page.error)}
          </p>
        )}
        {!page.isLoading && messages.length === 0 && (
          <p className="p-3 text-[12px] text-ink-faint" data-testid="channel-empty">
            Nothing said here yet. This channel is this node&rsquo;s conversation — every node has
            one, and it holds only its own.
          </p>
        )}

        <ul>
          {messages.map((message) => (
            <li key={message.id}>
              <MessageView
                message={message}
                isMine={message.authorId === myId}
                canModerate={isAdmin}
                highlighted={message.id === highlightMessageId}
                replyCount={null}
                threadOpen={openThread === message.id}
                onEdit={(text) =>
                  edit.mutate(
                    {
                      messageId: message.id,
                      channelId: nodeId,
                      threadTs: null,
                      body: textBody(text),
                    },
                    { onError: fail },
                  )
                }
                onDelete={() =>
                  remove.mutate(
                    { messageId: message.id, channelId: nodeId, threadTs: null },
                    { onError: fail },
                  )
                }
                onDecide={(next) => promote(message.id, next)}
                onReply={() =>
                  setOpenThread((current) => (current === message.id ? null : message.id))
                }
              />
              {openThread === message.id && (
                <Thread
                  nodeId={nodeId}
                  parentId={message.id}
                  myId={myId}
                  isAdmin={isAdmin}
                  pending={post.isPending}
                  onSubmit={(text) => submit(text, message.id)}
                  onError={fail}
                />
              )}
            </li>
          ))}
        </ul>
      </div>

      <Composer
        placeholder="Say something in this channel"
        submitLabel="Post"
        pending={post.isPending}
        onSubmit={(text) => submit(text)}
      />
    </div>
  );
}

/**
 * One thread, hanging off its parent.
 *
 * Deliberately not a panel, a drawer, or a second column: a thread is a short aside on one thing
 * somebody said, it is one level deep by construction, and indenting it under the message is the
 * rendering that says so.
 */
function Thread({
  nodeId,
  parentId,
  myId,
  isAdmin,
  pending,
  onSubmit,
  onError,
}: {
  nodeId: string;
  parentId: string;
  myId: string | null;
  isAdmin: boolean;
  pending: boolean;
  onSubmit: (text: string) => void;
  onError: (error: unknown) => void;
}): React.JSX.Element {
  const page = useChannelMessages(nodeId, parentId);
  const edit = useEditMessage();
  const remove = useDeleteMessage();
  const replies = (page.data?.pages ?? []).flatMap((chunk) => chunk.messages);

  return (
    <div data-testid="thread" data-thread-of={parentId} className="ml-6 border-l border-line pl-2">
      <ul>
        {replies.map((reply) => (
          <li key={reply.id}>
            <MessageView
              message={reply}
              isMine={reply.authorId === myId}
              canModerate={isAdmin}
              highlighted={false}
              replyCount={null}
              threadOpen={false}
              onEdit={(text) =>
                edit.mutate(
                  {
                    messageId: reply.id,
                    channelId: nodeId,
                    threadTs: parentId,
                    body: textBody(text),
                  },
                  { onError },
                )
              }
              onDelete={() =>
                remove.mutate(
                  { messageId: reply.id, channelId: nodeId, threadTs: parentId },
                  { onError },
                )
              }
              // A reply cannot be promoted (a Decision is pinned at the channel level) and cannot
              // have a thread of its own — threads are one level deep and the server refuses.
              onDecide={null}
              onReply={null}
            />
          </li>
        ))}
      </ul>
      <Composer
        placeholder="Reply in this thread"
        submitLabel="Reply"
        autoFocus
        pending={pending}
        onSubmit={onSubmit}
      />
    </div>
  );
}
