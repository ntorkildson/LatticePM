import { describe, expect, it } from 'vitest';
import { formatQuery, type Query } from '../src/ast.js';
import { parseQuery, parseQueryStrict } from '../src/parse/parse.js';
import { QuerySyntaxError } from '../src/parse/errors.js';
import { FILTERS, FILTER_NAMES } from '../src/parse/filters.js';

/** Parse and assert there were no diagnostics. */
function ast(source: string): Query {
  const result = parseQuery(source);
  expect(result.errors, `unexpected diagnostics for ${JSON.stringify(source)}`).toEqual([]);
  return result.query;
}

function errorsFor(source: string) {
  return parseQuery(source).errors;
}

describe('default semantics', () => {
  it('parses a bare term as a case-insensitive literal substring, not a token', () => {
    expect(ast('inven')).toEqual({ op: 'substr', value: 'inven', ci: true });
  });

  it('does not split on word boundaries, hyphens, slashes, or underscores', () => {
    expect(ast('vertical-slice')).toEqual({ op: 'substr', value: 'vertical-slice', ci: true });
    expect(ast('FX_MU_014')).toEqual({ op: 'substr', value: 'FX_MU_014', ci: true });
    expect(ast('content/characters/hero.fbx')).toEqual({
      op: 'substr',
      value: 'content/characters/hero.fbx',
      ci: true,
    });
  });

  it('treats a glob character in a bare term as literal text', () => {
    expect(ast('content/characters/*.fbx')).toEqual({
      op: 'substr',
      value: 'content/characters/*.fbx',
      ci: true,
    });
  });

  it('joins juxtaposed terms with AND', () => {
    expect(ast('inven ui')).toEqual({
      op: 'and',
      terms: [
        { op: 'substr', value: 'inven', ci: true },
        { op: 'substr', value: 'ui', ci: true },
      ],
    });
  });

  it('parses an empty or whitespace-only query as `all`', () => {
    expect(ast('')).toEqual({ op: 'all' });
    expect(ast('   \t ')).toEqual({ op: 'all' });
  });
});

describe('phrases', () => {
  it('keeps spaces inside quotes', () => {
    expect(ast('"drop shadow"')).toEqual({ op: 'phrase', value: 'drop shadow' });
  });

  it('honours backslash escapes', () => {
    expect(ast('"say \\"hi\\""')).toEqual({ op: 'phrase', value: 'say "hi"' });
  });

  it('reports an unterminated phrase but still matches what was typed', () => {
    const result = parseQuery('"drop shadow');
    expect(result.query).toEqual({ op: 'phrase', value: 'drop shadow' });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ code: 'unterminated-string', start: 0, end: 12 });
  });

  it('drops an empty phrase rather than matching everything', () => {
    expect(ast('""')).toEqual({ op: 'all' });
  });

  it('lets a phrase carry characters that are otherwise operators', () => {
    expect(ast('"a | b"')).toEqual({ op: 'phrase', value: 'a | b' });
  });
});

describe('boolean structure', () => {
  it('binds AND tighter than OR', () => {
    expect(ast('a b | c')).toEqual({
      op: 'or',
      terms: [
        {
          op: 'and',
          terms: [
            { op: 'substr', value: 'a', ci: true },
            { op: 'substr', value: 'b', ci: true },
          ],
        },
        { op: 'substr', value: 'c', ci: true },
      ],
    });
  });

  it('accepts `||` as the same operator', () => {
    expect(ast('a || b')).toEqual(ast('a | b'));
  });

  it('groups with parentheses', () => {
    expect(ast('a (b | c)')).toEqual({
      op: 'and',
      terms: [
        { op: 'substr', value: 'a', ci: true },
        {
          op: 'or',
          terms: [
            { op: 'substr', value: 'b', ci: true },
            { op: 'substr', value: 'c', ci: true },
          ],
        },
      ],
    });
  });

  it('nests groups to depth', () => {
    expect(ast('((a | b) c) | -d')).toEqual({
      op: 'or',
      terms: [
        {
          op: 'and',
          terms: [
            {
              op: 'or',
              terms: [
                { op: 'substr', value: 'a', ci: true },
                { op: 'substr', value: 'b', ci: true },
              ],
            },
            { op: 'substr', value: 'c', ci: true },
          ],
        },
        { op: 'not', term: { op: 'substr', value: 'd', ci: true } },
      ],
    });
  });

  it('negates a term, a filter, and a group', () => {
    expect(ast('-done')).toEqual({ op: 'not', term: { op: 'substr', value: 'done', ci: true } });
    expect(ast('-facet:platform=switch')).toEqual({
      op: 'not',
      term: { op: 'field', field: 'facet', cmp: 'eq', value: 'switch', key: 'platform' },
    });
    expect(ast('-(a b)')).toEqual({
      op: 'not',
      term: {
        op: 'and',
        terms: [
          { op: 'substr', value: 'a', ci: true },
          { op: 'substr', value: 'b', ci: true },
        ],
      },
    });
  });

  it('treats parentheses inside a term as literal characters', () => {
    expect(ast('Sprite(Idle)')).toEqual({ op: 'substr', value: 'Sprite(Idle)', ci: true });
  });
});

describe('regex', () => {
  it('parses a regex literal with and without flags', () => {
    expect(ast('/FX_[A-Z]{2,}/')).toEqual({ op: 'regex', source: 'FX_[A-Z]{2,}', flags: '' });
    expect(ast('/hud/i')).toEqual({ op: 'regex', source: 'hud', flags: 'i' });
  });

  it('keeps escaped slashes and character classes intact', () => {
    expect(ast('/a\\/b/')).toEqual({ op: 'regex', source: 'a\\/b', flags: '' });
    // A slash inside a character class does not terminate the literal.
    expect(ast('/[a/b]+/')).toEqual({ op: 'regex', source: '[a/b]+', flags: '' });
  });

  it('supports the design doc examples verbatim', () => {
    expect(ast('/\\bFX_[A-Z]{2,}_\\d{3}\\b/')).toEqual({
      op: 'regex',
      source: '\\bFX_[A-Z]{2,}_\\d{3}\\b',
      flags: '',
    });
    expect(ast('/CL\\s*\\d{6,}/ in:Tech.Build')).toEqual({
      op: 'and',
      terms: [
        { op: 'regex', source: 'CL\\s*\\d{6,}', flags: '' },
        { op: 'field', field: 'path', cmp: 'under', value: 'Tech.Build' },
      ],
    });
  });

  it('falls back to a literal term when the slashes are not a regex literal', () => {
    expect(ast('/usr/local/bin')).toEqual({ op: 'substr', value: '/usr/local/bin', ci: true });
    expect(ast('/unterminated')).toEqual({ op: 'substr', value: '/unterminated', ci: true });
  });

  it('strips stateful flags so a compiled RegExp is reusable', () => {
    expect(ast('/hud/gi')).toEqual({ op: 'regex', source: 'hud', flags: 'i' });
  });

  it('reports an uncompilable regex with its span and drops it', () => {
    const result = parseQuery('ui /(unclosed/');
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ code: 'invalid-regex', start: 3, end: 14 });
    expect(result.query).toEqual({ op: 'substr', value: 'ui', ci: true });
  });
});

describe('path filters', () => {
  it('compiles a glob when the value has a star and a substring when it does not', () => {
    expect(ast('path:Game.Inventory.**')).toEqual({
      op: 'glob',
      field: 'path',
      pattern: 'Game.Inventory.**',
    });
    expect(ast('path:Game.*.UI')).toEqual({ op: 'glob', field: 'path', pattern: 'Game.*.UI' });
    expect(ast('path:Inventory')).toEqual({
      op: 'field',
      field: 'path',
      cmp: 'contains',
      value: 'Inventory',
    });
  });

  it('compiles `in:` to subtree containment', () => {
    expect(ast('in:Game.Audio')).toEqual({
      op: 'field',
      field: 'path',
      cmp: 'under',
      value: 'Game.Audio',
    });
  });

  it('rejects a glob in `in:` and points at `path:` instead', () => {
    const errors = errorsFor('in:Game.*');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'invalid-path', start: 3, end: 9 });
    expect(errors[0]!.hint).toContain('path:Game.*');
  });

  it('rejects a malformed path', () => {
    expect(errorsFor('in:Game..UI')[0]).toMatchObject({ code: 'invalid-path' });
  });
});

describe('the two state filters', () => {
  it('`state:` takes a literal workflow state and validates nothing', () => {
    for (const state of ['approved', 'blockout', 'awaiting_vo', 'whatever-the-studio-wants']) {
      expect(ast(`state:${state}`)).toEqual({
        op: 'field',
        field: 'state',
        cmp: 'eq',
        value: state,
      });
    }
  });

  it('`is:` takes one of the five fixed categories', () => {
    for (const category of ['open', 'active', 'blocked', 'done', 'dropped']) {
      expect(ast(`is:${category}`)).toEqual({
        op: 'field',
        field: 'stateCategory',
        cmp: 'eq',
        value: category,
      });
    }
  });

  it('`is:live` and `is:closed` expand to the category unions', () => {
    expect(ast('is:live')).toEqual({
      op: 'or',
      terms: [
        { op: 'field', field: 'stateCategory', cmp: 'eq', value: 'open' },
        { op: 'field', field: 'stateCategory', cmp: 'eq', value: 'active' },
        { op: 'field', field: 'stateCategory', cmp: 'eq', value: 'blocked' },
      ],
    });
    expect(ast('is:closed')).toEqual({
      op: 'or',
      terms: [
        { op: 'field', field: 'stateCategory', cmp: 'eq', value: 'done' },
        { op: 'field', field: 'stateCategory', cmp: 'eq', value: 'dropped' },
      ],
    });
  });

  it('rejects a workflow state passed to `is:` and points at `state:`', () => {
    const errors = errorsFor('is:approved');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'unknown-is-value', start: 3, end: 11 });
    expect(errors[0]!.hint).toContain('state:approved');
  });

  it('accepts message class and archived through `is:`', () => {
    expect(ast('is:system')).toEqual({ op: 'field', field: 'class', cmp: 'eq', value: 'system' });
    expect(ast('is:archived')).toEqual({
      op: 'field',
      field: 'has',
      cmp: 'exists',
      value: 'archived',
    });
  });
});

describe('facet filters', () => {
  it('parses key=value', () => {
    expect(ast('facet:discipline=art')).toEqual({
      op: 'field',
      field: 'facet',
      cmp: 'eq',
      value: 'art',
      key: 'discipline',
    });
  });

  it('parses a bare key as an existence check', () => {
    expect(ast('facet:platform')).toEqual({
      op: 'field',
      field: 'facet',
      cmp: 'exists',
      value: '',
      key: 'platform',
    });
  });

  it('reports a half-typed key=value', () => {
    expect(errorsFor('facet:discipline=')[0]).toMatchObject({
      code: 'invalid-facet',
      start: 6,
      end: 17,
    });
    expect(errorsFor('facet:=art')[0]).toMatchObject({ code: 'invalid-facet' });
  });

  it('keeps hyphenated facet values whole', () => {
    expect(ast('facet:milestone=vertical-slice')).toEqual({
      op: 'field',
      field: 'facet',
      cmp: 'eq',
      value: 'vertical-slice',
      key: 'milestone',
    });
  });
});

describe('remaining filters', () => {
  it('parses from, assignee, kind, title, body, objective', () => {
    expect(ast('from:nate')).toEqual({ op: 'field', field: 'author', cmp: 'eq', value: 'nate' });
    expect(ast('assignee:dana')).toEqual({
      op: 'field',
      field: 'assignee',
      cmp: 'eq',
      value: 'dana',
    });
    // `pm:` is `assignee:`'s twin — same shape, different column, one parser (M3).
    expect(ast('pm:dana')).toEqual({ op: 'field', field: 'pm', cmp: 'eq', value: 'dana' });
    expect(ast('kind:bug')).toEqual({ op: 'field', field: 'kind', cmp: 'eq', value: 'bug' });
    expect(ast('title:grid')).toEqual({
      op: 'field',
      field: 'title',
      cmp: 'contains',
      value: 'grid',
    });
    expect(ast('body:ringbuffer')).toEqual({
      op: 'field',
      field: 'body',
      cmp: 'contains',
      value: 'ringbuffer',
    });
    expect(ast('objective:controller')).toEqual({
      op: 'field',
      field: 'objective',
      cmp: 'contains',
      value: 'controller',
    });
  });

  /**
   * `lens:` carries its reference unresolved, and that is the whole design (M4).
   *
   * The parser is pure and synchronous — it runs on every keystroke in a browser — and resolving
   * a lens means reading a row. So the term names the lens and the evaluator expands it. These
   * assertions pin that the parser does no lookup and invents no predicate.
   */
  it('parses lens: into a reference term the evaluator resolves', () => {
    expect(ast('lens:Lens.UI')).toEqual({
      op: 'field',
      field: 'lens',
      cmp: 'eq',
      value: 'Lens.UI',
    });
    // A UUID is a reference too; the parser does not care which form.
    expect(ast('lens:9f3cbb0e-2d6a-4a3f-8b21-0e0e0f5a1c77')).toMatchObject({
      field: 'lens',
      value: '9f3cbb0e-2d6a-4a3f-8b21-0e0e0f5a1c77',
    });
  });

  it('combines a lens reference with ordinary clauses', () => {
    expect(ast('lens:Lens.UI is:blocked')).toEqual({
      op: 'and',
      terms: [
        { op: 'field', field: 'lens', cmp: 'eq', value: 'Lens.UI' },
        { op: 'field', field: 'stateCategory', cmp: 'eq', value: 'blocked' },
      ],
    });
  });

  it('round-trips lens: through formatQuery', () => {
    expect(formatQuery(parseQueryStrict('lens:Lens.UI -state:dropped'))).toBe(
      'lens:Lens.UI -state:dropped',
    );
  });

  it('is one entry in FILTERS, so completion and the docs table get it for free', () => {
    expect(FILTER_NAMES).toContain('lens');
    expect(FILTERS.find((filter) => filter.name === 'lens')?.example).toBe('lens:Lens.UI');
  });

  it('accepts a quoted filter value with spaces', () => {
    expect(ast('title:"drop shadow"')).toEqual({
      op: 'field',
      field: 'title',
      cmp: 'contains',
      value: 'drop shadow',
    });
  });

  it('parses every `has:` target and rejects the rest', () => {
    for (const target of [
      'assignee',
      'pm',
      'objective',
      'body',
      'children',
      'decision',
      'thread',
      'progress',
      'facet',
      'archived',
      'blocker',
    ]) {
      expect(ast(`has:${target}`)).toEqual({
        op: 'field',
        field: 'has',
        cmp: 'exists',
        value: target,
      });
    }
    const errors = errorsFor('has:vibes');
    expect(errors[0]).toMatchObject({ code: 'unknown-has-value', start: 4, end: 9 });
  });

  it('normalises dates to the start of the named period', () => {
    expect(ast('after:2026-07-01')).toEqual({
      op: 'field',
      field: 'date',
      cmp: 'after',
      value: '2026-07-01T00:00:00.000Z',
    });
    expect(ast('before:2026-07')).toEqual({
      op: 'field',
      field: 'date',
      cmp: 'before',
      value: '2026-07-01T00:00:00.000Z',
    });
    expect(ast('after:2026')).toEqual({
      op: 'field',
      field: 'date',
      cmp: 'after',
      value: '2026-01-01T00:00:00.000Z',
    });
  });

  it('reports an unparseable date', () => {
    const errors = errorsFor('after:soon');
    expect(errors[0]).toMatchObject({ code: 'invalid-date', start: 6, end: 10 });
  });
});

describe('diagnostics', () => {
  it('underlines an unknown filter name and lists the known ones', () => {
    const errors = errorsFor('colour:red');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'unknown-field', start: 0, end: 7 });
    expect(errors[0]!.hint).toContain('facet');
  });

  it('reports a filter with no value', () => {
    const errors = errorsFor('state:');
    expect(errors[0]).toMatchObject({ code: 'empty-field-value', start: 0, end: 6 });
  });

  it('reports an unclosed group', () => {
    const errors = errorsFor('(a b');
    expect(errors[0]).toMatchObject({ code: 'unmatched-paren', start: 0, end: 1 });
  });

  it('reports a dangling operator on either side of `|`', () => {
    expect(errorsFor('a |')[0]).toMatchObject({ code: 'dangling-operator', start: 2, end: 3 });
    expect(errorsFor('| a')[0]).toMatchObject({ code: 'dangling-operator', start: 0, end: 1 });
  });

  it('keeps the good half of a query when one term is broken', () => {
    const result = parseQuery('inven colour:red is:open');
    expect(result.errors).toHaveLength(1);
    expect(result.query).toEqual({
      op: 'and',
      terms: [
        { op: 'substr', value: 'inven', ci: true },
        { op: 'field', field: 'stateCategory', cmp: 'eq', value: 'open' },
      ],
    });
  });

  it('reports several problems at once', () => {
    const errors = errorsFor('colour:red has:vibes after:soon');
    expect(errors.map((error) => error.code)).toEqual([
      'unknown-field',
      'unknown-has-value',
      'invalid-date',
    ]);
  });

  it('never throws, whatever it is given', () => {
    for (const source of ['((((', ')))', '- - -', '|||', '/', '//', '""""', 'a:', ':', '-']) {
      expect(() => parseQuery(source)).not.toThrow();
    }
  });

  it('throws from the strict entry point instead', () => {
    expect(() => parseQueryStrict('colour:red')).toThrow(QuerySyntaxError);
    try {
      parseQueryStrict('colour:red');
    } catch (error) {
      expect((error as QuerySyntaxError).errors[0]!.code).toBe('unknown-field');
    }
  });
});

describe('the design doc worked examples', () => {
  const examples = [
    'inven ui',
    '"drop shadow"',
    'path:Game.Inventory.**',
    'path:Game.*.UI',
    'facet:discipline=art is:open',
    'facet:milestone=vertical-slice -state:done',
    'in:Game.Audio from:nate after:2026-07-01',
    '/\\bFX_[A-Z]{2,}_\\d{3}\\b/',
    '/CL\\s*\\d{6,}/ in:Tech.Build',
    'is:blocked has:assignee',
    'content/characters/*.fbx',
    '-facet:platform=switch state:active',
    'has:decision in:Game.Inventory',
  ];

  it('parses every row of the §6.4 table without diagnostics', () => {
    for (const example of examples) {
      const result = parseQuery(example);
      expect(result.errors, example).toEqual([]);
    }
  });

  it('round-trips through the formatter', () => {
    for (const example of examples) {
      const first = parseQueryStrict(example);
      const second = parseQueryStrict(formatQuery(first));
      expect(second, example).toEqual(first);
    }
  });
});
