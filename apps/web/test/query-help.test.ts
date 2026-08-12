import { describe, expect, it } from 'vitest';
import { parseQuery } from '@lattice/search';
import {
  describeUnsupported,
  segmentQuery,
  SYNTAX_HELP,
  usesFacetFilter,
  wantsArchived,
} from '../src/lib/query-help.js';
import { highlightSpans } from '../src/lib/highlight.js';

/**
 * The cheat sheet is hand-maintained and the grammar is not, which is exactly how a help table
 * comes to advertise a filter that no longer parses. Every line is fed to the real parser.
 */
describe('SYNTAX_HELP', () => {
  it('offers only forms the parser actually accepts', () => {
    for (const row of SYNTAX_HELP) {
      const { errors } = parseQuery(row.form);
      expect(errors, `${row.form} does not parse`).toEqual([]);
    }
  });

  it('documents the PM filter the parser gained in M3, both forms of it', () => {
    const forms = SYNTAX_HELP.map((row) => row.form).join(' ');
    expect(forms).toContain('pm:');
    expect(SYNTAX_HELP.map((row) => row.meaning).join(' ')).toContain('has:pm');
    expect(parseQuery('pm:inv-pm has:pm').errors).toEqual([]);
  });
});

describe('segmentQuery', () => {
  it('leaves clean input as one run', () => {
    expect(segmentQuery('inven ui', [])).toEqual([
      { text: 'inven ui', start: 0, end: 8, errors: [] },
    ]);
  });

  it('underlines exactly the range the parser reported', () => {
    const source = 'inven colour:red';
    const { errors } = parseQuery(source);
    expect(errors.length).toBeGreaterThan(0);

    const segments = segmentQuery(source, errors);
    const marked = segments.filter((segment) => segment.errors.length > 0);
    expect(marked).toHaveLength(1);
    // The parser reports the filter name it did not recognise, not the whole term.
    expect(marked[0]!.text).toBe('colour:');

    // The clean part is still a segment, so the rest of the query renders normally.
    expect(segments.map((segment) => segment.text).join('')).toBe(source);
  });

  it('widens a zero-width diagnostic so there is something to draw', () => {
    const segments = segmentQuery('abc', [
      { code: 'unmatched-paren', message: 'x', start: 3, end: 3 },
    ]);
    const marked = segments.find((segment) => segment.errors.length > 0);
    expect(marked?.text).toBe('c');
  });

  it('never drops or duplicates a character, whatever the ranges do', () => {
    const source = 'aaa bbb ccc';
    const segments = segmentQuery(source, [
      { code: 'unknown-field', message: 'one', start: 0, end: 5 },
      { code: 'unknown-field', message: 'two', start: 3, end: 9 },
    ]);
    expect(segments.map((segment) => segment.text).join('')).toBe(source);
  });

  it('handles an empty source', () => {
    expect(segmentQuery('', [])).toEqual([]);
  });
});

describe('the local index tells the truth about what it did not do', () => {
  it('explains a blocker clause rather than presenting a superset as an answer', () => {
    const notes = describeUnsupported([
      { op: 'field', field: 'has', cmp: 'exists', value: 'blocker' },
    ]);
    expect(notes[0]).toContain('edges are not in the client index');
  });

  it('explains a body clause', () => {
    const notes = describeUnsupported([
      { op: 'field', field: 'body', cmp: 'contains', value: 'grid' },
    ]);
    expect(notes[0]).toContain('bodies are not shipped');
  });

  it('has nothing to say when everything was applied', () => {
    expect(describeUnsupported([])).toEqual([]);
  });
});

describe('facet filters', () => {
  it('recognises a facet clause anywhere in the tree', () => {
    expect(usesFacetFilter(parseQuery('facet:discipline=art').query)).toBe(true);
    expect(usesFacetFilter(parseQuery('inven -facet:platform').query)).toBe(true);
    expect(usesFacetFilter(parseQuery('inven is:live').query)).toBe(false);
  });
});

describe('wantsArchived', () => {
  it('turns the option on when the query asks for archived work', () => {
    expect(wantsArchived(parseQuery('is:archived').query)).toBe(true);
    expect(wantsArchived(parseQuery('has:archived inven').query)).toBe(true);
    expect(wantsArchived(parseQuery('inven').query)).toBe(false);
  });
});

describe('highlightSpans', () => {
  it('splits a field at the reported ranges', () => {
    const spans = highlightSpans('Inventory', [{ field: 'title', start: 0, end: 5 }], 'title');
    expect(spans).toEqual([
      { text: 'Inven', hit: true },
      { text: 'tory', hit: false },
    ]);
  });

  it('ignores highlights for other fields', () => {
    const spans = highlightSpans('Inventory', [{ field: 'path', start: 0, end: 5 }], 'title');
    expect(spans).toEqual([{ text: 'Inventory', hit: false }]);
  });

  it('merges overlapping ranges instead of doubling characters', () => {
    const spans = highlightSpans(
      'abcdef',
      [
        { field: 'title', start: 0, end: 3 },
        { field: 'title', start: 2, end: 5 },
      ],
      'title',
    );
    expect(spans.map((span) => span.text).join('')).toBe('abcdef');
    expect(spans).toEqual([
      { text: 'abcde', hit: true },
      { text: 'f', hit: false },
    ]);
  });

  it('clamps a range that runs past the end of the text', () => {
    const spans = highlightSpans('abc', [{ field: 'title', start: 1, end: 99 }], 'title');
    expect(spans).toEqual([
      { text: 'a', hit: false },
      { text: 'bc', hit: true },
    ]);
  });
});
