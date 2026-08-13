import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalNodeProvider } from '../src/local/provider.js';
import { PgMessageProvider } from '../src/pg/message-provider.js';
import { SearchService } from '../src/merge.js';
import { parseQueryStrict } from '../src/parse/parse.js';
import { encodeSnapshot } from '../src/local/snapshot.js';
import type { NodeDoc } from '../src/types.js';
import {
  connectFixture,
  createNode,
  createPrincipal,
  postMessage,
  truncate,
  type Fixture,
} from './helpers/pg-fixtures.js';

/**
 * `facet:` against an *inherited* value, on both engines, from one fixture.
 *
 * The claim under test is not "inheritance works" — that is the database's job and it is pinned
 * in `packages/core/test/facets.test.ts`. It is the narrower and more dangerous one: that the SQL
 * push-down and the in-memory matcher give the *same* answer to the same query when the value a
 * node matches on was never written to that node.
 *
 * This is the failure mode the planner's own header calls silent wrongness, and this package has
 * shipped it once already — for a whole milestone the corpus read `node_facet` while the message
 * provider read `facets_resolved`, so `facet:discipline=art` meant one thing in the browser and
 * another over HTTP. Neither surface was broken enough to notice. Asserting both from a single
 * fixture, in a single file, is what makes a future divergence fail rather than merely exist.
 *
 * A separate file from `pg.test.ts` because its fixture is shared across thirty assertions and
 * tagging an ancestor there would silently change half of them. `fileParallelism: false` makes a
 * second file that truncates and seeds its own tree free.
 */

let fixture: Fixture;
let pool: pg.Pool;

const ids: Record<string, string> = {};

beforeAll(async () => {
  fixture = await connectFixture();
  pool = fixture.pool;
  await truncate(pool);

  ids.nate = await createPrincipal(pool, 'nate');

  // Game > Audio > CombatMix > Stems. The tag goes on `Audio`; the message hangs off `Stems`,
  // three levels down, so nothing about this can pass by accident on a parent/child shortcut.
  ids.game = await createNode(pool, { path: 'Game', kind: 'area', state: 'active' });
  ids.audio = await createNode(pool, {
    path: 'Game.Audio',
    kind: 'area',
    state: 'active',
    facets: { discipline: ['audio'] },
  });
  ids.mix = await createNode(pool, { path: 'Game.Audio.CombatMix', title: 'Combat mix' });
  ids.stems = await createNode(pool, { path: 'Game.Audio.CombatMix.Stems', title: 'Stems' });

  // A sibling branch carrying nothing, so "matches everything" fails too.
  ids.build = await createNode(pool, { path: 'Tech', kind: 'area', state: 'active' });
  ids.ci = await createNode(pool, { path: 'Tech.CI', title: 'Continuous integration' });

  ids.deep = await postMessage(pool, {
    channelId: ids.stems,
    authorId: ids.nate,
    text: 'splitting the combat stems for the vertical slice',
  });
  ids.untagged = await postMessage(pool, {
    channelId: ids.ci,
    authorId: ids.nate,
    text: 'the packer step is flaky on windows',
  });
});

afterAll(async () => {
  await fixture.close();
});

/** The message ids a query returns through the SQL engine. */
async function sqlHits(source: string): Promise<string[]> {
  const provider = new PgMessageProvider(pool);
  const ids_: string[] = [];
  for await (const batch of provider.query(parseQueryStrict(source))) {
    for (const result of batch.results) ids_.push(result.id);
  }
  return ids_.sort();
}

/**
 * The node corpus, projected the way `@lattice/core` projects it.
 *
 * Restated here rather than imported because this package takes no database driver and no
 * dependency on core — that independence is what lets the same provider run in a browser. The one
 * column that matters is `facets_resolved`, and it is read verbatim.
 */
async function nodeDocs(): Promise<NodeDoc[]> {
  const { rows } = await pool.query<{
    id: string;
    path: string;
    title: string;
    node_kind: string;
    state: string;
    state_category: NodeDoc['stateCategory'];
    facets: Record<string, string[]>;
    updated_at: string;
  }>(`
    SELECT n.id, n.path::text AS path, n.title, n.kind AS node_kind, n.state,
           n.state_category, n.facets_resolved AS facets,
           (extract(epoch FROM n.updated_at) * 1000)::bigint::text AS updated_at
      FROM node n
     ORDER BY n.path
  `);
  return rows.map((row) => ({
    kind: 'node' as const,
    id: row.id,
    path: row.path,
    title: row.title,
    nodeKind: row.node_kind,
    state: row.state,
    stateCategory: row.state_category,
    facets: row.facets,
    assignee: null,
    pm: null,
    author: null,
    objective: null,
    updatedAt: Number(row.updated_at),
    archived: false,
  }));
}

/** The node paths a query returns through the in-memory index. */
async function localHits(source: string): Promise<string[]> {
  const provider = new LocalNodeProvider();
  provider.loadSnapshot(encodeSnapshot(await nodeDocs(), 1n));
  const { results } = await new SearchService([provider]).collect(parseQueryStrict(source));
  return results.map((result) => result.path).sort();
}

describe('a facet set on an ancestor', () => {
  it('is found on a deep descendant by the SQL push-down', async () => {
    // `Game.Audio.CombatMix.Stems` has no `node_facet` row of any kind. It matches because its
    // resolved set does, which is the whole of what M4 delivers.
    expect(await sqlHits('facet:discipline=audio')).toEqual([ids.deep]);
    expect(await sqlHits('facet:discipline')).toEqual([ids.deep]);
    // The other branch inherits nothing, so the filter still excludes.
    expect(await sqlHits('facet:discipline=audio')).not.toContain(ids.untagged);
  });

  it('is found on a deep descendant by the in-memory matcher', async () => {
    expect(await localHits('facet:discipline=audio')).toEqual([
      'Game.Audio',
      'Game.Audio.CombatMix',
      'Game.Audio.CombatMix.Stems',
    ]);
    // Not upward: `Game` is above the tag and does not acquire it.
    expect(await localHits('facet:discipline=audio')).not.toContain('Game');
  });

  it('is negated identically by both engines', async () => {
    // The half that goes wrong quietly. `NOT (NULL @> …)` is `NULL`, not `TRUE`, so a nullable
    // facets column would drop untagged rows from a negated filter instead of matching them —
    // and the client, which coalesces to `{}`, would disagree without anybody noticing.
    expect(await sqlHits('-facet:discipline=audio')).toEqual([ids.untagged]);
    // `Game` is in this list, and that is the point: it sits *above* the tag, inherits nothing,
    // and so is a node the negated filter must return rather than skip.
    expect(await localHits('-facet:discipline=audio')).toEqual(['Game', 'Tech', 'Tech.CI']);
  });

  it('stops flowing when the key is not inheritable, on both engines', async () => {
    await pool.query(`UPDATE facet_key SET inheritable = false WHERE key = 'discipline'`);
    try {
      // The tagged node keeps it; its descendants lose it. Both surfaces re-read the same
      // recomputed column, so neither can lag the other.
      expect(await sqlHits('facet:discipline=audio')).toEqual([]);
      expect(await localHits('facet:discipline=audio')).toEqual(['Game.Audio']);
    } finally {
      await pool.query(`UPDATE facet_key SET inheritable = true WHERE key = 'discipline'`);
    }
  });

  it('is suppressed for a subtree by a negation, on both engines', async () => {
    await pool.query(
      `INSERT INTO node_facet (node_id, key, value, negated) VALUES ($1, 'discipline', 'audio', true)`,
      [ids.mix],
    );
    try {
      expect(await sqlHits('facet:discipline=audio')).toEqual([]);
      expect(await localHits('facet:discipline=audio')).toEqual(['Game.Audio']);
    } finally {
      await pool.query(`DELETE FROM node_facet WHERE node_id = $1`, [ids.mix]);
    }
  });
});
