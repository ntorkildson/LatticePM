import type { Query } from '@lattice/schema';
import { ValidationError } from '@lattice/core';

/**
 * The §6.4 query language, text to AST.
 *
 * INTERIM. `@lattice/search` owns the real parser and ships the same `Query` AST — which is why
 * the AST lives in `@lattice/schema` and not in either package. When that lands, delete this file
 * and inject `parseQuery` from there; nothing downstream changes, because nothing downstream
 * looks at anything but the AST.
 *
 * It is a parser and not an engine: it decides what the text *means*, never what matches. A
 * clause this happily parses may still be one the mounted provider cannot evaluate, and that is
 * the provider's job to say (`UnsupportedClauseError`). Keeping the two separate is what lets the
 * real engine arrive without the language changing under anyone's standing instructions.
 *
 * Semantics, from §6.4:
 *   - Default is literal substring, case-insensitive, not word-tokenised. `inven` matches
 *     `Inventory`.
 *   - Space is AND, `|` is OR, `-` negates, quotes make a phrase, `/.../` is regex.
 *   - Field filters: `path:`, `facet:k=v`, `state:`, `kind:`, `assignee:`, `in:`, `from:`,
 *     `after:`, `is:`, `has:`.
 */

const FIELD_NAMES = new Set([
  'path',
  'facet',
  'state',
  'kind',
  'assignee',
  'in',
  'from',
  'after',
  'before',
  'is',
  'has',
]);

interface Token {
  text: string;
  quoted: boolean;
}

/** Split on whitespace, respecting double quotes and `/regex/` slashes. */
function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;

  while (index < input.length) {
    const char = input[index];
    if (char === undefined) break;
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    if (char === '|') {
      tokens.push({ text: '|', quoted: false });
      index += 1;
      continue;
    }

    let text = '';
    let quoted = false;
    while (index < input.length) {
      const c = input[index];
      if (c === undefined) break;
      if (/\s/.test(c) || c === '|') break;

      if (c === '"') {
        quoted = true;
        index += 1;
        while (index < input.length && input[index] !== '"') {
          text += input[index];
          index += 1;
        }
        index += 1; // closing quote, or end of input
        continue;
      }

      if (c === '/' && text === '') {
        // A regex literal runs to its closing slash, so spaces inside it survive.
        text += c;
        index += 1;
        while (index < input.length && input[index] !== '/') {
          if (input[index] === '\\') {
            text += input[index];
            index += 1;
          }
          text += input[index];
          index += 1;
        }
        if (index < input.length) {
          text += '/';
          index += 1;
        }
        while (index < input.length && /[a-z]/.test(input[index] ?? '')) {
          text += input[index];
          index += 1;
        }
        break;
      }

      text += c;
      index += 1;
    }

    if (text !== '') tokens.push({ text, quoted });
  }

  return tokens;
}

function parseTerm(token: Token): Query {
  let text = token.text;
  let negated = false;

  if (!token.quoted && text.startsWith('-') && text.length > 1) {
    negated = true;
    text = text.slice(1);
  }

  const term = parseAtom(text, token.quoted);
  return negated ? { op: 'not', term } : term;
}

function parseAtom(text: string, quoted: boolean): Query {
  if (quoted) return { op: 'phrase', value: text };

  const regex = /^\/(.*)\/([a-z]*)$/s.exec(text);
  if (regex) {
    return { op: 'regex', source: regex[1] ?? '', flags: regex[2] ?? '' };
  }

  const colon = text.indexOf(':');
  if (colon > 0) {
    const field = text.slice(0, colon).toLowerCase();
    const value = text.slice(colon + 1);
    if (FIELD_NAMES.has(field)) {
      if (field === 'path' && /[*]/.test(value)) {
        return { op: 'glob', field: 'path', pattern: value };
      }
      if (value === '') {
        throw new ValidationError(`'${field}:' needs a value, e.g. ${field}:something`, { field });
      }
      return { op: 'field', field, cmp: '=', value };
    }
  }

  return { op: 'substr', value: text, ci: true };
}

/**
 * `|` binds looser than the implicit AND, so `a b | c` is `(a AND b) OR c`.
 *
 * §6.4 does not say which way it binds. This is the reading every search box a person has ever
 * used takes, and the alternative — writing parentheses to get the obvious meaning — is the kind
 * of thing that makes people stop using the query language.
 */
export function parseQuery(text: string): Query {
  const tokens = tokenize(text);
  if (tokens.length === 0) {
    throw new ValidationError('empty query', { query: text });
  }

  const groups: Query[][] = [[]];
  for (const token of tokens) {
    if (token.text === '|' && !token.quoted) {
      groups.push([]);
      continue;
    }
    groups[groups.length - 1]?.push(parseTerm(token));
  }

  const nonEmpty = groups.filter((group) => group.length > 0);
  if (nonEmpty.length === 0) {
    throw new ValidationError('empty query', { query: text });
  }

  const conjunctions = nonEmpty.map((group) =>
    group.length === 1 ? (group[0] as Query) : ({ op: 'and', terms: group } as Query),
  );

  return conjunctions.length === 1 ? (conjunctions[0] as Query) : { op: 'or', terms: conjunctions };
}
