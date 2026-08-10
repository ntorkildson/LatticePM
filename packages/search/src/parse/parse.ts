import { ALL, and, not, or, type Query } from '../ast.js';
import { QuerySyntaxError, type ParseError } from './errors.js';
import { FILTER_NAMES, findFilter } from './filters.js';
import { lex, type Token } from './lex.js';

/**
 * The parser.
 *
 * Grammar, tightest binding last:
 *
 * ```
 *   query   := or
 *   or      := and ('|' and)*
 *   and     := unary+                      -- juxtaposition; a space means AND
 *   unary   := '-' unary | primary
 *   primary := '(' or ')' | regex | phrase | filter | term
 * ```
 *
 * Parsing never throws and never returns "no query". A term that cannot be understood is
 * dropped from the tree and reported with a source range; everything else still runs. That is
 * the whole reason the diagnostics are structured — the box stays live while you are halfway
 * through typing `facet:discipline=`, and the UI underlines the half-typed filter instead of
 * blanking the result list.
 */

export interface ParseResult {
  readonly query: Query;
  readonly errors: readonly ParseError[];
  readonly source: string;
}

/** Flags that make a RegExp stateful across calls. Stripped so `.test` is reusable. */
const STATEFUL_FLAGS = /[gyd]/g;

export function parseQuery(source: string): ParseResult {
  const parser = new Parser(source);
  const query = parser.parse();
  return { query, errors: parser.errors, source };
}

/** For callers that would rather have an exception than a partial query — lens compilation, mostly. */
export function parseQueryStrict(source: string): Query {
  const result = parseQuery(source);
  if (result.errors.length > 0) throw new QuerySyntaxError(source, result.errors);
  return result.query;
}

class Parser {
  readonly errors: ParseError[] = [];
  private readonly tokens: readonly Token[];
  private index = 0;

  constructor(source: string) {
    const lexed = lex(source);
    this.tokens = lexed.tokens;
    for (const phrase of lexed.unterminatedPhrases) {
      this.errors.push({
        code: 'unterminated-string',
        message: 'unterminated quoted phrase',
        start: phrase.start,
        end: phrase.end,
        hint: 'add a closing " — the phrase is being matched as typed in the meantime',
      });
    }
  }

  parse(): Query {
    const query = this.parseOr();
    // A stray `)` cannot reach here: the lexer only emits one when a group is open.
    return query ?? ALL;
  }

  private peek(): Token {
    return this.tokens[this.index]!;
  }

  private next(): Token {
    const token = this.tokens[this.index]!;
    if (token.kind !== 'eof') this.index += 1;
    return token;
  }

  private parseOr(): Query | null {
    const branches: Query[] = [];
    const first = this.parseAnd();
    if (first !== null) branches.push(first);

    while (this.peek().kind === 'or') {
      const operator = this.next();
      const branch = this.parseAnd();
      if (branch === null) {
        this.errors.push({
          code: 'dangling-operator',
          message: '`|` needs a term on both sides',
          start: operator.start,
          end: operator.end,
        });
        continue;
      }
      if (branches.length === 0) {
        this.errors.push({
          code: 'dangling-operator',
          message: '`|` needs a term on both sides',
          start: operator.start,
          end: operator.end,
        });
      }
      branches.push(branch);
    }

    if (branches.length === 0) return null;
    return or(branches);
  }

  private parseAnd(): Query | null {
    const terms: Query[] = [];
    for (;;) {
      const kind = this.peek().kind;
      if (kind === 'or' || kind === 'rparen' || kind === 'eof') break;
      const term = this.parseUnary();
      if (term !== null) terms.push(term);
    }
    if (terms.length === 0) return null;
    return and(terms);
  }

  private parseUnary(): Query | null {
    const token = this.peek();
    if (token.kind === 'not') {
      this.next();
      const inner = this.parseUnary();
      if (inner === null) {
        this.errors.push({
          code: 'dangling-operator',
          message: '`-` needs a term to negate',
          start: token.start,
          end: token.end,
        });
        return null;
      }
      return not(inner);
    }
    return this.parsePrimary();
  }

  private parsePrimary(): Query | null {
    const token = this.next();

    switch (token.kind) {
      case 'lparen': {
        const inner = this.parseOr();
        if (this.peek().kind === 'rparen') {
          this.next();
        } else {
          this.errors.push({
            code: 'unmatched-paren',
            message: 'unclosed `(`',
            start: token.start,
            end: token.end,
            hint: 'add a closing )',
          });
        }
        if (inner === null) {
          this.errors.push({
            code: 'empty-group',
            message: 'empty group',
            start: token.start,
            end: this.peek().start,
          });
          return null;
        }
        return inner;
      }

      case 'term':
        return { op: 'substr', value: token.value, ci: true };

      case 'phrase':
        // `""` is a request for nothing in particular; drop it rather than matching everything.
        return token.value.length === 0 ? null : { op: 'phrase', value: token.value };

      case 'regex':
        return this.buildRegex(token);

      case 'field':
        return this.buildField(token);

      default:
        return null;
    }
  }

  private buildRegex(token: Token): Query | null {
    const flags = (token.flags ?? '').replace(STATEFUL_FLAGS, '');
    try {
      new RegExp(token.value, flags);
    } catch (error) {
      this.errors.push({
        code: 'invalid-regex',
        message: `invalid regular expression: ${(error as Error).message}`,
        start: token.start,
        end: token.end,
        hint: 'quote the term to search for it literally',
      });
      return null;
    }
    return { op: 'regex', source: token.value, flags };
  }

  private buildField(token: Token): Query | null {
    const name = token.name ?? '';
    const spec = findFilter(name);
    if (spec === undefined) {
      this.errors.push({
        code: 'unknown-field',
        message: `unknown filter '${name}:'`,
        start: token.start,
        end: token.start + name.length + 1,
        hint: `known filters are ${FILTER_NAMES.join(', ')}`,
      });
      return null;
    }

    const valueStart = token.valueStart ?? token.start;
    const result = spec.build(token.value, {
      valueStart,
      valueEnd: token.end,
      tokenStart: token.start,
      tokenEnd: token.end,
    });

    if (!result.ok) {
      this.errors.push(result.error);
      return null;
    }
    return result.query;
  }
}
