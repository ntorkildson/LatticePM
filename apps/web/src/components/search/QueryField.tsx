import type { ParseError } from '@lattice/search';
import { segmentQuery } from '../../lib/query-help.js';

/**
 * How a query explains itself while it is being typed.
 *
 * Extracted from `SearchPalette` when the lens editor needed the same thing, and extracted rather
 * than copied for a reason that is not just tidiness: the whole promise of one query language is
 * that a malformed `in:Game..Audio` is explained the same way wherever you type it. Two
 * renderers would drift within a month — one of them would start swallowing zero-width
 * diagnostics, or underline a different span — and then the box in ⌘K and the box on a lens page
 * would be describing the same parser differently.
 *
 * Both pieces are presentational and take the `ParseResult` halves as props. Neither parses
 * anything: `parseQuery` runs in the caller, on every keystroke, because the caller is also the
 * thing that runs the query.
 */

/**
 * The squiggle layer.
 *
 * A mirror of the input's text, positioned exactly under it, with the runs the parser complained
 * about underlined. Same font, same padding, same size — the alignment is the whole trick, which
 * is why both are monospace and why this element is `aria-hidden`: it is a duplicate of text the
 * input already exposes.
 *
 * `padding` is a prop because the two callers sit in boxes of different sizes, and the one thing
 * that must match is the input it underlays. Passing the class in keeps that adjacency visible at
 * the call site instead of hiding it in a default nobody checks.
 */
export function QueryUnderlay({
  source,
  errors,
  padding = 'px-4 py-3',
  size = 'text-[14px]',
}: {
  source: string;
  errors: readonly ParseError[];
  padding?: string;
  size?: string;
}): React.JSX.Element {
  const segments = segmentQuery(source, errors);
  return (
    <div
      aria-hidden
      data-testid="query-underlay"
      className={`pointer-events-none absolute inset-0 whitespace-pre font-mono text-transparent ${padding} ${size}`}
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

/**
 * The diagnostics, as sentences, under the box.
 *
 * Renders nothing when the query is clean, so a caller can place it unconditionally. `role=alert`
 * because a term silently disappearing from a query is the one thing here worth interrupting a
 * screen reader for.
 */
export function ParseErrors({
  errors,
}: {
  errors: readonly ParseError[];
}): React.JSX.Element | null {
  if (errors.length === 0) return null;
  return (
    <ul className="border-b border-line bg-surface-2 px-4 py-2 text-[12px]" role="alert">
      {errors.map((error, index) => (
        <li key={index} className="text-danger" data-testid="parse-error">
          {error.message}
          {error.hint !== undefined && <span className="text-ink-dim"> — {error.hint}</span>}
        </li>
      ))}
    </ul>
  );
}
