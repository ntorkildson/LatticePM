import type { ResultKind } from './ast.js';
import type { ScoreComponent, SearchResult } from './types.js';

/**
 * Ranking.
 *
 * The doc's model, unchanged and deliberately dumb (§6.5): a short ordered list of additive
 * signals, then two boosts. Every number below is visible on every result as a `ScoreComponent`,
 * which is the whole point — a ranker nobody can explain is a bug generator, and on a corpus
 * this size the user can usually see all the candidates anyway.
 *
 * The ordering the weights encode:
 *
 *   exact path segment  >  path segment prefix  >  title  >  path substring  >  facet  >  body
 *
 * with `title` capped (base plus earliness) below `segmentPrefix` so the tiers cannot cross.
 */
export interface RankWeights {
  /** A whole path segment equals the term: `ui` matching the segment `UI`. */
  readonly exactSegment: number;
  /** A path segment starts with the term: `inven` matching `Inventory`. */
  readonly segmentPrefix: number;
  /** Title contains the term. */
  readonly title: number;
  /** Added to `title` on a sliding scale, full value at position 0. */
  readonly titleEarliness: number;
  /** The term appears somewhere in the path but not aligned to a segment boundary. */
  readonly pathSubstring: number;
  readonly objective: number;
  readonly facetValue: number;
  readonly body: number;
  /** Maximum recency contribution, at zero age. Decays logarithmically. */
  readonly recency: number;
  /** Flat bump for work that has not left the board — you almost always mean the live one. */
  readonly openState: number;
}

export const DEFAULT_WEIGHTS: RankWeights = {
  exactSegment: 100,
  segmentPrefix: 60,
  title: 40,
  titleEarliness: 10,
  pathSubstring: 20,
  objective: 12,
  facetValue: 15,
  body: 8,
  recency: 15,
  openState: 8,
};

const MS_PER_DAY = 86_400_000;

/**
 * Title contribution, weighted toward earlier positions.
 *
 * Base plus a linear earliness term, so `Inventory UI` outranks `Legacy Inventory` for `inven`
 * without either of them being able to overtake a path-segment-prefix hit.
 */
export function titleScore(weights: RankWeights, position: number, titleLength: number): number {
  if (titleLength <= 0) return weights.title;
  const earliness = Math.max(0, 1 - position / titleLength);
  return weights.title + weights.titleEarliness * earliness;
}

/**
 * Log decay on last activity.
 *
 * Full weight today, half at nine days, a third at ninety-nine. Log rather than linear because
 * the interesting distinction is "this week versus last month", not "Tuesday versus Wednesday".
 */
export function recencyBoost(weights: RankWeights, updatedAt: number, now: number): number {
  const ageDays = Math.max(0, (now - updatedAt) / MS_PER_DAY);
  return weights.recency / (1 + Math.log10(1 + ageDays));
}

export function recencyComponent(
  weights: RankWeights,
  updatedAt: number,
  now: number,
): ScoreComponent {
  const ageDays = Math.max(0, (now - updatedAt) / MS_PER_DAY);
  return {
    signal: 'recency',
    weight: recencyBoost(weights, updatedAt, now),
    detail: ageDays < 1 ? 'active today' : `${Math.round(ageDays)} days old`,
  };
}

export function openStateComponent(weights: RankWeights, state: string): ScoreComponent {
  return { signal: 'openState', weight: weights.openState, detail: `open (${state})` };
}

export function totalScore(components: readonly ScoreComponent[]): number {
  let sum = 0;
  for (const component of components) sum += component.weight;
  return sum;
}

/** A node is a destination and a message is a citation, so nodes win ties (§6.5). */
function kindRank(kind: ResultKind): number {
  return kind === 'node' ? 0 : 1;
}

/**
 * Total ordering over results.
 *
 * Score first, then kind, then path, then id. The last two are not aesthetic: without a total
 * order, two runs of the same query over the same corpus can differ, and "the list jumped while
 * I was reading it" is indistinguishable from a ranking bug.
 */
export function compareResults(a: SearchResult, b: SearchResult): number {
  if (b.score !== a.score) return b.score - a.score;
  const kinds = kindRank(a.kind) - kindRank(b.kind);
  if (kinds !== 0) return kinds;
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
