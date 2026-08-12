import { useInboundReferences } from '../../api/chat.js';
import { bodyText } from '../../lib/message-body.js';
import { describeError } from '../../lib/errors.js';
import { nodeHref } from '../../lib/router.js';
import { MessageText, Timestamp, useAuthors } from './format.js';

/**
 * What the rest of the tree has said *about* this node.
 *
 * This is the half of a `#path` reference that makes it worth having. A mention is written in one
 * channel and read in another; without this view the only way to find out somebody blocked their
 * work on your node would be to go and read their channel, which nobody does.
 *
 * Every row names the channel it came from and links there, because the conversation continues
 * where it started. Answering a mention in the mentioned node's own channel would split one
 * discussion across two places, which is exactly what a reference exists to avoid.
 */
export function InboundReferences({ nodeId }: { nodeId: string }): React.JSX.Element {
  const references = useInboundReferences(nodeId);
  const authors = useAuthors();

  if (references.isLoading) return <p className="p-3 text-ink-dim">Loading mentions…</p>;
  if (references.isError) {
    return (
      <p className="p-3 text-danger" role="alert">
        {describeError(references.error)}
      </p>
    );
  }

  const rows = references.data ?? [];
  if (rows.length === 0) {
    return (
      <p className="p-3 text-[12px] text-ink-faint" data-testid="mentions-empty">
        Nothing anywhere in the tree mentions this node yet. Type <code>#{'{path}'}</code> in any
        channel and it will arrive here.
      </p>
    );
  }

  return (
    <ul data-testid="inbound-references" className="min-h-0 flex-1 overflow-auto">
      {rows.map(({ reference, message, source }) => (
        <li
          key={reference.id}
          data-testid="inbound-reference"
          data-source-path={source.path}
          className="border-b border-line px-3 py-2 last:border-b-0"
        >
          <div className="flex items-baseline gap-2 text-[12px]">
            <span className="font-medium text-ink">
              {authors(message.authorId)?.handle ?? 'someone'}
            </span>
            <span className="text-ink-faint">in</span>
            <a
              href={nodeHref(source.path)}
              className="truncate font-mono text-[11px] text-accent hover:underline"
            >
              {source.path}
            </a>
            <Timestamp at={reference.createdAt} />
          </div>
          <p className="mt-0.5 text-[13px] text-ink">
            {message.deletedAt === null ? (
              <MessageText text={bodyText(message.body)} />
            ) : (
              <span className="italic text-ink-faint">message deleted</span>
            )}
          </p>
          <a
            href={nodeHref(source.path, { message: message.id })}
            className="text-[11px] text-ink-faint hover:text-accent"
          >
            open in {source.path}
          </a>
        </li>
      ))}
    </ul>
  );
}
