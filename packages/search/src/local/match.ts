import type { Query } from '../ast.js';
import { compileGlob } from '../glob.js';
import { titleScore, type RankWeights } from '../rank.js';
import type { Highlight, ScoreComponent } from '../types.js';
import type { NodeStore } from './store.js';

/**
 * Compiling a `Query` into a matcher over the columnar store.
 *
 * Regular expressions are matched against the original strings and substrings against the
 * pre-lowercased ones. That is not an optimisation detail: `/UI/` must be case-sensitive and
 * `ui` must not be, and doing both from one copy of the text would make one of them wrong.
 */

/**
 * A compiled clause.
 *
 * `test` is a cheap boolean and runs for every row in the corpus. `score` returns a number and
 * *optionally* explains itself, and that split is the difference between a snappy box and a
 * stuttering one. A one-letter query matches most of a 20,000-node corpus; building a
 * `ScoreComponent[]` and a `Highlight[]` for every one of those matches costs several times more
 * than the scan that found them. So the scan scores numerically with no allocation, the top
 * results are selected, and only those few are asked to explain themselves — which is why the
 * explanation can be as detailed as it likes without anyone paying for it.
 */
export interface Compiled {
  test(row: number): boolean;
  score(row: number, components: ScoreComponent[] | null, highlights: Highlight[] | null): number;
}

export interface CompileResult extends Compiled {
  /**
   * Clauses this provider could not evaluate.
   *
   * They are compiled as pass-through, so results are a superset rather than an error, and the
   * batch reports them so the UI can say "this part of your query was not applied" instead of
   * presenting a wrong answer as an answer.
   *
   * "Superset" holds under negation too, which took a fix: see `not` in `compileNode`.
   */
  readonly unsupported: readonly Query[];
}

const PASS: Compiled = { test: () => true, score: () => 0 };
const FAIL: Compiled = { test: () => false, score: () => 0 };

export function compile(query: Query, store: NodeStore, weights: RankWeights): CompileResult {
  const unsupported: Query[] = [];
  const compiled = compileNode(query, store, weights, unsupported);
  return { test: compiled.test, score: compiled.score, unsupported };
}

function compileNode(
  query: Query,
  store: NodeStore,
  weights: RankWeights,
  unsupported: Query[],
): Compiled {
  switch (query.op) {
    case 'all':
      return PASS;

    case 'and': {
      const terms = query.terms.map((term) => compileNode(term, store, weights, unsupported));
      return {
        test: (row) => {
          for (const term of terms) if (!term.test(row)) return false;
          return true;
        },
        score: (row, components, highlights) => {
          let total = 0;
          for (const term of terms) total += term.score(row, components, highlights);
          return total;
        },
      };
    }

    case 'or': {
      const terms = query.terms.map((term) => compileNode(term, store, weights, unsupported));
      return {
        test: (row) => {
          for (const term of terms) if (term.test(row)) return true;
          return false;
        },
        // An OR contributes its best-scoring satisfied branch, not the sum of them. Otherwise
        // `a | b` would rank a document matching both above the one the user was looking for,
        // purely for also matching the alternative they offered as a fallback.
        score: (row, components, highlights) => {
          let best = -Infinity;
          let bestTerm: Compiled | null = null;
          for (const term of terms) {
            if (!term.test(row)) continue;
            const total = term.score(row, null, null);
            if (total > best) {
              best = total;
              bestTerm = term;
            }
          }
          if (bestTerm === null) return 0;
          // Explain only the winner, and only when someone asked for an explanation.
          if (components !== null) bestTerm.score(row, components, highlights);
          return best;
        },
      };
    }

    case 'not': {
      /**
       * A clause this provider cannot evaluate must not become "matches nothing" here.
       *
       * Everything unsupported compiles to `PASS` and is declared, so a result list is a superset
       * of the truth rather than a wrong answer. Inverting that turns it into `FAIL`, and the
       * superset becomes the empty set — `-lens:Lens.UI` matching zero nodes while the palette
       * says the clause was not applied, which is the worst pairing available: a confident empty
       * answer beside a note admitting it could not be computed. `-has:blocker` and `-body:` had
       * the same shape long before `lens:` made it easy to reach.
       *
       * So the whole `not` passes through whenever compiling its child declared anything. That is
       * deliberately the SUBTREE and not just a bare unsupported child: for `-(lens:X title:y)`
       * the child compiles to `title:y` alone, and negating that is NARROWER than the truth
       * (`NOT (lens ∧ title) ⊇ NOT title`), so it would drop rows that really do match. Passing
       * through is the only answer that stays a superset in every arrangement.
       *
       * The declarations the child pushed stay on `unsupported` — they are what the palette reads
       * to annotate the query — so this widens the results without hiding why.
       */
      const declaredBefore = unsupported.length;
      const inner = compileNode(query.term, store, weights, unsupported);
      if (unsupported.length > declaredBefore) return PASS;
      return { test: (row) => !inner.test(row), score: () => 0 };
    }

    case 'substr':
    case 'phrase':
      return compileText(query.value.toLowerCase(), store, weights);

    case 'regex':
      return compileRegex(query.source, query.flags, store, weights);

    case 'glob': {
      const { regex } = compileGlob(query.pattern);
      return {
        test: (row) => regex.test(store.paths[row]!),
        score: (_row, components) => {
          components?.push({ signal: 'filter', weight: 0, detail: `path glob ${query.pattern}` });
          return 0;
        },
      };
    }

    case 'field':
      return compileField(query, store, weights, unsupported);
  }
}

// ---------------------------------------------------------------------------
// Text clauses
// ---------------------------------------------------------------------------

/**
 * Which field produced a text clause's best hit.
 *
 * Plain numeric constants rather than a `const enum`, which `isolatedModules` forbids.
 */
const Hit = {
  None: 0,
  Body: 1,
  FacetValue: 2,
  Objective: 3,
  PathSubstring: 4,
  Title: 5,
  SegmentPrefix: 6,
  ExactSegment: 7,
} as const;
type Hit = (typeof Hit)[keyof typeof Hit];

/**
 * The default semantics: literal, case-insensitive substring across every text a node carries.
 *
 * `indexOf` on a pre-lowercased string, no tokenisation, no stemming, no word boundaries.
 * Typing `inven` matches `Inventory`, which is the one thing a stemmed tokenizer always gets
 * wrong and the reason this box feels like Everything.
 */
function compileText(needle: string, store: NodeStore, weights: RankWeights): Compiled {
  const searchBodies = store.hasBodies;

  return {
    // One `includes` over the joined haystack rather than five over the columns. See NodeStore.
    test: (row) => store.haystack[row]!.includes(needle),

    score: (row, components, highlights) => {
      let hit: Hit = Hit.None;
      let weight = 0;
      let segment = '';

      // Path first: it holds the top two rungs of the ladder.
      const pathAt = store.pathsLower[row]!.indexOf(needle);
      if (pathAt !== -1) {
        const segments = store.segments[row]!;
        let exact = false;
        let prefix = false;
        for (const candidate of segments) {
          if (candidate === needle) {
            exact = true;
            segment = candidate;
            break;
          }
          if (!prefix && candidate.startsWith(needle)) {
            prefix = true;
            segment = candidate;
          }
        }
        hit = exact ? Hit.ExactSegment : prefix ? Hit.SegmentPrefix : Hit.PathSubstring;
        weight = exact
          ? weights.exactSegment
          : prefix
            ? weights.segmentPrefix
            : weights.pathSubstring;
      }

      const titleLower = store.titlesLower[row]!;
      const titleAt = titleLower.indexOf(needle);
      if (titleAt !== -1) {
        const titleWeight = titleScore(weights, titleAt, titleLower.length);
        if (titleWeight > weight) {
          hit = Hit.Title;
          weight = titleWeight;
        }
      }

      const objectiveAt = store.objectivesLower[row]!.indexOf(needle);
      if (objectiveAt !== -1 && weights.objective > weight) {
        hit = Hit.Objective;
        weight = weights.objective;
      }

      if (weights.facetValue > weight && store.facetText[row]!.includes(needle)) {
        hit = Hit.FacetValue;
        weight = weights.facetValue;
      }

      const bodyAt = searchBodies ? store.bodiesLower[row]!.indexOf(needle) : -1;
      if (bodyAt !== -1 && weights.body > weight) {
        hit = Hit.Body;
        weight = weights.body;
      }

      if (components !== null && hit !== Hit.None) {
        components.push({
          signal: signalName(hit),
          weight,
          detail: detailFor(hit, segment, titleAt),
        });
      }
      if (highlights !== null) {
        if (pathAt !== -1) {
          highlights.push({ field: 'path', start: pathAt, end: pathAt + needle.length });
        }
        if (titleAt !== -1) {
          highlights.push({ field: 'title', start: titleAt, end: titleAt + needle.length });
        }
        if (objectiveAt !== -1) {
          highlights.push({
            field: 'objective',
            start: objectiveAt,
            end: objectiveAt + needle.length,
          });
        }
        if (bodyAt !== -1) {
          highlights.push({ field: 'body', start: bodyAt, end: bodyAt + needle.length });
        }
      }
      return weight;
    },
  };
}

function signalName(hit: Hit): string {
  switch (hit) {
    case Hit.ExactSegment:
      return 'exactSegment';
    case Hit.SegmentPrefix:
      return 'segmentPrefix';
    case Hit.Title:
      return 'title';
    case Hit.PathSubstring:
      return 'pathSubstring';
    case Hit.Objective:
      return 'objective';
    case Hit.FacetValue:
      return 'facetValue';
    default:
      return 'body';
  }
}

function detailFor(hit: Hit, segment: string, titleAt: number): string {
  switch (hit) {
    case Hit.ExactSegment:
      return `segment '${segment}'`;
    case Hit.SegmentPrefix:
      return `segment '${segment}' starts with it`;
    case Hit.Title:
      return `title at ${titleAt}`;
    case Hit.PathSubstring:
      return 'in path';
    case Hit.Objective:
      return 'objective';
    case Hit.FacetValue:
      return 'facet value';
    default:
      return 'body';
  }
}

/**
 * Real JavaScript `RegExp`, including lookarounds and backreferences.
 *
 * This is the payoff for holding the node corpus client-side (§6.2): no escaping layer, no
 * dialect translation, and nobody has to be told why their lookbehind does not work here.
 */
function compileRegex(
  source: string,
  flags: string,
  store: NodeStore,
  weights: RankWeights,
): Compiled {
  const regex = new RegExp(source, flags);
  const searchBodies = store.hasBodies;
  return {
    test: (row) =>
      regex.test(store.paths[row]!) ||
      regex.test(store.titles[row]!) ||
      regex.test(store.objectives[row]!) ||
      (searchBodies && regex.test(store.bodies[row]!)),

    score: (row, components, highlights) => {
      const pathMatch = regex.exec(store.paths[row]!);
      if (pathMatch !== null) {
        highlights?.push({
          field: 'path',
          start: pathMatch.index,
          end: pathMatch.index + pathMatch[0].length,
        });
        components?.push({
          signal: 'pathSubstring',
          weight: weights.pathSubstring,
          detail: 'regex matched path',
        });
        return weights.pathSubstring;
      }
      const titleMatch = regex.exec(store.titles[row]!);
      if (titleMatch !== null) {
        const weight = titleScore(weights, titleMatch.index, store.titles[row]!.length);
        highlights?.push({
          field: 'title',
          start: titleMatch.index,
          end: titleMatch.index + titleMatch[0].length,
        });
        components?.push({ signal: 'title', weight, detail: 'regex matched title' });
        return weight;
      }
      components?.push({ signal: 'body', weight: weights.body, detail: 'regex matched text' });
      return weights.body;
    },
  };
}

// ---------------------------------------------------------------------------
// Field clauses
// ---------------------------------------------------------------------------

/** A structural filter contributes no score; it decides membership and lets the boosts order. */
function asFilter(test: (row: number) => boolean, detail: string): Compiled {
  return {
    test,
    score: (_row, components) => {
      components?.push({ signal: 'filter', weight: 0, detail });
      return 0;
    },
  };
}

function compileField(
  query: Extract<Query, { op: 'field' }>,
  store: NodeStore,
  weights: RankWeights,
  unsupported: Query[],
): Compiled {
  const value = query.value;
  const lower = value.toLowerCase();

  switch (query.field) {
    case 'path':
      if (query.cmp === 'under') {
        const prefix = `${lower}.`;
        return asFilter(
          (row) => store.pathsLower[row]! === lower || store.pathsLower[row]!.startsWith(prefix),
          `under ${value}`,
        );
      }
      // Scoped to the path, but scored on the same ladder a bare term would use.
      return withTest(
        (row) => store.pathsLower[row]!.includes(lower),
        compileText(lower, store, weights),
      );

    case 'title':
      return withTest((row) => store.titlesLower[row]!.includes(lower), {
        test: () => true,
        score: (row, components, highlights) => {
          const at = store.titlesLower[row]!.indexOf(lower);
          const weight = titleScore(weights, at, store.titlesLower[row]!.length);
          highlights?.push({ field: 'title', start: at, end: at + lower.length });
          components?.push({ signal: 'title', weight, detail: `title at ${at}` });
          return weight;
        },
      });

    case 'objective':
      return withTest((row) => store.objectivesLower[row]!.includes(lower), {
        test: () => true,
        score: (_row, components) => {
          components?.push({ signal: 'objective', weight: weights.objective, detail: 'objective' });
          return weights.objective;
        },
      });

    case 'body':
      if (!store.hasBodies) {
        // The snapshot does not ship node bodies (§6.3), so this cannot be answered here. Pass
        // through and declare it rather than returning an empty list that looks authoritative.
        unsupported.push(query);
        return PASS;
      }
      return withTest((row) => store.bodiesLower[row]!.includes(lower), {
        test: () => true,
        score: (_row, components) => {
          components?.push({ signal: 'body', weight: weights.body, detail: 'body' });
          return weights.body;
        },
      });

    case 'facet': {
      const key = query.key ?? '';
      if (query.cmp === 'exists') {
        return asFilter((row) => {
          const values = store.facets[row]![key];
          return values !== undefined && values.length > 0;
        }, `has facet ${key}`);
      }
      return asFilter((row) => {
        const values = store.facets[row]![key];
        if (values === undefined) return false;
        for (const candidate of values) if (candidate === value) return true;
        return false;
      }, `facet ${key}=${value}`);
    }

    case 'state':
      // A literal, user-defined workflow state. Compared as typed; never checked against a list.
      return asFilter((row) => store.states[row]! === value, `state ${value}`);

    case 'stateCategory':
      return asFilter((row) => store.stateCategories[row]! === value, `category ${value}`);

    case 'kind':
      return asFilter((row) => store.nodeKinds[row]!.toLowerCase() === lower, `kind ${value}`);

    case 'author':
      return asFilter((row) => store.authors[row]?.toLowerCase() === lower, `created by ${value}`);

    case 'assignee':
      return asFilter(
        (row) => store.assignees[row]?.toLowerCase() === lower,
        `assigned to ${value}`,
      );

    case 'pm':
      return asFilter((row) => store.pms[row]?.toLowerCase() === lower, `pm ${value}`);

    case 'class':
      // Message class. A node is neither a user message nor a system message.
      return FAIL;

    case 'lens':
      /**
       * Declared, never guessed at — and this is the clause that keeps the box instant.
       *
       * Resolving `lens:Lens.UI` means reading a row, and this provider runs in a browser against
       * an in-memory corpus with no connection to anything. The tempting alternatives are both
       * wrong: fetching the lens would turn every keystroke of `lens:` into a round trip, which
       * is exactly the latency this index exists to remove, and matching on the ref as text would
       * return confidently wrong rows.
       *
       * So the clause is compiled to the shared `PASS` — no allocation, no work in `test`, one
       * entry pushed onto `unsupported` at COMPILE time rather than per row — and the palette
       * renders "this part of your query was not applied" beside a result list that is a superset
       * rather than an answer. A caller that needs the real thing evaluates the lens server-side,
       * where the row is one join away.
       */
      unsupported.push(query);
      return PASS;

    case 'date': {
      const at = Date.parse(value);
      if (query.cmp === 'before') {
        return asFilter((row) => store.updatedAt[row]! < at, `updated before ${value}`);
      }
      return asFilter((row) => store.updatedAt[row]! >= at, `updated after ${value}`);
    }

    case 'has':
      return compileHas(query, store, unsupported);
  }
}

/** Narrow a clause's membership test while keeping its scoring behaviour. */
function withTest(test: (row: number) => boolean, scorer: Compiled): Compiled {
  return { test, score: scorer.score };
}

function compileHas(
  query: Extract<Query, { op: 'field' }>,
  store: NodeStore,
  unsupported: Query[],
): Compiled {
  switch (query.value) {
    case 'assignee':
      return asFilter((row) => store.assignees[row] !== null, 'has assignee');
    case 'pm':
      return asFilter((row) => store.pms[row] !== null, 'has pm');
    case 'objective':
      return asFilter((row) => store.objectives[row]!.length > 0, 'has objective');
    case 'children':
      return asFilter((row) => store.hasChildren(row), 'has children');
    case 'facet':
      return asFilter((row) => Object.keys(store.facets[row]!).length > 0, 'has facets');
    case 'progress':
      return asFilter((row) => store.hasProgress[row]!, 'has progress');
    case 'archived':
      return asFilter((row) => store.archived[row]!, 'archived');
    case 'body':
      if (!store.hasBodies) {
        unsupported.push(query);
        return PASS;
      }
      return asFilter((row) => store.bodies[row]!.length > 0, 'has body');
    case 'decision':
    case 'thread':
      // Message properties. A node has neither.
      return FAIL;
    case 'blocker':
      // Genuinely a node property, and genuinely absent from the snapshot: `blocks` edges are
      // not part of the synced corpus. Declared rather than guessed at.
      unsupported.push(query);
      return PASS;
    default:
      unsupported.push(query);
      return PASS;
  }
}
