import { pathSchema, STATE_CATEGORIES, LIVE_CATEGORIES, CLOSED_CATEGORIES } from '@lattice/schema';
import type { Query } from '../ast.js';
import { or } from '../ast.js';
import { looksLikeGlob } from '../glob.js';
import type { ParseError } from './errors.js';

/**
 * The field-filter vocabulary.
 *
 * Every filter is a pure function from the typed text to an AST node or to a diagnostic. Keeping
 * them in one table rather than in a switch inside the parser is what makes the completion list,
 * the `lattice://query-reference` MCP resource, and the docs table generable from the code
 * instead of maintained beside it.
 *
 * The rule that matters most: **no filter validates a value against a list of workflow states.**
 * `state:` accepts any slug, because states are rows the studio writes. The only closed
 * vocabulary in this file is the five state *categories*, which are fixed by construction.
 */

export interface FilterContext {
  /** Where the value starts in the source, for diagnostics that underline the value. */
  readonly valueStart: number;
  readonly valueEnd: number;
  /** Where the whole `name:value` token starts. */
  readonly tokenStart: number;
  readonly tokenEnd: number;
}

export type FilterResult = { ok: true; query: Query } | { ok: false; error: ParseError };

export interface FilterSpec {
  readonly name: string;
  /** One line, used by the docs table and by completion UI. */
  readonly summary: string;
  readonly example: string;
  readonly build: (value: string, ctx: FilterContext) => FilterResult;
}

function ok(query: Query): FilterResult {
  return { ok: true, query };
}

function fail(error: ParseError): FilterResult {
  return { ok: false, error };
}

/** Existence flags accepted by `has:`. */
export const HAS_TARGETS = [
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
] as const;
export type HasTarget = (typeof HAS_TARGETS)[number];

/**
 * Values accepted by `is:`.
 *
 * The five categories are the fixed set every user-defined state rolls up to. `live` and
 * `closed` are the two unions worth naming — they are exactly `LIVE_CATEGORIES` and
 * `CLOSED_CATEGORIES` from `@lattice/schema`, so there is no second definition of "still open"
 * anywhere in the codebase. `system` and `user` select message class; `archived` is a shorthand
 * for `has:archived`.
 */
export const IS_VALUES = [
  ...STATE_CATEGORIES,
  'live',
  'closed',
  'system',
  'user',
  'archived',
] as const;

const CATEGORY_SET: ReadonlySet<string> = new Set<string>(STATE_CATEGORIES);

/**
 * Normalise a date filter value to an ISO-8601 UTC instant.
 *
 * `2026`, `2026-07`, and `2026-07-01` all normalise to the *start* of the named period, so
 * `after:2026-07` is "July onwards" and `before:2026-07` is "before July began". Full timestamps
 * pass through. Anything else is a diagnostic rather than a silently-wrong filter, because a
 * date filter that quietly matches nothing is worse than one that says why.
 */
export function normaliseDate(value: string): string | null {
  if (/^\d{4}$/.test(value)) return `${value}-01-01T00:00:00.000Z`;
  if (/^\d{4}-\d{2}$/.test(value)) return `${value}-01T00:00:00.000Z`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value}T00:00:00.000Z`;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

function dateFilter(cmp: 'before' | 'after'): FilterSpec['build'] {
  return (value, ctx) => {
    const iso = normaliseDate(value);
    if (iso === null) {
      return fail({
        code: 'invalid-date',
        message: `'${value}' is not a date`,
        start: ctx.valueStart,
        end: ctx.valueEnd,
        hint: 'use YYYY-MM-DD, YYYY-MM, YYYY, or a full ISO-8601 timestamp',
      });
    }
    return ok({ op: 'field', field: 'date', cmp, value: iso });
  };
}

export const FILTERS: readonly FilterSpec[] = [
  {
    name: 'path',
    summary: 'Path glob when the value contains `*`, otherwise a substring of the full path.',
    example: 'path:Game.*.UI',
    build: (value, ctx) => {
      if (value.length === 0) return fail(emptyValue('path', ctx));
      if (looksLikeGlob(value)) return ok({ op: 'glob', field: 'path', pattern: value });
      return ok({ op: 'field', field: 'path', cmp: 'contains', value });
    },
  },
  {
    name: 'in',
    summary: 'Subtree containment: the named node and everything beneath it.',
    example: 'in:Game.Audio',
    build: (value, ctx) => {
      if (value.length === 0) return fail(emptyValue('in', ctx));
      if (looksLikeGlob(value)) {
        return fail({
          code: 'invalid-path',
          message: '`in:` takes a plain path, not a glob',
          start: ctx.valueStart,
          end: ctx.valueEnd,
          hint: `use path:${value} for a glob`,
        });
      }
      if (!pathSchema.safeParse(value).success) {
        return fail({
          code: 'invalid-path',
          message: `'${value}' is not a valid path`,
          start: ctx.valueStart,
          end: ctx.valueEnd,
          hint: 'paths are dot-separated segments of letters, digits, underscores, and hyphens',
        });
      }
      return ok({ op: 'field', field: 'path', cmp: 'under', value });
    },
  },
  {
    name: 'from',
    summary: "Author handle: a message's author, or a node's creator.",
    example: 'from:nate',
    build: (value, ctx) =>
      value.length === 0
        ? fail(emptyValue('from', ctx))
        : ok({ op: 'field', field: 'author', cmp: 'eq', value }),
  },
  {
    name: 'assignee',
    summary: 'Assignee handle.',
    example: 'assignee:dana',
    build: (value, ctx) =>
      value.length === 0
        ? fail(emptyValue('assignee', ctx))
        : ok({ op: 'field', field: 'assignee', cmp: 'eq', value }),
  },
  {
    name: 'pm',
    summary: 'PM handle — who is driving a node, as against `assignee:`, who owns it.',
    example: 'pm:dana',
    build: (value, ctx) =>
      value.length === 0
        ? fail(emptyValue('pm', ctx))
        : ok({ op: 'field', field: 'pm', cmp: 'eq', value }),
  },
  {
    name: 'facet',
    summary: '`facet:key=value` for a specific value, `facet:key` for any value of that key.',
    example: 'facet:discipline=art',
    build: (value, ctx) => {
      if (value.length === 0) return fail(emptyValue('facet', ctx));
      const eq = value.indexOf('=');
      if (eq === -1) {
        return ok({ op: 'field', field: 'facet', cmp: 'exists', value: '', key: value });
      }
      const key = value.slice(0, eq);
      const facetValue = value.slice(eq + 1);
      if (key.length === 0 || facetValue.length === 0) {
        return fail({
          code: 'invalid-facet',
          message: '`facet:` takes key=value',
          start: ctx.valueStart,
          end: ctx.valueEnd,
          hint: 'for example facet:platform=switch, or facet:platform for any platform',
        });
      }
      return ok({ op: 'field', field: 'facet', cmp: 'eq', value: facetValue, key });
    },
  },
  {
    name: 'state',
    summary:
      'A literal workflow state, exactly as the studio defined it. Never validated against a fixed list.',
    example: 'state:approved',
    build: (value, ctx) =>
      value.length === 0
        ? fail(emptyValue('state', ctx))
        : ok({ op: 'field', field: 'state', cmp: 'eq', value }),
  },
  {
    name: 'is',
    summary: `One of the fixed state categories (${STATE_CATEGORIES.join(', ')}), the unions live/closed, message class system/user, or archived.`,
    example: 'is:blocked',
    build: (value, ctx) => {
      if (value.length === 0) return fail(emptyValue('is', ctx));
      const lower = value.toLowerCase();
      if (CATEGORY_SET.has(lower)) {
        return ok({ op: 'field', field: 'stateCategory', cmp: 'eq', value: lower });
      }
      if (lower === 'live') {
        return ok(
          or(
            LIVE_CATEGORIES.map(
              (c) => ({ op: 'field', field: 'stateCategory', cmp: 'eq', value: c }) as const,
            ),
          ),
        );
      }
      if (lower === 'closed') {
        return ok(
          or(
            CLOSED_CATEGORIES.map(
              (c) => ({ op: 'field', field: 'stateCategory', cmp: 'eq', value: c }) as const,
            ),
          ),
        );
      }
      if (lower === 'system' || lower === 'user') {
        return ok({ op: 'field', field: 'class', cmp: 'eq', value: lower });
      }
      if (lower === 'archived') {
        return ok({ op: 'field', field: 'has', cmp: 'exists', value: 'archived' });
      }
      return fail({
        code: 'unknown-is-value',
        message: `unknown \`is:\` value '${value}'`,
        start: ctx.valueStart,
        end: ctx.valueEnd,
        hint: `valid values are ${IS_VALUES.join(', ')} — for a workflow state use state:${value}`,
      });
    },
  },
  {
    name: 'has',
    summary: `An existence check: ${HAS_TARGETS.join(', ')}.`,
    example: 'has:assignee',
    build: (value, ctx) => {
      if (value.length === 0) return fail(emptyValue('has', ctx));
      const lower = value.toLowerCase();
      if (!(HAS_TARGETS as readonly string[]).includes(lower)) {
        return fail({
          code: 'unknown-has-value',
          message: `unknown \`has:\` value '${value}'`,
          start: ctx.valueStart,
          end: ctx.valueEnd,
          hint: `valid values are ${HAS_TARGETS.join(', ')}`,
        });
      }
      return ok({ op: 'field', field: 'has', cmp: 'exists', value: lower });
    },
  },
  {
    name: 'kind',
    summary: 'Node kind: area, feature, task, bug, doc, lens, or a plugin-registered kind.',
    example: 'kind:bug',
    build: (value, ctx) =>
      value.length === 0
        ? fail(emptyValue('kind', ctx))
        : ok({ op: 'field', field: 'kind', cmp: 'eq', value }),
  },
  {
    name: 'title',
    summary: 'Substring of the title only.',
    example: 'title:inventory',
    build: (value, ctx) =>
      value.length === 0
        ? fail(emptyValue('title', ctx))
        : ok({ op: 'field', field: 'title', cmp: 'contains', value }),
  },
  {
    name: 'body',
    summary: 'Substring of the body or message text only.',
    example: 'body:ringbuffer',
    build: (value, ctx) =>
      value.length === 0
        ? fail(emptyValue('body', ctx))
        : ok({ op: 'field', field: 'body', cmp: 'contains', value }),
  },
  {
    name: 'objective',
    summary: "Substring of the node's objective only.",
    example: 'objective:controller',
    build: (value, ctx) =>
      value.length === 0
        ? fail(emptyValue('objective', ctx))
        : ok({ op: 'field', field: 'objective', cmp: 'contains', value }),
  },
  {
    name: 'lens',
    summary:
      'Everything a saved lens matches. The lens is named by path or UUID, and its query is expanded where this term sits, so `lens:Lens.UI is:blocked` is the lens narrowed rather than re-typed.',
    example: 'lens:Lens.UI',
    /**
     * The value is carried through unresolved, on purpose.
     *
     * Resolving a lens reference needs a database row and this table is a table of *pure*
     * functions — it runs in the browser on every keystroke. See the `lens` entry in
     * `FieldName` (`ast.ts`) for the full reasoning and for who does the expanding. What matters
     * here is only that the syntax is validated: an empty ref is a diagnostic, and everything
     * else is somebody else's lookup.
     */
    build: (value, ctx) =>
      value.length === 0
        ? fail(emptyValue('lens', ctx))
        : ok({ op: 'field', field: 'lens', cmp: 'eq', value }),
  },
  {
    name: 'before',
    summary: 'Last activity strictly before a date.',
    example: 'before:2026-07-01',
    build: dateFilter('before'),
  },
  {
    name: 'after',
    summary: 'Last activity at or after a date.',
    example: 'after:2026-07-01',
    build: dateFilter('after'),
  },
];

const BY_NAME = new Map(FILTERS.map((filter) => [filter.name, filter]));

export const FILTER_NAMES: readonly string[] = FILTERS.map((filter) => filter.name);

export function findFilter(name: string): FilterSpec | undefined {
  return BY_NAME.get(name.toLowerCase());
}

function emptyValue(name: string, ctx: FilterContext): ParseError {
  const spec = BY_NAME.get(name);
  return {
    code: 'empty-field-value',
    message: `\`${name}:\` needs a value`,
    start: ctx.tokenStart,
    end: ctx.tokenEnd,
    hint: spec === undefined ? undefined : `for example ${spec.example}`,
  };
}
