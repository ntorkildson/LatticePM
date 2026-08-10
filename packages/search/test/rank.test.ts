import { describe, expect, it } from 'vitest';
import { LocalNodeProvider } from '../src/local/provider.js';
import { parseQueryStrict } from '../src/parse/parse.js';
import { compareResults, DEFAULT_WEIGHTS, recencyBoost } from '../src/rank.js';
import type { SearchResult } from '../src/types.js';
import { daysAgo, makeDoc, NOW } from './helpers/corpus.js';

/**
 * Ranking is asserted as ordering over a named corpus, not as scores.
 *
 * A test that pins a number breaks every time a weight is tuned and tells you nothing about
 * whether the tuning was right. A test that pins an order breaks exactly when the model's
 * behaviour changes, which is the thing anyone actually cares about.
 */

async function rank(
  source: string,
  docs: Parameters<typeof makeDoc>[0][],
): Promise<SearchResult[]> {
  const provider = new LocalNodeProvider();
  await provider.index(docs.map(makeDoc));
  return provider.querySync(parseQueryStrict(source), { now: NOW }).results;
}

function signalsOf(result: SearchResult): string[] {
  return result.components.map((component) => component.signal);
}

describe('the signal ladder', () => {
  it('puts an exact path segment above a segment prefix above a title hit above a path substring', async () => {
    const results = await rank('ui', [
      { path: 'Tech.Guidance.Docs', title: 'Reference' },
      { path: 'Tech.Tools.Editor', title: 'UI toolkit editor' },
      { path: 'Tech.Build.UIPacker', title: 'Atlas packer' },
      { path: 'Game.Inventory.UI', title: 'Inventory panel' },
    ]);

    expect(results.map((result) => result.path)).toEqual([
      'Game.Inventory.UI', // exact segment
      'Tech.Build.UIPacker', // segment prefix
      'Tech.Tools.Editor', // title
      'Tech.Guidance.Docs', // path substring, inside "Guidance"
    ]);
    expect(signalsOf(results[0]!)).toContain('exactSegment');
    expect(signalsOf(results[1]!)).toContain('segmentPrefix');
    expect(signalsOf(results[2]!)).toContain('title');
    expect(signalsOf(results[3]!)).toContain('pathSubstring');
  });

  it('ranks a facet-value hit below a title hit and above a body hit', async () => {
    const results = await rank('art', [
      { path: 'A.Facet', title: 'Nothing', facets: { discipline: ['art'] } },
      { path: 'A.Title', title: 'Art review' },
      { path: 'A.Body', title: 'Nothing', body: 'the art lead signed this off' },
    ]);
    expect(results.map((result) => result.path)).toEqual(['A.Title', 'A.Facet', 'A.Body']);
  });

  it('weights a title match toward earlier positions', async () => {
    const results = await rank('inven', [
      { path: 'A.Late', title: 'Legacy inventory shim' },
      { path: 'A.Early', title: 'Inventory grid' },
    ]);
    expect(results.map((result) => result.path)).toEqual(['A.Early', 'A.Late']);
  });
});

describe('the boosts', () => {
  it('breaks a tie on recency', async () => {
    const results = await rank('hud', [
      { path: 'Game.Old.HUD', title: 'HUD', updatedAt: daysAgo(200) },
      { path: 'Game.New.HUD', title: 'HUD', updatedAt: daysAgo(1) },
      { path: 'Game.Mid.HUD', title: 'HUD', updatedAt: daysAgo(30) },
    ]);
    expect(results.map((result) => result.path)).toEqual([
      'Game.New.HUD',
      'Game.Mid.HUD',
      'Game.Old.HUD',
    ]);
  });

  it('decays recency logarithmically rather than linearly', () => {
    const today = recencyBoost(DEFAULT_WEIGHTS, daysAgo(0), NOW);
    const nineDays = recencyBoost(DEFAULT_WEIGHTS, daysAgo(9), NOW);
    const ninetyNine = recencyBoost(DEFAULT_WEIGHTS, daysAgo(99), NOW);
    expect(today).toBeCloseTo(DEFAULT_WEIGHTS.recency, 6);
    expect(nineDays).toBeCloseTo(DEFAULT_WEIGHTS.recency / 2, 6);
    expect(ninetyNine).toBeCloseTo(DEFAULT_WEIGHTS.recency / 3, 6);
  });

  it('bumps work that has not left the board', async () => {
    const results = await rank('hud', [
      {
        path: 'Game.Done.HUD',
        title: 'HUD',
        state: 'approved',
        stateCategory: 'done',
        updatedAt: daysAgo(5),
      },
      {
        path: 'Game.Live.HUD',
        title: 'HUD',
        state: 'blockout',
        stateCategory: 'active',
        updatedAt: daysAgo(5),
      },
    ]);
    expect(results.map((result) => result.path)).toEqual(['Game.Live.HUD', 'Game.Done.HUD']);
    expect(signalsOf(results[0]!)).toContain('openState');
    expect(signalsOf(results[1]!)).not.toContain('openState');
  });

  it('cannot let a boost overturn a signal tier', async () => {
    const results = await rank('ui', [
      // Stale, closed, but an exact segment.
      {
        path: 'Game.Inventory.UI',
        title: 'x',
        state: 'approved',
        stateCategory: 'done',
        updatedAt: daysAgo(400),
      },
      // Fresh, open, but only a title hit.
      { path: 'Game.Other.Thing', title: 'UI polish', updatedAt: daysAgo(0) },
    ]);
    expect(results[0]!.path).toBe('Game.Inventory.UI');
  });
});

describe('explainability', () => {
  it('exposes every contribution, and they sum to the score', async () => {
    const [result] = await rank('inven', [
      { path: 'Game.Inventory.UI', title: 'Inventory UI', updatedAt: daysAgo(3) },
    ]);
    const sum = result!.components.reduce((total, component) => total + component.weight, 0);
    expect(result!.score).toBeCloseTo(sum, 10);
    expect(signalsOf(result!)).toEqual(['segmentPrefix', 'recency', 'openState']);
    expect(result!.components[0]!.detail).toBe("segment 'inventory' starts with it");
  });

  it('records a filter clause as a zero-weight component so it is visible but not scoring', async () => {
    const [result] = await rank('is:open', [{ path: 'Game.Thing' }]);
    const filter = result!.components.find((component) => component.signal === 'filter');
    expect(filter).toMatchObject({ weight: 0, detail: 'category open' });
  });

  it('returns highlight ranges for the matched text', async () => {
    const [result] = await rank('vent', [{ path: 'Game.Inventory', title: 'Inventory' }]);
    expect(result!.highlights).toEqual([
      { field: 'path', start: 7, end: 11 },
      { field: 'title', start: 2, end: 6 },
    ]);
  });

  it('scores an OR by its best satisfied branch, not the sum', async () => {
    // This document satisfies both branches: `ui` is an exact segment and `inven` is a segment
    // prefix. It scores as the better of the two, not as their total — otherwise offering a
    // fallback alternative would inflate anything that happened to match both.
    const [result] = await rank('ui | inven', [{ path: 'Game.Inventory.UI', title: 'x' }]);
    expect(signalsOf(result!)).toEqual(['exactSegment', 'recency', 'openState']);
    const scored = result!.components.find((component) => component.signal === 'exactSegment');
    expect(scored!.weight).toBe(DEFAULT_WEIGHTS.exactSegment);
  });
});

describe('the comparator', () => {
  const base = {
    components: [],
    highlights: [],
    providerId: 'p',
  } as const;

  it('puts nodes above messages at equal score', () => {
    const node: SearchResult = { ...base, kind: 'node', id: 'b', path: 'Z', title: '', score: 10 };
    const message: SearchResult = {
      ...base,
      kind: 'message',
      id: 'a',
      path: 'A',
      title: '',
      score: 10,
    };
    expect([message, node].sort(compareResults)[0]).toBe(node);
  });

  it('is a total order, so repeated runs cannot reshuffle', () => {
    const results: SearchResult[] = [
      { ...base, kind: 'node', id: 'b', path: 'A', title: '', score: 1 },
      { ...base, kind: 'node', id: 'a', path: 'A', title: '', score: 1 },
      { ...base, kind: 'node', id: 'c', path: 'B', title: '', score: 1 },
    ];
    const once = [...results].sort(compareResults).map((result) => result.id);
    const twice = [...results]
      .reverse()
      .sort(compareResults)
      .map((result) => result.id);
    expect(once).toEqual(twice);
    expect(once).toEqual(['a', 'b', 'c']);
  });
});
