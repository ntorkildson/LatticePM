import { useEffect, useMemo, useRef, useState } from 'react';
import { parseQuery, type ParseError, type SearchResult } from '@lattice/search';
import { highlightSpans } from '../../lib/highlight.js';
import { nodeHref, useNavigate } from '../../lib/router.js';
import {
  describeUnsupported,
  FACET_INHERITANCE_NOT_LIVE,
  segmentQuery,
  SYNTAX_HELP,
  usesFacetFilter,
  wantsArchived,
} from '../../lib/query-help.js';
import { readJson, STORAGE_KEYS, writeJson } from '../../lib/storage.js';
import { useLattice } from '../../state/lattice.js';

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
 * folded into the answer, and a `facet:` filter — which parses perfectly and matches nothing
 * until inheritance lands — gets a sentence saying exactly that.
 */

const RESULT_LIMIT = 60;
const HISTORY_LIMIT = 8;

export function SearchPalette({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { searchIndex, corpusVersion, indexPhase, indexCount } = useLattice();
  const navigate = useNavigate();

  const [source, setSource] = useState('');
  const [cursor, setCursor] = useState(0);
  const [showHelp, setShowHelp] = useState(() => readJson<boolean>(STORAGE_KEYS.syntaxHelp, false));
  const [history, setHistory] = useState<string[]>(() =>
    readJson<string[]>(STORAGE_KEYS.searchHistory, []),
  );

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
  }, [source]);

  const commit = (result: SearchResult | undefined): void => {
    if (result === undefined) return;
    const next = [source, ...history.filter((entry) => entry !== source)]
      .filter((entry) => entry.trim() !== '')
      .slice(0, HISTORY_LIMIT);
    setHistory(next);
    writeJson(STORAGE_KEYS.searchHistory, next);
    navigate(nodeHref(result.id));
    onClose();
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        onClose();
        return;
      case 'ArrowDown':
        event.preventDefault();
        setCursor((current) => Math.min(current + 1, outcome.results.length - 1));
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
        commit(outcome.results[cursor]);
        return;
      default:
        return;
    }
  };

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [cursor, outcome.results]);

  const unsupportedNotes = describeUnsupported(outcome.unsupported);
  const facetNotice = usesFacetFilter(parsed.query);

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
        </div>

        {parsed.errors.length > 0 && (
          <ul className="border-b border-line bg-surface-2 px-4 py-2 text-[12px]" role="alert">
            {parsed.errors.map((error, index) => (
              <li key={index} className="text-danger" data-testid="parse-error">
                {error.message}
                {error.hint !== undefined && <span className="text-ink-dim"> — {error.hint}</span>}
              </li>
            ))}
          </ul>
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

        {facetNotice && (
          <p
            className="border-b border-line bg-surface-2 px-4 py-2 text-[12px] text-ink-dim"
            data-testid="facet-notice"
          >
            {FACET_INHERITANCE_NOT_LIVE}
          </p>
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
              Nothing matches. The whole node corpus is in the browser, so this is an answer, not a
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

/**
 * The squiggle layer.
 *
 * A mirror of the input's text, positioned exactly under it, with the runs the parser complained
 * about underlined. Same font, same padding, same size — the alignment is the whole trick, which
 * is why both are monospace and why this element is `aria-hidden`: it is a duplicate of text the
 * input already exposes.
 */
function QueryUnderlay({
  source,
  errors,
}: {
  source: string;
  errors: readonly ParseError[];
}): React.JSX.Element {
  const segments = segmentQuery(source, errors);
  return (
    <div
      aria-hidden
      data-testid="query-underlay"
      className="pointer-events-none absolute inset-0 whitespace-pre px-4 py-3 font-mono text-[14px] text-transparent"
    >
      {segments.map((segment, index) =>
        segment.errors.length === 0 ? (
          <span key={index}>{segment.text}</span>
        ) : (
          <span
            key={index}
            data-testid="error-span"
            title={segment.errors.map((error) => error.message).join('\n')}
            className="underline decoration-danger decoration-wavy decoration-2 underline-offset-4"
          >
            {segment.text}
          </span>
        ),
      )}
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
