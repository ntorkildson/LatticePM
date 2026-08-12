import { useChannelSettings, useDigest, useSetDigest } from '../../api/chat.js';
import { describeError } from '../../lib/errors.js';
import { bodyText } from '../../lib/message-body.js';
import { nodeHref } from '../../lib/router.js';
import { useToasts } from '../toast.js';
import { MessageText, Timestamp, useAuthors } from './format.js';

/**
 * Recent activity from the channels below this one.
 *
 * **A view, never a merge.** Nothing here is copied into this node's channel, and this node's
 * channel does not change when the flag goes on — the list next door stays exactly its own
 * messages. That separation is the whole reason the digest is safe to have: if it merged, posting
 * into a parent and posting into a child would stop being different acts, and the tree would
 * quietly become a board with extra steps.
 *
 * **Opt-in per node.** An ancestor near the root has everything underneath it, and a digest that
 * was on by default there would be a firehose nobody asked for. The toggle is here rather than in
 * a settings screen because this is the only place the answer to "should this be on" is visible.
 */
export function DigestView({ nodeId }: { nodeId: string }): React.JSX.Element {
  const settings = useChannelSettings(nodeId);
  const on = settings.data?.digestDescendants ?? false;
  const digest = useDigest(nodeId, true);
  const setDigest = useSetDigest();
  const authors = useAuthors();
  const toasts = useToasts();

  const toggle = (): void => {
    const next = !on;
    setDigest.mutate(
      { nodeId, digestDescendants: next },
      {
        onError: (error) => toasts.push({ tone: 'error', message: describeError(error) }),
        onSuccess: () =>
          toasts.push({
            tone: 'info',
            message: next
              ? 'Descendant digest on for this node.'
              : 'Descendant digest off for this node.',
            action: {
              label: 'Undo',
              run: () => setDigest.mutate({ nodeId, digestDescendants: !next }),
            },
          }),
      },
    );
  };

  const entries = digest.data?.entries ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-line px-3 py-1.5 text-[11px]">
        <label className="flex items-center gap-1.5 text-ink-dim">
          <input
            type="checkbox"
            data-testid="digest-toggle"
            checked={on}
            disabled={settings.isLoading || setDigest.isPending}
            onChange={toggle}
          />
          show descendant activity on this node
        </label>
        <span className="ml-auto text-ink-faint">
          {on ? 'on' : 'off'} · this node&rsquo;s own channel is unaffected either way
        </span>
      </div>

      {!on && (
        <p className="px-3 py-2 text-[12px] text-ink-faint" data-testid="digest-off">
          The digest is off for this node. What follows is what it would show — a read over
          everything below <em>this</em> node, never folded into its channel.
        </p>
      )}

      {digest.isLoading && <p className="p-3 text-ink-dim">Loading…</p>}
      {digest.isError && (
        <p className="p-3 text-danger" role="alert">
          {describeError(digest.error)}
        </p>
      )}
      {!digest.isLoading && entries.length === 0 && (
        <p className="p-3 text-[12px] text-ink-faint">Nothing has been said below this node.</p>
      )}

      <ul data-testid="digest-entries" className="min-h-0 flex-1 overflow-auto">
        {entries.map(({ message, channel }) => (
          <li
            key={message.id}
            data-testid="digest-entry"
            data-channel-path={channel.path}
            className="border-b border-line px-3 py-2 last:border-b-0"
          >
            <div className="flex items-baseline gap-2 text-[12px]">
              <span className="font-medium text-ink">
                {authors(message.authorId)?.handle ?? 'someone'}
              </span>
              <span className="text-ink-faint">in</span>
              <a
                href={nodeHref(channel.path)}
                className="truncate font-mono text-[11px] text-accent hover:underline"
              >
                {channel.path}
              </a>
              <Timestamp at={message.createdAt} />
              {message.isDecision && (
                <span className="rounded bg-accent-dim px-1 text-[10px] uppercase">decision</span>
              )}
            </div>
            <p className="mt-0.5 text-[13px] text-ink">
              <MessageText text={bodyText(message.body)} />
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}
