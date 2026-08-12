import { useState } from 'react';
import type { Message } from '@lattice/sdk';
import { bodyText } from '../../lib/message-body.js';
import { MessageText, Timestamp, useAuthors } from './format.js';

/**
 * One message.
 *
 * The affordances are the interesting part, because each one encodes a rule the backend enforces
 * and the UI would otherwise let somebody discover by being refused:
 *
 * - **Edit is the author's own, and only the author's** — no role overrides it, including admin.
 *   Editing somebody else's message would put words in their mouth in a log everyone treats as a
 *   record of who said what. So the button is not there for anyone else, rather than there and
 *   answered with a 403.
 * - **Delete is the author's, or an admin's.** Moderation has to be possible. It is not undoable
 *   — there is no un-delete endpoint, deliberately — so it is the one action here that asks
 *   twice instead of offering an Undo afterwards.
 * - **Decide is `write` on the node, not `post`.** A contractor may argue in a channel they hold
 *   no grant on and may not declare the outcome there. The button is shown and the refusal is a
 *   toast, because "why can I not do this" is a better question to be able to ask than "where did
 *   that option go" — and unlike edit, this one is about power rather than about identity.
 *
 * A deleted message keeps its place and loses its text. The body survives on the server precisely
 * so a thread hanging off it stays readable, but showing it here would make the deletion
 * cosmetic.
 */
export function MessageView({
  message,
  isMine,
  canModerate,
  highlighted,
  replyCount,
  threadOpen,
  onEdit,
  onDelete,
  onDecide,
  onReply,
}: {
  message: Message;
  isMine: boolean;
  canModerate: boolean;
  highlighted: boolean;
  /** Null when nothing has counted them; a number once a thread has been loaded. */
  replyCount: number | null;
  threadOpen: boolean;
  onEdit: ((text: string) => void) | null;
  onDelete: (() => void) | null;
  onDecide: ((decide: boolean) => void) | null;
  onReply: (() => void) | null;
}): React.JSX.Element {
  const authors = useAuthors();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const author = authors(message.authorId);
  const text = bodyText(message.body);
  const deleted = message.deletedAt !== null;

  return (
    <div
      data-testid="message"
      data-message-id={message.id}
      data-decision={message.isDecision ? 'true' : 'false'}
      className={`group relative px-3 py-1.5 ${
        highlighted ? 'bg-accent-dim/30' : 'hover:bg-surface-1'
      } ${message.isDecision ? 'border-l-2 border-accent pl-[10px]' : 'border-l-2 border-transparent pl-[10px]'}`}
    >
      <div className="flex items-baseline gap-2 text-[12px]">
        <span className="font-medium text-ink">{author?.handle ?? 'someone'}</span>
        <Timestamp at={message.createdAt} />
        {message.editedAt !== null && !deleted && (
          <span className="text-[10px] text-ink-faint" title={message.editedAt.toLocaleString()}>
            edited
          </span>
        )}
        {message.isDecision && !deleted && (
          <span
            data-testid="decision-badge"
            className="rounded bg-accent-dim px-1 text-[10px] uppercase tracking-wide text-ink"
          >
            decision
          </span>
        )}
        {message.supersededBy !== null && (
          <span className="text-[10px] text-ink-faint">superseded</span>
        )}

        <span className="ml-auto hidden shrink-0 items-center gap-1 group-hover:flex group-focus-within:flex">
          {!deleted && onReply !== null && (
            <Action label="Reply in a thread" onClick={onReply}>
              reply
            </Action>
          )}
          {!deleted && onDecide !== null && (
            <Action
              label={message.isDecision ? 'Demote from Decision' : 'Promote to Decision'}
              testId={message.isDecision ? 'undecide' : 'decide'}
              onClick={() => onDecide(!message.isDecision)}
            >
              {message.isDecision ? 'undecide' : 'decide'}
            </Action>
          )}
          {!deleted && isMine && onEdit !== null && (
            <Action
              label="Edit"
              testId="edit-message"
              onClick={() => {
                setDraft(text);
                setEditing(true);
              }}
            >
              edit
            </Action>
          )}
          {!deleted && (isMine || canModerate) && onDelete !== null && (
            <Action
              label={confirmingDelete ? 'Confirm delete' : 'Delete'}
              testId="delete-message"
              onClick={() => {
                if (confirmingDelete) {
                  onDelete();
                  setConfirmingDelete(false);
                } else {
                  setConfirmingDelete(true);
                }
              }}
            >
              {confirmingDelete ? 'really?' : 'delete'}
            </Action>
          )}
        </span>
      </div>

      {deleted ? (
        <p className="text-[13px] italic text-ink-faint">message deleted</p>
      ) : editing ? (
        <form
          className="mt-1 flex flex-col gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = draft.trim();
            setEditing(false);
            if (trimmed !== '' && trimmed !== text) onEdit?.(trimmed);
          }}
        >
          <textarea
            autoFocus
            aria-label="Edit message"
            data-testid="edit-input"
            rows={2}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === 'Escape') setEditing(false);
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            className="w-full resize-y rounded border border-accent bg-surface px-2 py-1 outline-none"
          />
          <div className="flex gap-2 text-[11px]">
            <button type="submit" className="text-accent hover:underline">
              Save
            </button>
            <button
              type="button"
              className="text-ink-faint hover:text-ink"
              onClick={() => setEditing(false)}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <p className="text-[13px] text-ink">
          <MessageText text={text} />
        </p>
      )}

      {message.isDecision && message.decisionNote !== null && !deleted && (
        <p className="mt-0.5 text-[11px] text-ink-dim">— {message.decisionNote}</p>
      )}

      {onReply !== null && (replyCount === null ? threadOpen : replyCount > 0 || threadOpen) && (
        <button
          type="button"
          data-testid="thread-toggle"
          className="mt-0.5 text-[11px] text-accent hover:underline"
          onClick={onReply}
        >
          {threadOpen
            ? 'hide thread'
            : replyCount === null || replyCount === 0
              ? 'thread'
              : `${replyCount} ${replyCount === 1 ? 'reply' : 'replies'}`}
        </button>
      )}
    </div>
  );
}

function Action({
  label,
  testId,
  onClick,
  children,
}: {
  label: string;
  testId?: string;
  onClick: () => void;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      {...(testId === undefined ? {} : { 'data-testid': testId })}
      onClick={onClick}
      className="rounded px-1 text-[11px] text-ink-faint hover:bg-surface-3 hover:text-ink"
    >
      {children}
    </button>
  );
}
