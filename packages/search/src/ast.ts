/**
 * The query AST.
 *
 * This type is the contract of the whole module (§6.1). One parser produces it, every provider
 * consumes it, and a provider that cannot express a clause says so rather than quietly dropping
 * it. A Tantivy or Meilisearch provider added later implements `SearchProvider` against this
 * type and no caller changes.
 *
 * The shape follows the design doc, with three additions the doc's sketch implies but does not
 * spell out: an explicit `all` for the empty query, an optional `key` on `field` so
 * `facet:discipline=art` does not have to be re-split by every provider, and `not` staying
 * unary rather than becoming an n-ary "andnot".
 */

/** What a provider can return. Node hits are destinations; message hits are citations. */
export type ResultKind = 'node' | 'message';

/**
 * The structured fields a filter can address.
 *
 * These are *semantic* names, not column names and not the source syntax. `in:Game.Audio` and
 * `path:Game.*.UI` both address `path`; the `cmp` says how. That keeps providers from having to
 * know the surface syntax, which is what makes the syntax cheap to extend later.
 */
export type FieldName =
  | 'path'
  | 'title'
  | 'body'
  | 'objective'
  | 'facet'
  | 'state'
  | 'stateCategory'
  | 'kind'
  | 'author'
  | 'assignee'
  | 'pm'
  | 'class'
  | 'date'
  | 'has'
  /**
   * `lens:<ref>` — "matches this lens's own query".
   *
   * THE VALUE IS A REFERENCE, NOT A PREDICATE, and that is the whole design decision. Resolving
   * `lens:Lens.UI` into the query it stands for needs a row from the database, and the parser is
   * pure and synchronous by construction — it runs on every keystroke in the search box, in the
   * browser, with no connection to anything. Inlining the referenced query at parse time was the
   * obvious alternative and it was rejected twice over: it would make `parseQuery` async and
   * fallible for I/O reasons, and it would mean the AST a lens stores in `lens.compiled` had a
   * snapshot of another lens frozen into it, so editing the referenced lens would silently stop
   * changing the referring one.
   *
   * So the parser emits this term and the EVALUATOR expands it — `evaluateLens` in
   * `@lattice/core` resolves the ref, splices in that lens's compiled AST, and bounds the
   * recursion so a cycle is a named error rather than a hang. A provider that meets an
   * unexpanded `lens` term declares it unsupported; neither the SQL planner nor the client-side
   * matcher may guess at it, because guessing here means confidently returning the wrong rows.
   */
  | 'lens';

/**
 * How a field filter compares.
 *
 * `under` is ltree containment — the subtree operator behind `in:`. `exists` takes no value on
 * the right-hand side and is what `has:` and a bare `facet:key` compile to.
 */
export type Cmp = 'eq' | 'contains' | 'under' | 'before' | 'after' | 'exists';

export type Query =
  /** The empty query. Matches everything; ordering then comes from the boosts alone. */
  | { readonly op: 'all' }
  | { readonly op: 'and'; readonly terms: readonly Query[] }
  | { readonly op: 'or'; readonly terms: readonly Query[] }
  | { readonly op: 'not'; readonly term: Query }
  /** Literal substring, not word-tokenised. The default, and the reason this feels like Everything. */
  | { readonly op: 'substr'; readonly value: string; readonly ci: boolean }
  /** A quoted run. Identical matching to `substr`, kept distinct so a provider can treat it differently. */
  | { readonly op: 'phrase'; readonly value: string }
  | { readonly op: 'regex'; readonly source: string; readonly flags: string }
  | { readonly op: 'glob'; readonly field: 'path'; readonly pattern: string }
  | {
      readonly op: 'field';
      readonly field: FieldName;
      readonly cmp: Cmp;
      readonly value: string;
      /** Only set for `facet`, where the filter is `key=value`. */
      readonly key?: string;
    };

// ---------------------------------------------------------------------------
// Constructors
// ---------------------------------------------------------------------------

export const ALL: Query = { op: 'all' };

/** `and` of zero terms is `all`; of one term is that term. Keeps the tree free of noise nodes. */
export function and(terms: readonly Query[]): Query {
  const kept = terms.filter((t) => t.op !== 'all');
  if (kept.length === 0) return ALL;
  if (kept.length === 1) return kept[0]!;
  return { op: 'and', terms: kept };
}

export function or(terms: readonly Query[]): Query {
  if (terms.length === 0) return ALL;
  if (terms.length === 1) return terms[0]!;
  return { op: 'or', terms };
}

export function not(term: Query): Query {
  return { op: 'not', term };
}

// ---------------------------------------------------------------------------
// Traversal
// ---------------------------------------------------------------------------

/** Depth-first walk. Used by providers to decide what they can and cannot push down. */
export function walkQuery(query: Query, visit: (node: Query) => void): void {
  visit(query);
  switch (query.op) {
    case 'and':
    case 'or':
      for (const term of query.terms) walkQuery(term, visit);
      break;
    case 'not':
      walkQuery(query.term, visit);
      break;
    default:
      break;
  }
}

/** True when any node in the tree satisfies the predicate. */
export function queryContains(query: Query, predicate: (node: Query) => boolean): boolean {
  let found = false;
  walkQuery(query, (node) => {
    if (predicate(node)) found = true;
  });
  return found;
}

// ---------------------------------------------------------------------------
// Printing
// ---------------------------------------------------------------------------

const FIELD_SYNTAX: Partial<Record<FieldName, string>> = {
  title: 'title',
  body: 'body',
  objective: 'objective',
  state: 'state',
  stateCategory: 'is',
  kind: 'kind',
  author: 'from',
  assignee: 'assignee',
  pm: 'pm',
  has: 'has',
  class: 'is',
  lens: 'lens',
};

function quoteIfNeeded(value: string): string {
  return /[\s()|"]/.test(value) || value.length === 0 ? JSON.stringify(value) : value;
}

/**
 * Render an AST back to source syntax.
 *
 * A lens stores both its source text and its compiled AST (`lens.query`, `lens.compiled`). When
 * an agent or a UI builds a query structurally, this is how it gets a human-editable string back.
 * It also makes parser tests read as round-trips rather than as deep-equality on object soup.
 */
export function formatQuery(query: Query): string {
  switch (query.op) {
    case 'all':
      return '';
    case 'and':
      return query.terms.map((t) => wrap(t, 'and')).join(' ');
    case 'or':
      return query.terms.map((t) => wrap(t, 'or')).join(' | ');
    case 'not':
      return `-${wrap(query.term, 'not')}`;
    case 'substr':
      return quoteIfNeeded(query.value);
    case 'phrase':
      return JSON.stringify(query.value);
    case 'regex':
      return `/${query.source}/${query.flags}`;
    case 'glob':
      return `path:${query.pattern}`;
    case 'field': {
      if (query.field === 'facet') {
        const key = query.key ?? '';
        return query.cmp === 'exists' ? `facet:${key}` : `facet:${key}=${query.value}`;
      }
      if (query.field === 'path') {
        if (query.cmp === 'under') return `in:${query.value}`;
        return `path:${quoteIfNeeded(query.value)}`;
      }
      if (query.field === 'date') {
        return `${query.cmp === 'before' ? 'before' : 'after'}:${query.value}`;
      }
      const name = FIELD_SYNTAX[query.field] ?? query.field;
      return `${name}:${quoteIfNeeded(query.value)}`;
    }
  }
}

function wrap(query: Query, parent: 'and' | 'or' | 'not'): string {
  const needsParens =
    (parent === 'and' && query.op === 'or') ||
    (parent === 'not' && (query.op === 'and' || query.op === 'or'));
  const text = formatQuery(query);
  return needsParens ? `(${text})` : text;
}
