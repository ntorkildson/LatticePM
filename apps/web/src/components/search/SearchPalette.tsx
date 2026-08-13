import { useEffect, useMemo, useRef, useState } from 'react';
import { parseQuery, type SearchResult } from '@lattice/search';
import type { SearchResponse } from '@lattice/sdk';
import { useMessageSearch } from '../../api/chat.js';
import { highlightSpans } from '../../lib/highlight.js';
import { nodeHref, useNavigate } from '../../lib/router.js';
import { describeUnsupported, SYNTAX_HELP, wantsArchived } from '../../lib/query-help.js';
import { readJson, STORAGE_KEYS, writeJson } from '../../lib/storage.js';
import { useLattice } from '../../state/lattice.js';
import { ParseErrors, QueryUnderlay } from './QueryField.js';
import { SaveAsLens } from './SaveAsLens.js';

/**
 * The command palette.
 *
 * This is the primary way to get anywhere, so everything here is arranged around the first
 * keystroke being useful:
 *
 * **It never waits.** `querySync` runs against the in-memory corpus on every keystroke — no
 * debounce, no request, no `isLoading`. A debounce would be latency we chose to add, and the
 * measured cost of a query over twenty thousand nodes is a couple of milliseconds with a limit
 * set, which is why the limit is never omitted.
 *
 * **A typo narrows, it never blanks.** `parseQuery` is the forgiving entry point: a term it
 * cannot understand is dropped and reported with a source range, and the rest of the query still
 * runs. The bad token is underlined in place and the results stay on screen.
 *
 * **It says what it did not do.** Clauses the local index cannot evaluate are listed rather than
 * folded into the answer. `lens:Lens.UI` is the standing example and it is deliberate: resolving
 * a lens reference means reading a row, and the local provider has no connection to anything, so
 * it declares the clause `unsupported` and passes it through. Answering it here would mean a
 * round trip in front of a keystroke, which is the one thing this palette refuses to do — so the
 * note is the answer, and the lens's own page is where that query is actually run.
 *
 * **A query can become a lens without leaving the box.** ⌘↵ turns what you just typed into a
 * node with a path, a channel and a conversation. That is the moment a filter somebody re-types
 * every morning stops being transient, and it should cost one keystroke or nobody will do it.
 *
 * **Messages are here too, and they are a separate list.** Nodes are answered out of the corpus
 * in this browser; messages have to come from the server, because their volume grows without
 * bound and nothing sane ships them all to a client. So they arrive in their own section,
 * underneath, on their own schedule, and the node half never waits for them — the one thing that
 * would ruin this palette is a network round trip in front of the first keystroke. The message
 * query is debounced and the node query is not, which is the honest asymmetry: a debounce on a
 * synchronous scan is latency chosen deliberately, and on a request it is manners.
 */

const RESULT_LIMIT = 60;
const HISTORY_LIMIT = 8;
/** Long enough that typing a word is one request, short enough to feel immediate. */
const MESSAGE_DEBOUNCE_MS = 180;

/**
 * A message hit off the wire.
 *
 * Narrowed from the API's `SearchResult`, which is the union of both kinds and therefore has a
 * nullable path and an optional `channelId`. Once `kind` is `'message'` the channel id is the
 * thing that makes the hit navigable, so it is worth having a name for that shape.
 */
type MessageHit = SearchResponse['results'][number] & { kind: 'message' };

export function SearchPalette({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { searchIndex, corpusVersion, indexPhase, indexCount } = useLattice();
  const navigate = useNavigate();

  const [source, setSource] = useState('');
  const [cursor, setCursor] = useState(0);
  const [showHelp, setShowHelp] = useState(() => readJson<boolean>(STORAGE_KEYS.syntaxHelp, false));
  const [history, setHistory] = useState<string[]>(() =>
    readJson<string[]>(STORAGE_KEYS.searchHistory, []),
  );
  const [savingLens, setSavingLens] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const parsed = useMemo(() => parseQuery(source), [source]);

  const outcome = useMemo(() => {
    const started = performance.now();
    const { results, unsupported } = searchIndex.querySync(parsed.query, {
      // Always a limit: the provider selects the top N instead of sorting the whole corpus, and
      // that is the difference between a couple of milliseconds and a visible hitch.
      limit: RESULT_LIMIT,
      includeArchived: wantsArchived(parsed.query),
    });
    return { results, unsupported, elapsedMs: performance.now() - started };
    // `corpusVersion` looks unused to the linter and is the dependency that matters: the index is
    // mutable, so nothing about `searchIndex` changes identity when a delta lands. This counter is
    // the only signal that the corpus moved, and it is how an open palette reflects somebody
    // else's edit without a refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchIndex, parsed.query, corpusVersion]);

  useEffect(() => {
    setCursor(0);
    // Editing the query abandons a half-filled save form. The form's title is derived from the
    // query it was opened on, so leaving it up would offer to save one thing under another
    // thing's name.
    setSavingLens(false);
  }, [source]);

  /**
   * The debounced copy of the query, and the only thing the server ever sees.
   *
   * `source` drives the node list synchronously; this lags it by a few frames and drives the
   * message list. Two separate pieces of state is what makes "nodes never wait" a property of the
   * code rather than a hope.
   */
  const [messageQuery, setMessageQuery] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setMessageQuery(source), MESSAGE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [source]);

  const messages = useMessageSearch(messageQuery, messageQuery.trim() !== '');
  const messageResults: MessageHit[] = useMemo(
    () =>
      (messages.data?.results ?? []).filter(
        (result): result is MessageHit => result.kind === 'message',
      ),
    [messages.data],
  );

  /**
   * One cursor over both lists, nodes first.
   *
   * The two halves are genuinely different types — a node hit comes from the local provider and
   * a message hit off the wire, and only the second has a nullable path and a channel id — so
   * they are not merged into one array to flatter the arrow keys. Selection is an index over the
   * concatenation and `commitAt` decides which list it landed in. A palette with two independent
   * selections would be two palettes, and the reader would have to know which one Enter meant.
   */
  const total = outcome.results.length + messageResults.length;

  const remember = (): void => {
    const next = [source, ...history.filter((entry) => entry !== source)]
      .filter((entry) => entry.trim() !== '')
      .slice(0, HISTORY_LIMIT);
    setHistory(next);
    writeJson(STORAGE_KEYS.searchHistory, next);
  };

  const commit = (result: SearchResult | undefined): void => {
    if (result === undefined) return;
    remember();
    navigate(nodeHref(result.id));
    onClose();
  };

  /** A message hit opens its channel and reveals the message. `channel.id IS node.id`. */
  const commitMessage = (hit: MessageHit | undefined): void => {
    if (hit === undefined || hit.channelId === undefined) return;
    remember();
    navigate(nodeHref(hit.channelId, { message: hit.id }));
    onClose();
  };

  const commitAt = (index: number): void => {
    if (index < outcome.results.length) commit(outcome.results[index]);
    else commitMessage(messageResults[index - outcome.results.length]);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        onClose();
        return;
      case 'ArrowDown':
        event.preventDefault();
        setCursor((current) => Math.min(current + 1, total - 1));
        return;
      case 'ArrowUp':
        event.preventDefault();
        setCursor((current) => Math.max(current - 1, 0));
        return;
      case 'Home':
        if (!event.shiftKey) return;
        event.preventDefault();
        setCursor(0);
        return;
      case 'Enter':
        event.preventDefault();
        // ⌘↵ / Ctrl+↵ saves the query you just typed as a lens instead of opening a result. The
        // same key, one modifier apart, because they are the same intent at two commitments: go
        // and look at this, or keep this question.
        if (event.metaKey || event.ctrlKey) {
          if (source.trim() !== '' && parsed.errors.length === 0) setSavingLens(true);
          return;
        }
        commitAt(cursor);
        return;
      default:
        return;
    }
  };

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [cursor, outcome.results, messageResults]);

  const unsupportedNotes = describeUnsupported(outcome.unsupported);

  return (
    <div
      className="fixed inset-0 z-40 flex items-start justify-center bg-black/50 pt-[8vh]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      data-testid="search-overlay"
    >
      <div className="flex max-h-[80vh] w-[min(760px,92vw)] flex-col overflow-hidden rounded-lg border border-line bg-surface-1 shadow-2xl">
        <div className="relative border-b border-line">
          <QueryUnderlay source={source} errors={parsed.errors} />
          <input
            ref={inputRef}
            data-testid="search-input"
            aria-label="Search nodes"
            role="combobox"
            aria-expanded
            aria-controls="search-results"
            autoComplete="off"
            spellCheck={false}
            value={source}
            onChange={(event) => setSource(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search everything — substring by default, /regex/, path:, is:, state:, kind:"
            className="relative w-full bg-transparent px-4 py-3 font-mono text-[14px] text-ink caret-accent outline-none placeholder:text-ink-faint"
          />
        </div>

        <div className="flex items-center justify-between border-b border-line px-4 py-1 text-[11px] text-ink-faint">
          <span data-testid="search-stats">
            {outcome.results.length === RESULT_LIMIT ? `${RESULT_LIMIT}+` : outcome.results.length}{' '}
            of {indexCount} nodes · {outcome.elapsedMs.toFixed(1)} ms
            {indexPhase !== 'live' && ` · index ${indexPhase}`}
          </span>
          <span className="flex items-center gap-3">
            {/*
              The moment a filter becomes a thing with a home. It is one keystroke from the box —
              ⌘↵ — and a button as well, because a shortcut nobody can see is a shortcut nobody
              finds. Offered only when there is a query to save and it parses: a lens whose query
              could not compile is refused by the server, and offering the action anyway would be
              inviting somebody to press a button that cannot work.
            */}
            {source.trim() !== '' && parsed.errors.length === 0 && (
              <button
                type="button"
                data-testid="save-as-lens"
                className="hover:text-ink"
                onClick={() => setSavingLens((current) => !current)}
              >
                {savingLens ? (
                  'cancel'
                ) : (
                  <>
                    save as lens <kbd className="rounded bg-surface-3 px-1 text-[10px]">⌘↵</kbd>
                  </>
                )}
              </button>
            )}
            <button
              type="button"
              className="hover:text-ink"
              onClick={() => {
                const next = !showHelp;
                setShowHelp(next);
                writeJson(STORAGE_KEYS.syntaxHelp, next);
              }}
            >
              {showHelp ? 'hide syntax' : 'syntax'}
            </button>
          </span>
        </div>

        <ParseErrors errors={parsed.errors} />

        {savingLens && (
          <SaveAsLens
            query={source.trim()}
            onCancel={() => setSavingLens(false)}
            onSaved={(lens) => {
              remember();
              onClose();
              navigate(nodeHref(lens.node.id));
            }}
          />
        )}

        {unsupportedNotes.length > 0 && (
          <ul className="border-b border-line bg-surface-2 px-4 py-2 text-[12px] text-ink-dim">
            {unsupportedNotes.map((note, index) => (
              <li key={index} data-testid="unsupported-note">
                {note}
              </li>
            ))}
          </ul>
        )}

        {showHelp && <SyntaxHelp onPick={(form) => setSource(form)} />}

        <ul
          id="search-results"
          ref={listRef}
          role="listbox"
          data-testid="search-results"
          className="min-h-0 flex-1 overflow-auto"
        >
          {outcome.results.length === 0 && source.trim() !== '' && (
            <li className="px-4 py-6 text-center text-ink-dim">
              No nodes match. The whole node corpus is in the browser, so this is an answer, not a
              timeout.
            </li>
          )}
          {outcome.results.map((result, index) => (
            <ResultRow
              key={result.id}
              result={result}
              selected={index === cursor}
              onHover={() => setCursor(index)}
              onPick={() => commit(result)}
            />
          ))}

          {/*
            Messages, underneath and clearly separated. The heading appears as soon as there is a
            query rather than when the answer lands, so the section does not shift the list under
            the reader's cursor when the round trip completes.
          */}
          {messageQuery.trim() !== '' && (
            <li
              className="sticky top-0 flex items-baseline gap-2 border-y border-line bg-surface-2 px-4 py-1 text-[11px] text-ink-faint"
              data-testid="message-section"
            >
              <span>Messages</span>
              <span className="text-ink-faint">
                {messages.isFetching
                  ? 'searching the server…'
                  : messages.isError
                    ? 'unavailable'
                    : messageResults.length === 0
                      ? 'none'
                      : `${messageResults.length}`}
              </span>
              <span className="ml-auto">server-side · nodes above are already in this browser</span>
            </li>
          )}
          {messageResults.map((result, index) => (
            <MessageRow
              key={result.id}
              result={result}
              selected={outcome.results.length + index === cursor}
              onHover={() => setCursor(outcome.results.length + index)}
              onPick={() => commitMessage(result)}
            />
          ))}
        </ul>

        {source.trim() === '' && history.length > 0 && (
          <div className="border-t border-line px-4 py-2 text-[11px] text-ink-faint">
            recent:{' '}
            {history.map((entry) => (
              <button
                key={entry}
                type="button"
                className="mr-2 font-mono hover:text-ink"
                onClick={() => setSource(entry)}
              >
                {entry}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function SyntaxHelp({ onPick }: { onPick: (form: string) => void }): React.JSX.Element {
  return (
    <div
      className="grid grid-cols-1 gap-x-6 gap-y-1 border-b border-line bg-surface-2 px-4 py-3 text-[12px] sm:grid-cols-2"
      data-testid="syntax-help"
    >
      {SYNTAX_HELP.map((row) => (
        <div key={row.form} className="flex items-baseline gap-2">
          <button
            type="button"
            className="shrink-0 rounded bg-surface-3 px-1 font-mono text-accent hover:bg-surface"
            onClick={() => onPick(row.form)}
          >
            {row.form}
          </button>
          <span className="text-ink-dim">{row.meaning}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * One message hit.
 *
 * Deliberately shaped differently from a node row: the thing worth reading is the snippet, and
 * the path is context for it rather than the answer. The server cuts the snippet with the same
 * function the search index and the node brief use, so what is shown here is what was matched.
 */
function MessageRow({
  result,
  selected,
  onHover,
  onPick,
}: {
  result: MessageHit;
  selected: boolean;
  onHover: () => void;
  onPick: () => void;
}): React.JSX.Element {
  return (
    <li
      role="option"
      aria-selected={selected}
      data-testid="message-result"
      data-path={result.path}
      onMouseMove={onHover}
      onClick={onPick}
      className={`cursor-pointer px-4 py-1.5 ${selected ? 'bg-surface-3' : ''}`}
    >
      <div className="flex items-baseline gap-2">
        <span className="truncate font-mono text-[11px] text-accent">{result.path}</span>
        <span className="truncate text-[11px] text-ink-faint">{result.title}</span>
        <span className="ml-auto shrink-0 tabular-nums text-[11px] text-ink-faint">
          {result.score.toFixed(0)}
        </span>
      </div>
      <p className="truncate text-[12px] text-ink-dim">{result.snippet ?? ''}</p>
    </li>
  );
}

function ResultRow({
  result,
  selected,
  onHover,
  onPick,
}: {
  result: SearchResult;
  selected: boolean;
  onHover: () => void;
  onPick: () => void;
}): React.JSX.Element {
  const pathSpans = highlightSpans(result.path, result.highlights, 'path');
  const titleSpans = highlightSpans(result.title, result.highlights, 'title');

  return (
    <li
      role="option"
      aria-selected={selected}
      data-testid="search-result"
      data-path={result.path}
      onMouseMove={onHover}
      onClick={onPick}
      className={`group relative flex cursor-pointer items-baseline gap-3 px-4 py-1.5 ${
        selected ? 'bg-surface-3' : ''
      }`}
    >
      <span className="truncate font-medium text-ink">
        {titleSpans.map((span, index) => (
          <span key={index} className={span.hit ? 'bg-accent-dim text-ink' : undefined}>
            {span.text}
          </span>
        ))}
      </span>
      <span className="truncate font-mono text-[11px] text-ink-faint">
        {pathSpans.map((span, index) => (
          <span key={index} className={span.hit ? 'bg-accent-dim text-ink' : undefined}>
            {span.text}
          </span>
        ))}
      </span>
      <span className="ml-auto shrink-0 tabular-nums text-[11px] text-ink-faint">
        {result.score.toFixed(0)}
      </span>

      {/* Why this is ranked where it is. The model's justification is that it can be argued
          with, which requires showing it. */}
      <div className="pointer-events-none absolute right-2 top-full z-10 hidden w-72 rounded border border-line bg-surface-2 p-2 text-[11px] shadow-lg group-hover:block">
        <p className="mb-1 font-medium text-ink-dim">score {result.score.toFixed(1)}</p>
        <ul>
          {result.components.map((component, index) => (
            <li key={index} className="flex justify-between gap-2">
              <span className="text-ink-dim">
                {component.signal} <span className="text-ink-faint">{component.detail}</span>
              </span>
              <span className="tabular-nums">{component.weight.toFixed(1)}</span>
            </li>
          ))}
        </ul>
      </div>
    </li>
  );
}
