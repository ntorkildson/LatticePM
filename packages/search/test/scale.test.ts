import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { LocalNodeProvider } from '../src/local/provider.js';
import { encodeSnapshot, rowToDoc } from '../src/local/snapshot.js';
import { parseQueryStrict } from '../src/parse/parse.js';
import { syntheticCorpus } from '../bench/corpus.js';

/**
 * A guard rail, not a benchmark.
 *
 * `pnpm bench` produces the real numbers; this asserts the shape of the curve so that an
 * accidental O(n²) — a rebuild inside `applyDelta`, a sort where a selection belongs, an
 * allocation moved back into the scan — fails a test rather than being noticed as sluggishness
 * six weeks later. The bounds are deliberately loose, because a shared CI box is not a
 * measurement instrument.
 */

const COUNT = 20_000;
const BUDGET_MS = 50;

function median(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

describe(`${COUNT.toLocaleString()} nodes`, () => {
  const rows = syntheticCorpus(COUNT);
  const provider = new LocalNodeProvider();
  provider.loadSnapshot(encodeSnapshot(rows.map(rowToDoc), 1_000n), { validate: false });

  it('indexes the whole corpus', () => {
    expect(provider.size).toBe(COUNT);
    expect(provider.version).toBe(1_000n);
  });

  it('answers an as-you-type query well inside a frame', () => {
    const query = parseQueryStrict('inven');
    for (let i = 0; i < 10; i += 1) provider.querySync(query, { limit: 100 });

    const samples: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      const start = performance.now();
      const { results } = provider.querySync(query, { limit: 100 });
      samples.push(performance.now() - start);
      expect(results.length).toBeGreaterThan(0);
      expect(results.length).toBeLessThanOrEqual(100);
    }
    expect(median(samples)).toBeLessThan(BUDGET_MS);
  });

  it('stays inside the budget for a query that matches nearly everything', () => {
    const query = parseQueryStrict('i');
    for (let i = 0; i < 10; i += 1) provider.querySync(query, { limit: 100 });

    const samples: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      const start = performance.now();
      provider.querySync(query, { limit: 100 });
      samples.push(performance.now() - start);
    }
    expect(median(samples)).toBeLessThan(BUDGET_MS);
  });

  it('applies a delta without rebuilding', () => {
    const target = rows[COUNT - 1]!;
    const samples: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      const start = performance.now();
      const outcome = provider.applyDelta({
        seq: String(1_001 + i),
        prevSeq: String(1_000 + i),
        upserts: [{ ...target, title: `renamed ${i}` }],
        deletes: [],
      });
      samples.push(performance.now() - start);
      expect(outcome).toBe('applied');
    }
    expect(provider.size).toBe(COUNT);

    // One upsert must be orders of magnitude cheaper than a rebuild, not merely faster.
    const rebuildStart = performance.now();
    provider.loadSnapshot(encodeSnapshot(rows.map(rowToDoc), 2_000n), { validate: false });
    const rebuildMs = performance.now() - rebuildStart;
    expect(median(samples) * 100).toBeLessThan(rebuildMs);
  });

  it('selects the same top results with and without a limit', () => {
    const query = parseQueryStrict('inven | combat');
    const limited = provider.querySync(query, { limit: 25, now: 1 }).results;
    const full = provider.querySync(query, { now: 1 }).results.slice(0, 25);
    expect(limited.map((result) => result.id)).toEqual(full.map((result) => result.id));
    expect(limited.map((result) => result.score)).toEqual(full.map((result) => result.score));
  });
});
