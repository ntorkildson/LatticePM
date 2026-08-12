import { useState } from 'react';
import { useDecisions } from '../../api/chat.js';
import { bodyText } from '../../lib/message-body.js';
import { nodeHref } from '../../lib/router.js';
import { MessageText, Timestamp, useAuthors } from './format.js';

/**
 * The node's pinned Decisions, above its conversation.
 *
 * A Decision is a message promoted, never a second kind of thing — it keeps its author, its
 * timestamp, and its place in the channel, and this strip is a second view of the same rows. That
 * is why it sits *above* the messages rather than in the sidebar: what has been settled is the
 * first thing you need on arriving, and the argument that produced it is directly below.
 *
 * Collapsed to the most recent by default. A node with eleven Decisions has a history worth
 * keeping and a top-of-pane that should still be readable.
 */
const COLLAPSED = 2;

export function Decisions({ nodeId }: { nodeId: string }): React.JSX.Element | null {
  const decisions = useDecisions(nodeId);
  const authors = useAuthors();
  const [expanded, setExpanded] = useState(false);

  const all = (decisions.data ?? []).filter((message) => message.deletedAt === null);
  if (all.length === 0) return null;

  const shown = expanded ? all : all.slice(0, COLLAPSED);

  return (
    <section
      data-testid="decisions"
      aria-label="Pinned decisions"
      className="shrink-0 border-b border-line bg-surface-1"
    >
      <div className="flex items-baseline gap-2 px-3 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
        Decisions
        <span className="font-normal normal-case tracking-normal">({all.length})</span>
        {all.length > COLLAPSED && (
          <button
            type="button"
            className="ml-auto font-normal normal-case tracking-normal hover:text-ink"
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? 'show fewer' : `show all ${all.length}`}
          </button>
        )}
      </div>
      <ul className="px-3 pb-2">
        {shown.map((message) => (
          <li
            key={message.id}
            data-testid="pinned-decision"
            data-message-id={message.id}
            className="mt-1 border-l-2 border-accent pl-2"
          >
            <p className="text-[13px] text-ink">
              <MessageText text={bodyText(message.body)} />
            </p>
            <div className="flex items-baseline gap-2 text-[11px] text-ink-faint">
              <span>{authors(message.decidedBy ?? message.authorId)?.handle ?? 'someone'}</span>
              {message.decidedAt !== null && <Timestamp at={message.decidedAt} />}
              {message.decisionNote !== null && <span>· {message.decisionNote}</span>}
              <a
                href={nodeHref(nodeId, { message: message.id })}
                className="ml-auto hover:text-accent"
              >
                in context
              </a>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
