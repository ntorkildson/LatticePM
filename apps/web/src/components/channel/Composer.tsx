import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  applyMention,
  mentionCandidates,
  mentionTokenAt,
  type MentionToken,
  type ResolvedMention,
} from '../../lib/mentions.js';
import { useLattice } from '../../state/lattice.js';

/**
 * The composer.
 *
 * One textarea and a `#` menu, and the interesting half is the menu.
 *
 * **`#` autocomplete costs nothing.** The suggestions come out of the `LocalNodeProvider` this
 * app already keeps synced — the same corpus the ⌘K palette searches, the same synchronous
 * `querySync` call, no request per keystroke and no second index to keep current. That is the
 * whole reason a mention can be offered on the first character: the answer is already in the
 * browser. The menu also stays correct while it is open when somebody else creates a node,
 * because the corpus is live and the memo watches `corpusVersion`.
 *
 * **Enter sends, Shift+Enter is a newline** — chat convention — *except* while the menu is open,
 * where Enter and Tab accept the highlighted path. Sending a message that says `#Game.Inv`
 * because the menu swallowed a keystroke would be worse than either.
 *
 * The menu never blocks typing: it is a suggestion over text that is already valid. Typing the
 * whole path by hand and never opening the menu produces exactly the same message.
 */

const MAX_CANDIDATES = 8;

export function Composer({
  placeholder,
  submitLabel,
  autoFocus = false,
  pending,
  onSubmit,
  onCancel,
}: {
  placeholder: string;
  submitLabel: string;
  autoFocus?: boolean;
  pending: boolean;
  onSubmit: (text: string) => void;
  onCancel?: () => void;
}): React.JSX.Element {
  const { searchIndex, corpusVersion } = useLattice();
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  /** Set when a selection rewrites the text, so the caret lands after the inserted path. */
  const pendingCaret = useRef<number | null>(null);

  useEffect(() => {
    if (autoFocus) areaRef.current?.focus();
  }, [autoFocus]);

  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    areaRef.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [text]);

  const token: MentionToken | null = dismissed ? null : mentionTokenAt(text, caret);
  const tokenQuery = token?.query ?? null;
  const candidates: ResolvedMention[] = useMemo(
    () => (tokenQuery === null ? [] : mentionCandidates(searchIndex, tokenQuery, MAX_CANDIDATES)),
    // `corpusVersion` looks unused and is the dependency that matters: the provider is mutable
    // and never changes identity, so this counter is the only signal that a node appeared while
    // the menu was open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [searchIndex, tokenQuery, corpusVersion],
  );
  const open = token !== null && candidates.length > 0;
  const active = candidates[Math.min(cursor, candidates.length - 1)];

  const sync = (element: HTMLTextAreaElement): void => {
    setText(element.value);
    setCaret(element.selectionStart);
    setDismissed(false);
    setCursor(0);
  };

  const accept = (choice: ResolvedMention | undefined): void => {
    if (token === null || choice === undefined) return;
    const next = applyMention(text, token, choice.path);
    setText(next.text);
    setCaret(next.caret);
    pendingCaret.current = next.caret;
    setCursor(0);
  };

  const send = (): void => {
    const trimmed = text.trim();
    if (trimmed === '' || pending) return;
    onSubmit(trimmed);
    setText('');
    setCaret(0);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    // The tree and the palette both listen on `window`; a composer that let its keys through
    // would archive a node every time somebody pressed backspace in a sentence.
    event.stopPropagation();

    if (open) {
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault();
          setCursor((current) => Math.min(current + 1, candidates.length - 1));
          return;
        case 'ArrowUp':
          event.preventDefault();
          setCursor((current) => Math.max(current - 1, 0));
          return;
        case 'Tab':
        case 'Enter':
          event.preventDefault();
          accept(active);
          return;
        case 'Escape':
          event.preventDefault();
          setDismissed(true);
          return;
        default:
          break;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      send();
      return;
    }
    if (event.key === 'Escape' && onCancel !== undefined) {
      event.preventDefault();
      onCancel();
    }
  };

  return (
    <form
      data-testid="composer"
      className="relative border-t border-line bg-surface-1 px-3 py-2"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      {open && (
        <ul
          role="listbox"
          aria-label="Node paths"
          data-testid="mention-menu"
          className="absolute bottom-full left-3 z-30 mb-1 max-h-64 w-[min(420px,80%)] overflow-auto rounded border border-line bg-surface-2 py-1 shadow-2xl"
        >
          {candidates.map((candidate, index) => (
            <li key={candidate.id}>
              <button
                type="button"
                role="option"
                aria-selected={candidate.id === active?.id}
                data-testid="mention-option"
                data-path={candidate.path}
                // `mousedown`, not `click`: the textarea would blur first and the menu would be
                // gone before the click landed.
                onMouseDown={(event) => {
                  event.preventDefault();
                  accept(candidate);
                  areaRef.current?.focus();
                }}
                onMouseMove={() => setCursor(index)}
                className={`flex w-full items-baseline gap-2 px-2 py-1 text-left ${
                  candidate.id === active?.id ? 'bg-surface-3' : 'hover:bg-surface-3'
                }`}
              >
                <span className="truncate font-mono text-[12px] text-accent">
                  #{candidate.path}
                </span>
                <span className="truncate text-[11px] text-ink-faint">{candidate.title}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <textarea
        ref={areaRef}
        data-testid="composer-input"
        aria-label={placeholder}
        placeholder={placeholder}
        rows={2}
        value={text}
        disabled={pending}
        onChange={(event) => sync(event.currentTarget)}
        onKeyUp={(event) => setCaret(event.currentTarget.selectionStart)}
        onClick={(event) => setCaret(event.currentTarget.selectionStart)}
        onKeyDown={onKeyDown}
        className="w-full resize-y rounded border border-line bg-surface px-2 py-1.5 text-ink outline-none focus:border-accent disabled:opacity-50"
      />

      <div className="mt-1 flex items-center gap-3 text-[11px] text-ink-faint">
        <button
          type="submit"
          disabled={pending || text.trim() === ''}
          className="rounded border border-line bg-surface-2 px-2 py-0.5 text-ink hover:bg-surface-3 disabled:opacity-40"
        >
          {submitLabel}
        </button>
        {onCancel !== undefined && (
          <button type="button" className="hover:text-ink" onClick={onCancel}>
            Cancel
          </button>
        )}
        <span>
          Enter sends · Shift+Enter for a newline · <kbd>#</kbd> mentions a node
        </span>
      </div>
    </form>
  );
}
