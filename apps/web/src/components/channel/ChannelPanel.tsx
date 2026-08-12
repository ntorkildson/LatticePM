import { useEffect, useRef } from 'react';
import type { Node } from '@lattice/schema';
import { useInboundReferences, useMarkRead, useUnread } from '../../api/chat.js';
import { nodeHref, useNavigate, type NodeView } from '../../lib/router.js';
import { useLattice } from '../../state/lattice.js';
import { Decisions } from './Decisions.js';
import { DigestView } from './DigestView.js';
import { InboundReferences } from './InboundReferences.js';
import { MessageList } from './MessageList.js';

/**
 * A node's conversation, in the pane beside the tree.
 *
 * The tree never moves for this. It is always mounted and virtualised at a fixed row height, and
 * the route only ever changes what sits next to it — so opening a channel keeps every bit of
 * scroll position, expansion, and loaded level the tree had a moment ago. That property is worth
 * more than any layout this could have had instead, and it is why the channel lives inside the
 * node pane rather than in a drawer or a third column of its own.
 *
 * Three views, and the separation between them is deliberate rather than cosmetic:
 *
 *   - **Channel** — this node's own messages. Only ever its own.
 *   - **Mentions** — what other channels have said about this node. Arrives, rather than being
 *     gone and read.
 *   - **Digest** — a read over the descendants, opt-in, never merged into the channel.
 *
 * A channel is a node's conversation and nothing more. There are no columns, no lanes, no
 * statuses on a message and no ordering anybody can drag: the work already has a shape and it is
 * the tree on the left.
 */

const VIEWS: { key: NodeView; label: string }[] = [
  { key: 'channel', label: 'Channel' },
  { key: 'mentions', label: 'Mentions' },
  { key: 'digest', label: 'Digest' },
];

export function ChannelPanel({
  node,
  view,
  highlightMessageId,
}: {
  node: Node;
  view: NodeView;
  highlightMessageId: string | null;
}): React.JSX.Element {
  const navigate = useNavigate();
  const { authPhase } = useLattice();
  const mentions = useInboundReferences(node.id);
  const unread = useUnread(authPhase === 'in');
  const markRead = useMarkRead();

  const behind = (unread.data ?? []).find((entry) => entry.channelId === node.id)?.unread ?? 0;

  /**
   * Reading a channel marks it read.
   *
   * Keyed on the node *and* the unread count, so arriving clears it and a message landing while
   * you sit here clears it again — a badge that stayed lit on the channel you are looking at is
   * a badge people learn to ignore. Guarded by a ref because `markRead` is a mutation and firing
   * it on every render would be a write loop.
   */
  const lastMarked = useRef<string>('');
  useEffect(() => {
    if (view !== 'channel' || behind === 0) return;
    const key = `${node.id}:${behind}`;
    if (lastMarked.current === key) return;
    lastMarked.current = key;
    markRead.mutate({ nodeId: node.id });
    // `markRead` is a stable mutation object from TanStack Query; including it would re-run this
    // on every render of a mutating component.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id, behind, view]);

  const mentionCount = (mentions.data ?? []).length;

  return (
    <section
      data-testid="channel"
      data-node-id={node.id}
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded border border-line bg-surface"
    >
      <div
        role="tablist"
        aria-label="Channel views"
        className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1"
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          const index = VIEWS.findIndex((entry) => entry.key === view);
          const next =
            VIEWS[(index + (event.key === 'ArrowRight' ? 1 : VIEWS.length - 1)) % VIEWS.length]!;
          navigate(nodeHref(node.path, { view: next.key }));
        }}
      >
        {VIEWS.map((entry) => (
          <a
            key={entry.key}
            role="tab"
            aria-selected={entry.key === view}
            tabIndex={entry.key === view ? 0 : -1}
            data-testid={`tab-${entry.key}`}
            href={nodeHref(node.path, { view: entry.key })}
            className={`rounded px-2 py-0.5 text-[12px] ${
              entry.key === view
                ? 'bg-surface-3 text-ink'
                : 'text-ink-dim hover:bg-surface-2 hover:text-ink'
            }`}
          >
            {entry.label}
            {entry.key === 'mentions' && mentionCount > 0 && (
              <span
                data-testid="mention-count"
                className="ml-1.5 rounded bg-accent-dim px-1 text-[10px] text-ink"
              >
                {mentionCount}
              </span>
            )}
            {entry.key === 'channel' && behind > 0 && (
              <span
                data-testid="channel-unread"
                className="ml-1.5 rounded bg-accent px-1 text-[10px] text-surface"
              >
                {behind}
              </span>
            )}
          </a>
        ))}
        <span className="ml-auto truncate font-mono text-[10px] text-ink-faint">
          channel.id = node.id
        </span>
      </div>

      {view === 'channel' && (
        <>
          <Decisions nodeId={node.id} />
          <MessageList nodeId={node.id} highlightMessageId={highlightMessageId} />
        </>
      )}
      {view === 'mentions' && <InboundReferences nodeId={node.id} />}
      {view === 'digest' && <DigestView nodeId={node.id} />}
    </section>
  );
}
