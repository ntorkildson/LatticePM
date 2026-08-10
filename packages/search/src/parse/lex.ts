/**
 * The lexer.
 *
 * Three decisions here do most of the work of making the language feel like Everything rather
 * than like a search DSL.
 *
 * **A bare term runs to the next delimiter and is otherwise sacred.** `content/characters/*.fbx`
 * is one term. `vertical-slice` is one term — a hyphen only negates at the start of a term.
 * `FX_MU_014` is one term. Nothing is tokenised on word boundaries, ever.
 *
 * **A term beginning with `/` is a regex only when it also ends with `/` plus a valid flag run
 * followed by a term boundary.** Otherwise it is literal text. That single rule is what lets
 * `/\bFX_[A-Z]{2,}_\d{3}\b/` be a regex and `/usr/local/bin` be a substring, without the user
 * having to know which one the parser thought they meant. The regex scan is class- and
 * escape-aware, so `/[a-/]/` is the regex `[a-/]` rather than a mis-terminated fragment.
 *
 * **Parentheses group only where grouping is possible.** `(` opens a group at the start of a
 * term and is a literal character anywhere else; `)` closes a group only when one is open. So
 * `(a b) | c` groups and `Sprite(Idle)` is one literal term, and neither needed escaping.
 */

export type TokenKind =
  'term' | 'phrase' | 'regex' | 'field' | 'lparen' | 'rparen' | 'or' | 'not' | 'eof';

export interface Token {
  readonly kind: TokenKind;
  readonly start: number;
  readonly end: number;
  /** Bare term text, phrase contents, or regex source. */
  readonly value: string;
  /** Regex flags, for `regex` tokens. */
  readonly flags?: string;
  /** Filter name as typed, for `field` tokens: `path`, `in`, `facet`, … */
  readonly name?: string;
  /** Where the filter's value starts, so a bad value underlines the value and not the name. */
  readonly valueStart?: number;
  /** True when a `field` token had no value at all (`state:`). */
  readonly missingValue?: boolean;
  /** True when a `phrase` token ran to end of input without a closing quote. */
  readonly unterminated?: boolean;
}

const REGEX_FLAGS = 'dgimsuvy';
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_-]*:/;

function isSpace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f';
}

/** End of a bare term or filter value: whitespace, `|`, or a `)` that actually closes a group. */
function isBoundary(source: string, index: number, depth: number): boolean {
  if (index >= source.length) return true;
  const char = source[index]!;
  if (isSpace(char) || char === '|') return true;
  return char === ')' && depth > 0;
}

export interface LexResult {
  readonly tokens: readonly Token[];
  /** Phrase tokens that never closed. The parser turns these into diagnostics. */
  readonly unterminatedPhrases: readonly Token[];
}

export function lex(source: string): LexResult {
  const tokens: Token[] = [];
  const unterminatedPhrases: Token[] = [];
  let i = 0;
  let depth = 0;
  /** True at the start of input and after any delimiter — where `(` may open a group. */
  let atTermStart = true;

  while (i < source.length) {
    const char = source[i]!;

    if (isSpace(char)) {
      i += 1;
      atTermStart = true;
      continue;
    }

    if (char === '(' && atTermStart) {
      tokens.push({ kind: 'lparen', start: i, end: i + 1, value: '(' });
      depth += 1;
      i += 1;
      atTermStart = true;
      continue;
    }
    if (char === ')' && depth > 0) {
      tokens.push({ kind: 'rparen', start: i, end: i + 1, value: ')' });
      depth -= 1;
      i += 1;
      atTermStart = true;
      continue;
    }
    if (char === '|') {
      // `||` is accepted as one operator; typing it is muscle memory from other tools.
      const end = source[i + 1] === '|' ? i + 2 : i + 1;
      tokens.push({ kind: 'or', start: i, end, value: '|' });
      i = end;
      atTermStart = true;
      continue;
    }
    if (char === '-' && atTermStart && !isBoundary(source, i + 1, depth)) {
      tokens.push({ kind: 'not', start: i, end: i + 1, value: '-' });
      i += 1;
      // Still a term start: `-(a b)` and `-facet:x=y` both have to work.
      atTermStart = true;
      continue;
    }
    if (char === '"') {
      const phrase = readPhrase(source, i);
      tokens.push(phrase);
      if (phrase.unterminated === true) unterminatedPhrases.push(phrase);
      i = phrase.end;
      atTermStart = false;
      continue;
    }

    const regex = tryReadRegex(source, i, depth);
    if (regex !== null) {
      tokens.push(regex);
      i = regex.end;
      atTermStart = false;
      continue;
    }

    const field = tryReadField(source, i, depth);
    if (field !== null) {
      tokens.push(field);
      i = field.end;
      atTermStart = false;
      continue;
    }

    const term = readBareTerm(source, i, depth);
    tokens.push(term);
    i = term.end;
    atTermStart = false;
  }

  tokens.push({ kind: 'eof', start: source.length, end: source.length, value: '' });
  return { tokens, unterminatedPhrases };
}

function readPhrase(source: string, start: number): Token {
  let i = start + 1;
  let value = '';
  while (i < source.length) {
    const char = source[i]!;
    if (char === '\\' && i + 1 < source.length) {
      value += source[i + 1];
      i += 2;
      continue;
    }
    if (char === '"') {
      return { kind: 'phrase', start, end: i + 1, value };
    }
    value += char;
    i += 1;
  }
  // Unterminated. The contents so far are still a usable phrase, so as-you-type keeps returning
  // results while the closing quote is missing; the parser reports the quote separately.
  return { kind: 'phrase', start, end: source.length, value, unterminated: true };
}

/**
 * Attempt to read `/source/flags`. Returns null when the text is not a regex literal, in which
 * case the caller falls through to the bare-term reader and the slashes are ordinary characters.
 */
function tryReadRegex(source: string, start: number, depth: number): Token | null {
  if (source[start] !== '/') return null;

  let i = start + 1;
  let inClass = false;
  let body = '';

  while (i < source.length) {
    const char = source[i]!;
    if (char === '\\') {
      if (i + 1 >= source.length) break;
      body += char + source[i + 1];
      i += 2;
      continue;
    }
    if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '/' && !inClass) {
      // Candidate terminator. Accept it only when what follows is a valid flag run that ends
      // the term; otherwise it is an ordinary slash and the scan continues.
      let j = i + 1;
      while (j < source.length && REGEX_FLAGS.includes(source[j]!)) j += 1;
      if (isBoundary(source, j, depth)) {
        return { kind: 'regex', start, end: j, value: body, flags: source.slice(i + 1, j) };
      }
      body += char;
      i += 1;
      continue;
    }
    body += char;
    i += 1;
  }

  return null;
}

function tryReadField(source: string, start: number, depth: number): Token | null {
  const match = FIELD_NAME.exec(source.slice(start));
  if (match === null) return null;

  const name = match[0].slice(0, -1);
  const valueStart = start + match[0].length;

  if (source[valueStart] === '"') {
    const phrase = readPhrase(source, valueStart);
    return {
      kind: 'field',
      start,
      end: phrase.end,
      value: phrase.value,
      name,
      valueStart,
      missingValue: phrase.value.length === 0,
    };
  }

  let i = valueStart;
  while (i < source.length && !isBoundary(source, i, depth)) i += 1;

  return {
    kind: 'field',
    start,
    end: i,
    value: source.slice(valueStart, i),
    name,
    valueStart,
    missingValue: i === valueStart,
  };
}

function readBareTerm(source: string, start: number, depth: number): Token {
  let i = start;
  while (i < source.length && !isBoundary(source, i, depth)) i += 1;
  return { kind: 'term', start, end: i, value: source.slice(start, i) };
}
