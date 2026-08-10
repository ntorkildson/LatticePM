/**
 * Structured parse diagnostics.
 *
 * The requirement is that a bad token gets underlined, not that the query dies. Two consequences
 * shape everything below:
 *
 *  1. Every diagnostic carries a half-open `[start, end)` range into the source string, so the
 *     UI can position a squiggle without re-lexing.
 *  2. Parsing always yields a `Query`. A term that could not be understood is dropped from the
 *     tree and reported; the rest of the query still runs. Someone mid-keystroke on
 *     `facet:discipline=` should still be seeing results for the other three terms they typed.
 */

export type ParseErrorCode =
  | 'unterminated-string'
  | 'invalid-regex'
  | 'unknown-field'
  | 'empty-field-value'
  | 'invalid-facet'
  | 'unknown-is-value'
  | 'unknown-has-value'
  | 'invalid-date'
  | 'invalid-path'
  | 'unmatched-paren'
  | 'dangling-operator'
  | 'empty-group';

export interface ParseError {
  readonly code: ParseErrorCode;
  readonly message: string;
  /** Inclusive start offset into the source string. */
  readonly start: number;
  /** Exclusive end offset. `start === end` marks an insertion point rather than a span. */
  readonly end: number;
  /** A concrete next action, when there is one. Rendered under the squiggle. */
  readonly hint?: string;
}

/** Thrown only by the strict entry point. The forgiving one returns errors alongside a query. */
export class QuerySyntaxError extends Error {
  readonly errors: readonly ParseError[];
  readonly source: string;

  constructor(source: string, errors: readonly ParseError[]) {
    const first = errors[0];
    super(
      first === undefined
        ? 'query could not be parsed'
        : `${first.message} (at offset ${first.start})`,
    );
    this.name = 'QuerySyntaxError';
    this.errors = errors;
    this.source = source;
  }
}
