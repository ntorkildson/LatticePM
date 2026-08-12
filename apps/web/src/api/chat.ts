import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import type {
  ChannelSettings,
  ChannelUnread,
  DecidedMessage,
  DigestEntry,
  EditedMessage,
  InboundReference,
  Message,
  MessageBody,
  MessagePage,
  PostedMessage,
  SearchResponse,
} from '@lattice/sdk';
import { newIdempotencyKey } from '../lib/idempotency.js';
import { useLattice } from '../state/lattice.js';
import { queryKeys } from './keys.js';

/**
 * The channel surface, as data.
 *
 * Everything here goes through `client.chat.*`, which is the whole chat contract; there is no
 * `fetch` in this application and nothing here re-derives a shape the SDK already decodes.
 *
 * Three properties are worth stating once rather than repeating at every hook.
 *
 * **A channel is keyset-paged, newest-first, and scrolled upward.** `useInfiniteQuery` with the
 * server's opaque `nextCursor` — never an offset, because somebody posting while you read would
 * shift every row and make page two repeat a message from page one. Pages arrive newest-first and
 * the renderer reverses them, so the newest message is at the bottom where a conversation ends.
 *
 * **Nothing here invalidates on success.** The write's own event comes back over the socket a few
 * milliseconds later and `planInvalidation` refetches exactly what changed. Invalidating here as
 * well would double every refetch and hide a broken socket behind a UI that still looked live.
 * The one exception is an optimistic *rollback*, which is a local correction, not a refetch.
 *
 * **Every write carries an idempotency key**, minted from the variables at call time so a retry
 * presents the same key and the server performs one write.
 */

const PAGE_SIZE = 40;

export function useChannelMessages(
  nodeId: string | null,
  threadTs: string | null = null,
): UseInfiniteQueryResult<InfiniteData<MessagePage>, unknown> {
  const { client } = useLattice();
  return useInfiniteQuery({
    queryKey: queryKeys.messages(nodeId ?? '', threadTs),
    enabled: nodeId !== null,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.chat.messages(nodeId!, {
        limit: PAGE_SIZE,
        // A thread reads oldest-first: it is a short exchange you follow forward, not a feed you
        // scroll back through. The top level is the other way round.
        order: threadTs === null ? 'newest' : 'oldest',
        ...(pageParam === undefined ? {} : { cursor: pageParam }),
        ...(threadTs === null ? {} : { threadTs }),
      }),
    // `hasMore` FIRST, then the cursor. A page envelope carries both because they answer
    // different questions (`cursorPageFields` in @lattice/schema says so): `nextCursor` stays
    // meaningful on the last page — it is where a poller would resume when a later write lands —
    // so paging on `nextCursor !== null` alone never terminates. `hasNextPage` would stay true on
    // a fully loaded channel, the "scroll up for older messages" hint would never go away, and
    // reaching the top would spend a round trip discovering there is nothing there.
    //
    // The cursor itself stays opaque. Nothing in this client may look inside it.
    getNextPageParam: (page) => (page.hasMore ? (page.nextCursor ?? undefined) : undefined),
  });
}

export function useDecisions(nodeId: string | null): UseQueryResult<Message[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.decisions(nodeId ?? ''),
    enabled: nodeId !== null,
    queryFn: async () => (await client.chat.decisions(nodeId!, { limit: 25 })).decisions,
  });
}

/** What other channels have said *about* this node. The mention side of a `#path`. */
export function useInboundReferences(nodeId: string | null): UseQueryResult<InboundReference[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.references(nodeId ?? ''),
    enabled: nodeId !== null,
    queryFn: async () => (await client.chat.inboundReferences(nodeId!, { limit: 50 })).references,
  });
}

/**
 * Recent activity from below this node.
 *
 * `descendantsOnly` because the parent's own messages are already on screen in its channel, and
 * the digest exists to show what is happening *elsewhere*. This is a read over the subtree and
 * never a merge — the channel list beside it stays exactly this node's own, whether the flag is
 * on or off.
 */
export function useDigest(
  nodeId: string | null,
  enabled: boolean,
): UseQueryResult<{ entries: DigestEntry[]; digestDescendants: boolean }> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.digest(nodeId ?? ''),
    enabled: nodeId !== null && enabled,
    queryFn: async () => {
      const page = await client.chat.digest(nodeId!, { limit: 40, descendantsOnly: true });
      return { entries: page.entries, digestDescendants: page.digestDescendants };
    },
  });
}

export function useChannelSettings(nodeId: string | null): UseQueryResult<ChannelSettings> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.channelSettings(nodeId ?? ''),
    enabled: nodeId !== null,
    queryFn: () => client.chat.channelSettings(nodeId!),
  });
}

/**
 * Every channel you are behind on, for the whole tree, in one call.
 *
 * One query rather than one per row: the tree can show thousands of rows and the server answers
 * this from the node side in a single statement. The list is capped and unpaginated by design.
 */
export function useUnread(enabled: boolean): UseQueryResult<ChannelUnread[]> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.unread(),
    enabled,
    queryFn: () => client.chat.unread({ limit: 500 }),
    staleTime: 15_000,
  });
}

/**
 * Message hits for the palette, server-side.
 *
 * Deliberately a separate query from the node results, which are answered synchronously out of
 * the in-browser corpus. Nodes must never wait for this: the palette renders its node list on the
 * keystroke and this section fills in underneath when the round trip lands. `enabled` is what
 * keeps an empty box from asking, and the caller debounces the *text* — a debounce on the node
 * half would be latency chosen deliberately, but on a network call it is just manners.
 */
export function useMessageSearch(q: string, enabled: boolean): UseQueryResult<SearchResponse> {
  const { client } = useLattice();
  return useQuery({
    queryKey: queryKeys.messageSearch(q),
    enabled: enabled && q.trim() !== '',
    queryFn: () => client.search(q, { kind: 'message', limit: 20 }),
    staleTime: 30_000,
    retry: false,
  });
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface PostMessageVars {
  channelId: string;
  body: MessageBody;
  threadTs?: string;
  idempotencyKey?: string;
}

export function usePostMessage(): UseMutationResult<PostedMessage, unknown, PostMessageVars> {
  const { client } = useLattice();
  return useMutation({
    mutationFn: (vars: PostMessageVars) =>
      client.chat.post(
        {
          channel: vars.channelId,
          body: vars.body,
          ...(vars.threadTs === undefined ? {} : { threadTs: vars.threadTs }),
        },
        { idempotencyKey: vars.idempotencyKey ?? newIdempotencyKey('post') },
      ),
  });
}

export interface EditMessageVars {
  messageId: string;
  channelId: string;
  threadTs: string | null;
  body: MessageBody;
  idempotencyKey?: string;
}

export function useEditMessage(): UseMutationResult<
  EditedMessage,
  unknown,
  EditMessageVars,
  MessageSnapshot
> {
  const { client } = useLattice();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: EditMessageVars) =>
      client.chat.edit(vars.messageId, vars.body, {
        idempotencyKey: vars.idempotencyKey ?? newIdempotencyKey('edit'),
      }),
    onMutate: (vars) => {
      const snapshot = snapshotMessages(queryClient, vars.channelId, vars.threadTs);
      patchCachedMessage(queryClient, vars, (message) => ({
        ...message,
        body: vars.body,
        editedAt: new Date(),
      }));
      return snapshot;
    },
    onError: (_error, _vars, snapshot) => restoreMessages(queryClient, snapshot),
  });
}

export interface DeleteMessageVars {
  messageId: string;
  channelId: string;
  threadTs: string | null;
  idempotencyKey?: string;
}

export function useDeleteMessage(): UseMutationResult<
  bigint,
  unknown,
  DeleteMessageVars,
  MessageSnapshot
> {
  const { client } = useLattice();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: DeleteMessageVars) =>
      client.chat.delete(vars.messageId, {
        idempotencyKey: vars.idempotencyKey ?? newIdempotencyKey('delete'),
      }),
    onMutate: (vars) => {
      const snapshot = snapshotMessages(queryClient, vars.channelId, vars.threadTs);
      patchCachedMessage(queryClient, vars, (message) => ({ ...message, deletedAt: new Date() }));
      return snapshot;
    },
    onError: (_error, _vars, snapshot) => restoreMessages(queryClient, snapshot),
  });
}

export interface DecideVars {
  messageId: string;
  channelId: string;
  threadTs: string | null;
  decide: boolean;
  note?: string;
  idempotencyKey?: string;
}

/**
 * Promote a message to a Decision, or demote it.
 *
 * Optimistic, and reversible in both directions, which is why this is the one chat write that
 * gets an Undo toast: `undecide` is a real endpoint, so the undo is a server operation rather
 * than a cancelled request. Deleting is not reversible and does not get one.
 */
export function useDecideMessage(): UseMutationResult<
  DecidedMessage,
  unknown,
  DecideVars,
  MessageSnapshot
> {
  const { client } = useLattice();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: DecideVars) => {
      const options = { idempotencyKey: vars.idempotencyKey ?? newIdempotencyKey('decide') };
      return vars.decide
        ? client.chat.decide(
            vars.messageId,
            vars.note === undefined || vars.note === '' ? {} : { note: vars.note },
            options,
          )
        : client.chat.undecide(vars.messageId, options);
    },
    onMutate: (vars) => {
      const snapshot = snapshotMessages(queryClient, vars.channelId, vars.threadTs);
      patchCachedMessage(queryClient, vars, (message) => ({
        ...message,
        isDecision: vars.decide,
        decidedAt: vars.decide ? new Date() : null,
        decisionNote: vars.decide ? (vars.note ?? null) : null,
      }));
      return snapshot;
    },
    onError: (_error, _vars, snapshot) => restoreMessages(queryClient, snapshot),
  });
}

export interface SetDigestVars {
  nodeId: string;
  digestDescendants: boolean;
  idempotencyKey?: string;
}

/**
 * Turn the descendant digest on or off for one node.
 *
 * Optimistic, like every other write here, and for a reason specific to a checkbox: a control
 * that does not move until a socket frame comes back reads as broken rather than as slow, and
 * people click it twice.
 */
export function useSetDigest(): UseMutationResult<
  { settings: ChannelSettings; eventSeq: bigint },
  unknown,
  SetDigestVars,
  ChannelSettings | undefined
> {
  const { client } = useLattice();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: SetDigestVars) =>
      client.chat.setDigest(
        { node: vars.nodeId, digestDescendants: vars.digestDescendants },
        { idempotencyKey: vars.idempotencyKey ?? newIdempotencyKey('digest') },
      ),
    onMutate: (vars) => {
      const key = queryKeys.channelSettings(vars.nodeId);
      const previous = queryClient.getQueryData<ChannelSettings>(key);
      if (previous !== undefined) {
        queryClient.setQueryData<ChannelSettings>(key, {
          ...previous,
          digestDescendants: vars.digestDescendants,
        });
      }
      return previous;
    },
    onError: (_error, vars, previous) => {
      if (previous !== undefined) {
        queryClient.setQueryData(queryKeys.channelSettings(vars.nodeId), previous);
      }
    },
  });
}

/**
 * Mark a channel read.
 *
 * No `messageId`: the server lands the cursor on the newest live message rather than on `now()`,
 * so a message that arrives during the round trip stays unread instead of being silently swallowed
 * by a clock. This is the one write that invalidates on success, because there is no
 * `channel.read` event — a read cursor is per-principal noise on a broadcast log, so nothing comes
 * back over the socket to do it for us.
 */
export function useMarkRead(): UseMutationResult<unknown, unknown, { nodeId: string }> {
  const { client } = useLattice();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { nodeId: string }) => client.chat.markRead({ channel: vars.nodeId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.unread() });
    },
  });
}

// ---------------------------------------------------------------------------
// Optimistic cache surgery
// ---------------------------------------------------------------------------

type QueryClientLike = ReturnType<typeof useQueryClient>;

export interface MessageSnapshot {
  client: QueryClientLike;
  key: readonly unknown[];
  data: InfiniteData<MessagePage> | undefined;
}

function snapshotMessages(
  client: QueryClientLike,
  channelId: string,
  threadTs: string | null,
): MessageSnapshot {
  const key = queryKeys.messages(channelId, threadTs);
  return { client, key, data: client.getQueryData<InfiniteData<MessagePage>>(key) };
}

function restoreMessages(client: QueryClientLike, snapshot: MessageSnapshot | undefined): void {
  if (snapshot === undefined) return;
  snapshot.client.setQueryData(snapshot.key, snapshot.data);
}

/** Rewrite one message wherever it sits in the loaded pages, leaving the pagination alone. */
function patchCachedMessage(
  client: QueryClientLike,
  vars: { messageId: string; channelId: string; threadTs: string | null },
  update: (message: Message) => Message,
): void {
  client.setQueryData<InfiniteData<MessagePage>>(
    queryKeys.messages(vars.channelId, vars.threadTs),
    (current) =>
      current === undefined
        ? current
        : {
            ...current,
            pages: current.pages.map((page) => ({
              ...page,
              messages: page.messages.map((message) =>
                message.id === vars.messageId ? update(message) : message,
              ),
            })),
          },
  );
}
