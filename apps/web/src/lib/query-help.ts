import { formatQuery, queryContains, type Query } from '@lattice/search';
import type { ParseError } from '@lattice/search';

/**
 * Presenting a query back to the person typing it.
 *
 * Three jobs, all pure so they can be tested without a DOM: split the source into the runs that
 * do and do not carry a diagnostic, so the bad token can be underlined in place; turn the clauses
 * a provider could not evaluate into a sentence a human can act on, in two registers — the
 * palette's and a lens's; and read out of the AST an intent that is a query *option* rather than
 * a clause, which today is `is:archived`.
 *
 * There used to be a fourth: a standing notice that `facet:` matched authored facets only,
 * because inheritance was not built. It is gone rather than reworded — migration 0007 made
 * inheritance real, and a warning telling somebody to stop using a filter that works is worse
 * than no warning at all.
 */

export interface QuerySegment {
  text: string;
  start: number;
  end: number;
  /** The diagnostics covering this run. Empty for ordinary text. */
  errors: readonly ParseError[];
}

/**
 * Cut the source into runs by diagnostic coverage.
 *
 * Errors may overlap and may be zero-width (an insertion point, such as a missing closing paren).
 * A zero-width error is widened by one character so there is something to draw, clamped to the
 * end of the string — an underline nobody can see is the same as no underline.
 */
export function segmentQuery(source: string, errors: readonly ParseError[]): QuerySegment[] {
  if (source === '') return [];
  if (errors.length === 0) {
    return [{ text: source, start: 0, end: source.length, errors: [] }];
  }

  const spans = errors.map((error) => {
    const start = clamp(error.start, 0, source.length);
    const end = clamp(Math.max(error.end, error.start + 1), start, source.length);
    // A diagnostic at the very end of the string has nowhere to widen into; step back instead.
    if (start === end && start > 0) return { error, start: start - 1, end };
    return { error, start, end };
  });

  const cuts = new Set<number>([0, source.length]);
  for (const span of spans) {
    cuts.add(span.start);
    cuts.add(span.end);
  }

  const ordered = [...cuts].sort((a, b) => a - b);
  const segments: QuerySegment[] = [];
  for (let i = 0; i < ordered.length - 1; i += 1) {
    const start = ordered[i]!;
    const end = ordered[i + 1]!;
    if (start >= end) continue;
    segments.push({
      text: source.slice(start, end),
      start,
      end,
      errors: spans.filter((span) => span.start < end && span.end > start).map((s) => s.error),
    });
  }
  return segments;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

/**
 * The clauses a provider declared it could not evaluate, as sentences.
 *
 * `LocalNodeProvider` returns a superset for `has:blocker` (edges are not in the corpus) and for
 * body clauses (node bodies are unbounded and the snapshot omits them). Presenting a superset as
 * an answer is the failure mode the whole `unsupported` channel exists to prevent, so this is
 * rendered as a warning next to the results and never swallowed.
 */
export function describeUnsupported(unsupported: readonly Query[]): string[] {
  return unsupported.map((clause) => {
    const source = formatQuery(clause);
    const shown = source === '' ? 'part of the query' : `\`${source}\``;
    if (clause.op === 'field' && clause.field === 'has' && clause.value === 'blocker') {
      return `${shown} was not applied — edges are not in the client index, so blocked nodes are not distinguished here.`;
    }
    if (clause.op === 'field' && clause.field === 'body') {
      return `${shown} was not applied — node bodies are not shipped to the client index, so this matched on everything else instead.`;
    }
    return `${shown} was not applied by the local index; these results are a superset.`;
  });
}

/**
 * The same contract, for a result that arrived from the server.
 *
 * `LensEvaluation.unsupported` is a list of *source strings*, not `Query` nodes — the server
 * formats each clause on its way out, because a lens's compiled AST is deliberately not on the
 * wire. So this is the twin of `describeUnsupported` above rather than a caller of it.
 *
 * The wording is harder than the palette's, and the difference is not cosmetic. A search box
 * showing a superset is a list with extra rows in it, and a reader can see them. A lens showing a
 * superset is a *number* — the rollup and every group total are aggregates over the whole match
 * set, not over the visible rows — and a wrong number is the one thing on that page nobody can
 * see through. So this says the clause was not applied, and says which parts of the answer are
 * therefore a superset, in that order.
 */
export function describeEvaluatedUnsupported(unsupported: readonly string[]): string[] {
  return unsupported.map((source) => {
    const shown = source.trim() === '' ? 'Part of this query' : `\`${source}\``;
    return `${shown} could not be evaluated and was NOT applied. The rows below, the counts above them, and every group total describe a superset of what this lens asks for.`;
  });
}

/**
 * Whether the query asks for archived work.
 *
 * `includeArchived` is a query *option* on the provider, not a clause, and it defaults to false —
 * archived work is not what you are looking for. But `is:archived` compiles to a `has:archived`
 * clause, and running that with the option off filters out precisely the rows it asks for, so
 * the box would answer "nothing" to a question with an obvious answer. Reading the intent out of
 * the AST is the fix: type `is:archived` and you get archived nodes.
 */
export function wantsArchived(query: Query): boolean {
  return queryContains(
    query,
    (node) => node.op === 'field' && node.field === 'has' && node.value === 'archived',
  );
}

export interface SyntaxRow {
  form: string;
  meaning: string;
}

/**
 * The cheat sheet, shown inline under the box.
 *
 * Abridged from `packages/search/README.md` to the forms worth discovering while typing. The
 * full table lives in the module that owns the grammar; duplicating all of it here would
 * guarantee the two disagree within a month.
 */
export const SYNTAX_HELP: readonly SyntaxRow[] = [
  { form: 'inven ui', meaning: 'both, anywhere, as substrings' },
  { form: 'inven | combat', meaning: 'either' },
  { form: '-done', meaning: 'not matching' },
  { form: '"drop shadow"', meaning: 'exact phrase' },
  { form: '/FX_[A-Z]{2,}/', meaning: 'real JavaScript regex; /hud/i for flags' },
  { form: 'path:Game.*.UI', meaning: 'path glob; ** spans segments' },
  { form: 'in:Game.Audio', meaning: 'inside that subtree' },
  { form: 'state:approved', meaning: 'a literal state your workflow defines' },
  { form: 'is:blocked', meaning: 'a fixed category; is:live is open+active+blocked' },
  { form: 'kind:bug', meaning: 'node kind' },
  { form: 'assignee:dana', meaning: 'owner handle; has:assignee for any' },
  { form: 'pm:inv-pm', meaning: 'PM handle — an agent or a person; has:pm for any' },
  { form: 'is:archived', meaning: 'include archived work, which is hidden by default' },
];
