import { LIVE_CATEGORIES } from '@lattice/schema';
import type { Query } from '../ast.js';
import { compileGlob } from '../glob.js';
import {
  openStateComponent,
  recencyComponent,
  titleScore,
  totalScore,
  type RankWeights,
} from '../rank.js';
import type { Highlight, MessageDoc, ScoreComponent } from '../types.js';

/**
 * Evaluating and scoring a query against one message document, in JavaScript.
 *
 * This has two jobs, and it matters that they are the same code. It re-checks the residual —
 * the clauses the SQL planner could not push, `regex` above all — over the candidate rows
 * Postgres returned. And it scores every surviving row with the same additive model the client
 * index uses, so a node hit and a message hit are comparable numbers when the UI merges them
 * into one list.
 */

const LIVE_SET: ReadonlySet<string> = new Set<string>(LIVE_CATEGORIES);

export interface MessageEvaluation {
  readonly match: boolean;
  readonly components: ScoreComponent[];
  readonly highlights: Highlight[];
}

export interface EvaluateOptions {
  /**
   * Trust SQL on the text clauses.
   *
   * In `fts` mode Postgres matched on stemmed lexemes, so `runs` legitimately found `running`.
   * Re-checking that in JavaScript with `indexOf` would throw the row away — the two are
   * different languages, and the engine that answered the query is the one that decides
   * membership. Scoring still prefers a literal hit when there is one.
   */
  readonly assumeTextMatched?: boolean;
}

export function evaluateMessage(
  query: Query,
  doc: MessageDoc,
  weights: RankWeights,
  now: number,
  options: EvaluateOptions = {},
): MessageEvaluation {
  const components: ScoreComponent[] = [];
  const highlights: Highlight[] = [];
  const assumeText = options.assumeTextMatched ?? false;
  const match = evaluate(query, doc, weights, components, highlights, assumeText);
  if (!match) return { match: false, components: [], highlights: [] };

  components.push(recencyComponent(weights, doc.createdAt, now));
  if (LIVE_SET.has(doc.stateCategory)) {
    components.push(openStateComponent(weights, doc.state));
  }
  return { match: true, components, highlights };
}

/** True when `query` holds for `doc`, ignoring scoring. Used for residual filtering. */
export function testMessage(query: Query, doc: MessageDoc, options: EvaluateOptions = {}): boolean {
  return evaluate(query, doc, null, null, null, options.assumeTextMatched ?? false);
}

function evaluate(
  query: Query,
  doc: MessageDoc,
  weights: RankWeights | null,
  components: ScoreComponent[] | null,
  highlights: Highlight[] | null,
  assumeText: boolean,
): boolean {
  switch (query.op) {
    case 'all':
      return true;

    case 'and': {
      for (const term of query.terms) {
        if (!evaluate(term, doc, weights, components, highlights, assumeText)) return false;
      }
      return true;
    }

    case 'or': {
      // Same rule as the client index: an OR contributes its best satisfied branch, not the sum.
      let matched = false;
      let best: ScoreComponent[] | null = null;
      let bestHighlights: Highlight[] = [];
      let bestTotal = -Infinity;
      for (const term of query.terms) {
        const branchComponents: ScoreComponent[] = [];
        const branchHighlights: Highlight[] = [];
        if (!evaluate(term, doc, weights, branchComponents, branchHighlights, assumeText)) continue;
        matched = true;
        const total = totalScore(branchComponents);
        if (total > bestTotal) {
          bestTotal = total;
          best = branchComponents;
          bestHighlights = branchHighlights;
        }
      }
      if (matched && best !== null && components !== null && highlights !== null) {
        components.push(...best);
        highlights.push(...bestHighlights);
      }
      return matched;
    }

    case 'not':
      return !evaluate(query.term, doc, null, null, null, assumeText);

    case 'substr':
    case 'phrase':
      return matchText(query.value.toLowerCase(), doc, weights, components, highlights, assumeText);

    case 'regex': {
      const regex = new RegExp(query.source, query.flags);
      const inText = regex.exec(doc.text);
      if (inText !== null) {
        push(components, weights, (w) => ({
          signal: 'body',
          weight: w.body,
          detail: 'regex matched message text',
        }));
        highlights?.push({
          field: 'body',
          start: inText.index,
          end: inText.index + inText[0].length,
        });
        return true;
      }
      const inPath = regex.test(doc.path);
      const inTitle = regex.test(doc.title);
      if (inPath || inTitle) {
        push(components, weights, (w) => ({
          signal: inPath ? 'pathSubstring' : 'title',
          weight: inPath ? w.pathSubstring : w.title,
          detail: 'regex matched channel',
        }));
        return true;
      }
      return false;
    }

    case 'glob':
      if (!compileGlob(query.pattern).regex.test(doc.path)) return false;
      pushFilter(components, `path glob ${query.pattern}`);
      return true;

    case 'field':
      return matchField(query, doc, weights, components, highlights, assumeText);
  }
}

function matchText(
  needle: string,
  doc: MessageDoc,
  weights: RankWeights | null,
  components: ScoreComponent[] | null,
  highlights: Highlight[] | null,
  assumeText: boolean,
): boolean {
  const textAt = doc.text.toLowerCase().indexOf(needle);
  const pathAt = doc.path.toLowerCase().indexOf(needle);
  const titleAt = doc.title.toLowerCase().indexOf(needle);
  if (textAt === -1 && pathAt === -1 && titleAt === -1) {
    if (!assumeText) return false;
    push(components, weights, (w) => ({
      signal: 'body',
      weight: w.body,
      detail: 'stemmed match in message text',
    }));
    return true;
  }

  if (pathAt !== -1) {
    const segments = doc.path.toLowerCase().split('.');
    const exact = segments.includes(needle);
    const prefix = !exact && segments.some((segment) => segment.startsWith(needle));
    push(components, weights, (w) => ({
      signal: exact ? 'exactSegment' : prefix ? 'segmentPrefix' : 'pathSubstring',
      weight: exact ? w.exactSegment : prefix ? w.segmentPrefix : w.pathSubstring,
      detail: 'channel path',
    }));
    highlights?.push({ field: 'path', start: pathAt, end: pathAt + needle.length });
  } else if (titleAt !== -1) {
    push(components, weights, (w) => ({
      signal: 'title',
      weight: titleScore(w, titleAt, doc.title.length),
      detail: `channel title at ${titleAt}`,
    }));
    highlights?.push({ field: 'title', start: titleAt, end: titleAt + needle.length });
  } else {
    push(components, weights, (w) => ({ signal: 'body', weight: w.body, detail: 'message text' }));
    highlights?.push({ field: 'body', start: textAt, end: textAt + needle.length });
  }
  return true;
}

function matchField(
  query: Extract<Query, { op: 'field' }>,
  doc: MessageDoc,
  weights: RankWeights | null,
  components: ScoreComponent[] | null,
  highlights: Highlight[] | null,
  assumeText: boolean,
): boolean {
  const lower = query.value.toLowerCase();

  switch (query.field) {
    case 'path': {
      const path = doc.path.toLowerCase();
      if (query.cmp === 'under') {
        if (path !== lower && !path.startsWith(`${lower}.`)) return false;
        pushFilter(components, `under ${query.value}`);
        return true;
      }
      if (!path.includes(lower)) return false;
      return matchText(lower, doc, weights, components, highlights, assumeText);
    }

    case 'title':
      if (!doc.title.toLowerCase().includes(lower)) return false;
      pushFilter(components, `title contains ${query.value}`);
      return true;

    case 'body':
      if (!doc.text.toLowerCase().includes(lower)) return false;
      push(components, weights, (w) => ({
        signal: 'body',
        weight: w.body,
        detail: 'message text',
      }));
      return true;

    case 'objective':
      if (!(doc.objective ?? '').toLowerCase().includes(lower)) return false;
      pushFilter(components, 'objective');
      return true;

    case 'facet': {
      const values = doc.facets[query.key ?? ''];
      if (query.cmp === 'exists') {
        if (values === undefined || values.length === 0) return false;
        pushFilter(components, `has facet ${query.key}`);
        return true;
      }
      if (values === undefined || !values.includes(query.value)) return false;
      pushFilter(components, `facet ${query.key}=${query.value}`);
      return true;
    }

    case 'state':
      if (doc.state !== query.value) return false;
      pushFilter(components, `state ${query.value}`);
      return true;

    case 'stateCategory':
      if (doc.stateCategory !== query.value) return false;
      pushFilter(components, `category ${query.value}`);
      return true;

    case 'kind':
      if (doc.nodeKind.toLowerCase() !== lower) return false;
      pushFilter(components, `kind ${query.value}`);
      return true;

    case 'author':
      if ((doc.author ?? '').toLowerCase() !== lower) return false;
      pushFilter(components, `from ${query.value}`);
      return true;

    case 'assignee':
      if ((doc.assignee ?? '').toLowerCase() !== lower) return false;
      pushFilter(components, `assigned to ${query.value}`);
      return true;

    case 'pm':
      if ((doc.pm ?? '').toLowerCase() !== lower) return false;
      pushFilter(components, `pm ${query.value}`);
      return true;

    case 'class':
      if (doc.messageClass !== query.value) return false;
      pushFilter(components, `${query.value} message`);
      return true;

    case 'date': {
      const at = Date.parse(query.value);
      const ok = query.cmp === 'before' ? doc.createdAt < at : doc.createdAt >= at;
      if (!ok) return false;
      pushFilter(components, `${query.cmp} ${query.value}`);
      return true;
    }

    case 'has': {
      const ok = hasTarget(query.value, doc);
      if (!ok) return false;
      pushFilter(components, `has ${query.value}`);
      return true;
    }

    case 'lens':
      // Unreachable in practice, and `false` rather than `true` deliberately. A `lens:` term is
      // expanded before evaluation (see the `lens` entry in `FieldName`); one that survived to
      // here was handed to the planner unexpanded, came back as a residual, and is now being
      // re-checked against a message. There is nothing on a message to check it against, and a
      // residual answering `true` would silently widen a query the SQL half had already declined
      // to narrow.
      return false;
  }
}

function hasTarget(target: string, doc: MessageDoc): boolean {
  switch (target) {
    case 'assignee':
      return doc.assignee !== null;
    case 'pm':
      return doc.pm !== null;
    case 'objective':
      return (doc.objective ?? '').length > 0;
    case 'body':
      return doc.text.length > 0;
    case 'children':
      return doc.hasChildren;
    case 'decision':
      return doc.isDecision;
    case 'thread':
      return doc.hasThread;
    case 'progress':
      return doc.hasProgress;
    case 'facet':
      return Object.keys(doc.facets).length > 0;
    case 'archived':
      return doc.archived;
    case 'blocker':
      return doc.hasBlocker;
    default:
      return false;
  }
}

function push(
  components: ScoreComponent[] | null,
  weights: RankWeights | null,
  build: (weights: RankWeights) => ScoreComponent,
): void {
  if (components === null || weights === null) return;
  components.push(build(weights));
}

function pushFilter(components: ScoreComponent[] | null, detail: string): void {
  components?.push({ signal: 'filter', weight: 0, detail });
}
