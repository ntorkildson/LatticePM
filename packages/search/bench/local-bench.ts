import { performance } from 'node:perf_hooks';
import { LocalNodeProvider } from '../src/local/provider.js';
import { encodeSnapshot } from '../src/local/snapshot.js';
import { rowToDoc } from '../src/local/snapshot.js';
import { parseQueryStrict } from '../src/parse/parse.js';
import { syntheticCorpus } from './corpus.js';

/**
 * The as-you-type budget.
 *
 * One frame at 60Hz is 16.7ms and the browser needs most of it for layout and paint, so the
 * search itself has to finish in single-digit milliseconds for results to redraw before the next
 * frame. This measures the query path only — parse plus scan plus rank — because that is what
 * runs on every keystroke; snapshot load and delta application are measured separately since
 * they run once and per-change respectively.
 */

const COUNT = Number(process.env.BENCH_NODES ?? 20_000);
const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 200);
/**
 * What a search box actually asks for.
 *
 * The unlimited number is reported too, because it is the honest worst case and because a lens
 * evaluation does want every hit. But nothing renders nineteen thousand rows, and the cost of
 * ordering and explaining results that will never be looked at is not a cost the user pays.
 */
const PAGE = Number(process.env.BENCH_LIMIT ?? 100);

const QUERIES: Array<[label: string, source: string]> = [
  ['empty (matches everything)', ''],
  ['one letter, as-you-type', 'i'],
  ['substring, as-you-type', 'inven'],
  ['two substrings (AND)', 'inven ui'],
  ['phrase', '"grid layout"'],
  ['negation', 'inven -polish'],
  ['disjunction', 'inven | combat'],
  ['regex', '/FX_[A-Z]{2,}_\\d{3}/'],
  ['regex, anchored', '/^Game\\.Inventory\\./'],
  ['path glob, subtree', 'path:Game.Inventory.**'],
  ['path glob, one segment', 'path:Game.*.HUD'],
  ['subtree filter', 'in:Game.Inventory'],
  ['facet + category', 'facet:discipline=art is:open'],
  ['literal state filter', 'state:in_review'],
  ['everything at once', 'in:Game facet:discipline=eng -state:merged /pass/i has:assignee'],
];

function quantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!;
}

function report(label: string, samples: number[], extra: string): void {
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = samples.reduce((total, value) => total + value, 0) / samples.length;
  const row = [
    label.padEnd(42),
    `p50 ${quantile(sorted, 0.5).toFixed(3)}ms`.padEnd(15),
    `p95 ${quantile(sorted, 0.95).toFixed(3)}ms`.padEnd(15),
    `max ${sorted[sorted.length - 1]!.toFixed(3)}ms`.padEnd(15),
    `mean ${mean.toFixed(3)}ms`.padEnd(16),
    extra,
  ].join(' ');
  console.warn(row);
}

function main(): void {
  const rows = syntheticCorpus(COUNT);
  const docs = rows.map(rowToDoc);
  const snapshot = encodeSnapshot(docs, 1_000n);

  console.warn(`\n@lattice/search — LocalNodeProvider, ${COUNT.toLocaleString()} nodes`);
  console.warn(
    `node ${process.version}, ${ITERATIONS} iterations per query, top ${PAGE} results\n`,
  );

  const provider = new LocalNodeProvider();

  const loadStart = performance.now();
  provider.loadSnapshot(snapshot, { validate: false });
  const loadMs = performance.now() - loadStart;
  console.warn(
    `snapshot load (decode + index, validation off): ${loadMs.toFixed(1)}ms for ${provider.size.toLocaleString()} nodes`,
  );
  console.warn(
    `snapshot payload:                               ${(JSON.stringify(snapshot).length / 1_048_576).toFixed(2)} MiB of JSON\n`,
  );

  for (const [label, source] of QUERIES) {
    const query = parseQueryStrict(source);
    // Warm up, so the first sample is not measuring JIT.
    for (let i = 0; i < 20; i += 1) provider.querySync(query);

    const samples: number[] = [];
    const unlimited: number[] = [];
    let hits = 0;
    for (let i = 0; i < ITERATIONS; i += 1) {
      const start = performance.now();
      provider.querySync(query, { limit: PAGE });
      samples.push(performance.now() - start);

      const fullStart = performance.now();
      const { results } = provider.querySync(query);
      unlimited.push(performance.now() - fullStart);
      hits = results.length;
    }
    const fullSorted = [...unlimited].sort((a, b) => a - b);
    report(
      label,
      samples,
      `${hits.toLocaleString()} hits  (unlimited p50 ${quantile(fullSorted, 0.5).toFixed(3)}ms)`,
    );
  }

  // Parsing is on the same keystroke path as the scan, so it is measured too.
  const parseSamples: number[] = [];
  for (let i = 0; i < ITERATIONS; i += 1) {
    const start = performance.now();
    parseQueryStrict('in:Game facet:discipline=eng -state:merged /pass/i has:assignee');
    parseSamples.push(performance.now() - start);
  }
  console.warn('');
  report('parse (the six-clause query above)', parseSamples, '');

  // Incremental application: the path that must not rebuild.
  const deltaSamples: number[] = [];
  for (let i = 0; i < ITERATIONS; i += 1) {
    const row = rows[i % rows.length]!;
    const delta = {
      seq: String(1_000 + i + 1),
      prevSeq: String(1_000 + i),
      upserts: [{ ...row, title: `${row.title} v${i}` }],
      deletes: [],
    };
    const start = performance.now();
    provider.applyDelta(delta);
    deltaSamples.push(performance.now() - start);
  }
  report('applyDelta (1 upsert)', deltaSamples, '');

  const rebuildStart = performance.now();
  provider.loadSnapshot(snapshot, { validate: false });
  const rebuildMs = performance.now() - rebuildStart;
  console.warn(
    `\nfor contrast, a full rebuild costs ${rebuildMs.toFixed(1)}ms — roughly ${Math.round(
      rebuildMs / (deltaSamples.reduce((a, b) => a + b, 0) / deltaSamples.length),
    ).toLocaleString()}x one incremental update.\n`,
  );
}

main();
