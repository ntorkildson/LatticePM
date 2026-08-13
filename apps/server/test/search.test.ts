import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LocalNodeProvider, SearchService, decodeSnapshot, parseQuery } from '@lattice/search';
import { nodeDeltaPageSchema, nodeSnapshotSchema } from '@lattice/schema';
import { createApiHarness, raw, registerFacet, type ApiHarness } from './helpers/harness.js';

/**
 * `/search`, `/search/snapshot`, and `/search/deltas` against the real search module.
 *
 * The seam these three routes were written against is closed: `@lattice/search` is a dependency
 * now, `buildServer` mounts it by default, and nothing in this package parses a query or builds
 * a `to_tsquery` string. What is tested here is the wiring, not the search engine — the query
 * language has 154 tests of its own next door — so these assertions are about the things that
 * only exist once the two halves are joined:
 *
 *   - a real query reaching a real provider and coming back with real hits;
 *   - the parser's diagnostics surviving the trip to the client instead of becoming a 400;
 *   - a snapshot that `LocalNodeProvider` can actually load and search;
 *   - and the delta chain, which is the one invariant `SnapshotSync` cannot work without.
 */

let h: ApiHarness;

beforeAll(async () => {
  h = await createApiHarness({ realtime: false });
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
});

/** A small corpus with a message in it, since the server-side provider searches messages. */
async function seed(): Promise<{ mix: string; ui: string }> {
  await registerFacet(h.db, 'discipline', ['art', 'audio', 'eng']);

  const game = await h.client.nodes.create({ title: 'Game', kind: 'area' });
  const audio = await h.client.nodes.create({
    parent: { id: game.node.id },
    title: 'Audio',
    kind: 'area',
  });
  const mix = await h.client.nodes.create({
    parent: { id: audio.node.id },
    title: 'Combat mix',
    kind: 'task',
  });
  const inventory = await h.client.nodes.create({
    parent: { id: game.node.id },
    title: 'Inventory',
    kind: 'area',
  });
  const ui = await h.client.nodes.create({
    parent: { id: inventory.node.id },
    title: 'Inventory UI',
    kind: 'task',
  });

  await h.client.facets.set({ id: mix.node.id }, { key: 'discipline', value: 'audio' });
  await h.client.facets.set({ id: ui.node.id }, { key: 'discipline', value: 'art' });

  // Messages are written by the chat service, which does not exist yet (D3), so the fixtures go
  // in the way `packages/search`'s own suite writes them: straight into the table the provider
  // is a view over.
  await h.pool.query(
    `INSERT INTO message (channel_id, author_id, body, class)
     VALUES ($1, $2, $3, 'user')`,
    [
      mix.node.id,
      h.nate.id,
      JSON.stringify([{ type: 'p', text: 'the combat mix needs a drop shadow on the meters' }]),
    ],
  );
  await h.pool.query(
    `INSERT INTO message (channel_id, author_id, body, class)
     VALUES ($1, $2, $3, 'user')`,
    [
      ui.node.id,
      h.nate.id,
      JSON.stringify([{ type: 'p', text: 'grid is 6x4 fixed, no scrolling inventory' }]),
    ],
  );

  return { mix: mix.node.id, ui: ui.node.id };
}

describe('GET /search', () => {
  it('runs a real query through the real engine and returns real hits', async () => {
    const ids = await seed();

    const response = await h.client.search('"drop shadow"');

    expect(response.unavailable).toBe(false);
    expect(response.providers).toEqual(['messages-pg']);
    expect(response.results).toHaveLength(1);

    const [hit] = response.results;
    expect(hit).toMatchObject({
      kind: 'message',
      path: 'Game.Audio.CombatMix',
      channelId: ids.mix,
      providerId: 'messages-pg',
    });
    expect(hit!.snippet).toContain('drop shadow');
    // The ranking model ships its reasoning, so "why is this first" has an answer over HTTP.
    expect(hit!.components.length).toBeGreaterThan(0);
    expect(hit!.highlights.some((highlight) => highlight.field === 'body')).toBe(true);
    expect(hit!.score).toBeGreaterThan(0);
  });

  it('honours the field filters, not just free text', async () => {
    const ids = await seed();

    expect((await h.client.search('in:Game.Inventory')).results).toHaveLength(1);
    expect((await h.client.search('inven')).results).toHaveLength(1);
    // A facet set through the API comes back through `GET /search`. This used to assert zero
    // hits, because the message provider projected and filtered on `node.facets_resolved` while
    // that column was `{}` on every row, and the node corpus had been moved onto the authored
    // rows to compensate — so `facet:discipline=art` meant one thing on the client index and
    // another over HTTP. Migration 0007 filled the column in; all three surfaces read it.
    const byAudio = await h.client.search('facet:discipline=audio');
    expect(byAudio.errors).toEqual([]);
    expect(byAudio.results.map((result) => result.channelId)).toEqual([ids.mix]);

    const byArt = await h.client.search('facet:discipline=art');
    expect(byArt.errors).toEqual([]);
    expect(byArt.results.map((result) => result.channelId)).toEqual([ids.ui]);

    // A registered value nobody carries still matches nothing, which is the other half of it.
    expect((await h.client.search('facet:discipline=eng')).results).toHaveLength(0);
    // A literal substring, which a word tokenizer would miss — the point of the pg_trgm path.
    expect((await h.client.search('scroll')).results).toHaveLength(1);
    expect((await h.client.search('from:nate')).results).toHaveLength(2);
    expect((await h.client.search('from:nobody')).results).toHaveLength(0);
  });

  it('reports a bad term as a diagnostic and still runs the rest of the query', async () => {
    await seed();

    const response = await h.client.search('inven colour:red');

    expect(response.results).toHaveLength(1);
    expect(response.errors).toHaveLength(1);
    expect(response.errors[0]).toMatchObject({ code: 'unknown-field' });
    expect(response.errors[0]!.message).toContain('colour');
    // The range is what a UI underlines, so it has to point at the offending term.
    expect('inven colour:red'.slice(response.errors[0]!.start, response.errors[0]!.end)).toBe(
      'colour:',
    );
  });

  it('respects limit and kind', async () => {
    await seed();

    expect((await h.client.search('e', { limit: 1 })).results).toHaveLength(1);
    expect((await h.client.search('e', { kind: 'node' })).results).toHaveLength(0);
    expect((await h.client.search('e', { kind: 'message' })).results.length).toBeGreaterThan(0);
  });

  it('still validates its query parameters and still requires a token', async () => {
    expect((await raw(h, 'GET', '/search')).status).toBe(400);
    expect((await raw(h, 'GET', '/search?q=x&limit=0')).status).toBe(400);
    expect((await raw(h, 'GET', '/search?q=x', { token: null })).status).toBe(401);
  });
});

describe('GET /search with no engine mounted', () => {
  let bare: ApiHarness;

  beforeAll(async () => {
    bare = await createApiHarness({ realtime: false, search: null, parseQuery: null });
    await bare.reset();
  });
  afterAll(async () => {
    await bare.close();
  });
  // After the outer `beforeEach`, which truncates the one database both harnesses share and so
  // revokes this one's token along with everything else.
  beforeEach(async () => {
    await bare.reset();
  });

  it('answers honestly rather than pretending nothing matched', async () => {
    const response = await bare.client.search('inven ui');
    expect(response).toEqual({
      results: [],
      cursor: null,
      providers: [],
      unavailable: true,
      errors: [],
      unsupported: [],
    });
  });

  it('still serves the node corpus, which does not come from a provider', async () => {
    const snapshot = await bare.client.searchSnapshot();
    expect(snapshot.count).toBe(0);
  });
});

describe('GET /search/snapshot', () => {
  it('is a corpus LocalNodeProvider can load and search', async () => {
    await seed();

    const raw_ = await raw(h, 'GET', '/search/snapshot');
    expect(raw_.status).toBe(200);
    // Parsed, not merely shaped: the columnar body has a cross-column length invariant that a
    // structural check would not catch.
    const snapshot = nodeSnapshotSchema.parse(raw_.body);
    expect(snapshot.count).toBe(5);
    expect(snapshot.version).toMatch(/^\d+$/);

    const decoded = decodeSnapshot(snapshot);
    expect(decoded.docs.map((doc) => doc.path)).toEqual([
      'Game',
      'Game.Audio',
      'Game.Audio.CombatMix',
      'Game.Inventory',
      'Game.Inventory.InventoryUI',
    ]);
    // The handles the client index needs to answer `from:` and `has:assignee` without a join.
    expect(decoded.docs.every((doc) => doc.author === 'nate')).toBe(true);
    // The facets a node actually carries, from `node.facets_resolved` — the effective set.
    //
    // This asserted `{}` for a milestone, because the projection read a column nothing filled in.
    // The consequence was that `facet:discipline=art`, the design's own example query, matched
    // nothing on the client index and later on the MCP one, silently. Migration 0007 filled the
    // column in, and the assertion is the same as when the corpus read authored rows because
    // nothing above `CombatMix` carries a facet. The inheritance case is asserted below.
    expect(decoded.docs.find((doc) => doc.path.endsWith('CombatMix'))!.facets).toEqual({
      discipline: ['audio'],
    });
    const { results: byFacet } = await new SearchService([
      (() => {
        const p = new LocalNodeProvider();
        p.loadSnapshot(snapshot);
        return p;
      })(),
    ]).collect(parseQuery('facet:discipline=audio').query);
    expect(byFacet.map((result) => result.path)).toEqual(['Game.Audio.CombatMix']);

    const provider = new LocalNodeProvider();
    provider.loadSnapshot(snapshot);
    const service = new SearchService([provider]);
    const { results } = await service.collect(parseQuery('in:Game.Inventory').query);
    // Sorted here because the service returns them ranked, not alphabetically — which is the
    // point of it, and not what this test is about.
    expect(results.map((result) => result.path).sort()).toEqual([
      'Game.Inventory',
      'Game.Inventory.InventoryUI',
    ]);
  });

  it('carries a version no newer than its contents', async () => {
    await seed();
    const snapshot = await h.client.searchSnapshot();
    const { nextCursor } = await h.client.events.list({ limit: 1000 });
    expect(BigInt(snapshot.version)).toBeLessThanOrEqual(nextCursor!);

    // And nothing after that version is missing from the corpus: replaying from it is a no-op
    // for a client that just loaded the snapshot.
    const page = await h.client.searchDeltas(BigInt(snapshot.version));
    expect(page.deltas).toEqual([]);
  });
});

describe('GET /search/deltas', () => {
  it("chains prevSeq: every delta's prevSeq is the previous delta's seq", async () => {
    const before = await h.client.searchSnapshot();
    const from = BigInt(before.version);

    const game = await h.client.nodes.create({ title: 'Game', kind: 'area' });
    const child = await h.client.nodes.create({
      parent: { id: game.node.id },
      title: 'Audio',
      kind: 'area',
    });
    await h.client.nodes.patch({ id: child.node.id }, { state: 'active' });
    await h.client.nodes.rename({ id: child.node.id }, { title: 'Audio and music' });

    const body = (await raw(h, 'GET', `/search/deltas?after=${from}`)).body;
    const page = nodeDeltaPageSchema.parse(body);

    expect(page.fromSeq).toBe(from.toString());
    expect(page.deltas.length).toBe(4);
    expect(page.resyncRequired).toBe(false);

    // THE invariant. Everything `SnapshotSync` does — gap detection, buffering, deciding a
    // resync is unavoidable — rests on this and on nothing else.
    let expectedPrev = from;
    for (const delta of page.deltas) {
      expect(delta.prevSeq).toBe(expectedPrev.toString());
      expect(BigInt(delta.seq) > expectedPrev).toBe(true);
      expectedPrev = BigInt(delta.seq);
    }
    expect(page.toSeq).toBe(page.deltas[page.deltas.length - 1]!.seq);
  });

  it('round trips: snapshot, then deltas, lands on the same corpus as a fresh snapshot', async () => {
    await seed();

    const provider = new LocalNodeProvider();
    provider.loadSnapshot(await h.client.searchSnapshot());

    const game = await h.client.nodes.getByPath('Game');
    await h.client.nodes.create({ parent: { id: game.node.id }, title: 'Tech', kind: 'area' });
    await h.client.nodes.move(
      { path: 'Game.Audio.CombatMix' },
      { newParent: { path: 'Game.Inventory' } },
    );
    await h.client.nodes.archive({ path: 'Game.Inventory' });

    const page = await h.client.searchDeltas(provider.version);
    for (const delta of page.deltas) {
      expect(provider.applyDelta(delta)).toBe('applied');
    }

    const fresh = new LocalNodeProvider();
    fresh.loadSnapshot(await h.client.searchSnapshot());

    const paths = async (target: LocalNodeProvider): Promise<string[]> => {
      const { results } = await new SearchService([target]).collect(
        parseQuery('is:archived | -is:archived').query,
        { includeArchived: true },
      );
      return results.map((result) => result.path).sort();
    };

    expect(await paths(provider)).toEqual(await paths(fresh));
    // The subtree cases specifically: a move rewrote a descendant path and an archive flagged a
    // whole branch, and each of those wrote exactly one event.
    expect(await paths(provider)).toContain('Game.Inventory.CombatMix');
  });

  it('advances toSeq past events that touch no node, so a client cannot spin', async () => {
    const game = await h.client.nodes.create({ title: 'Game', kind: 'area' });
    const from = BigInt((await h.client.searchSnapshot()).version);

    // Deleting the node nulls `event.node_id` rather than losing the row (migration 0001), so
    // the log now holds events that describe no current node.
    await h.pool.query(`DELETE FROM node WHERE id = $1`, [game.node.id]);
    await h.pool.query(
      `INSERT INTO event (actor_id, node_id, kind, payload) VALUES ($1, NULL, 'test.marker', '{}')`,
      [h.nate.id],
    );

    const page = await h.client.searchDeltas(from);
    expect(page.deltas.every((delta) => delta.upserts.length === 0)).toBe(true);
    expect(BigInt(page.toSeq) > from).toBe(true);
  });

  it('validates its cursor', async () => {
    expect((await raw(h, 'GET', '/search/deltas')).status).toBe(400);
    expect((await raw(h, 'GET', '/search/deltas?after=nope')).status).toBe(400);
    expect((await raw(h, 'GET', '/search/deltas?after=0&limit=0')).status).toBe(400);
    expect((await raw(h, 'GET', '/search/deltas?after=0', { token: null })).status).toBe(401);
  });
});

/**
 * Inheritance, end to end across the two surfaces the server owns.
 *
 * `packages/search` proves the two engines agree given a resolved column; `packages/core` proves
 * the column is right. What is only observable here is the third thing a synced client depends on:
 * that tagging an *ancestor* produces deltas for every descendant whose document changed. That
 * fan-out is a decision in `SUBTREE_KINDS`, not a consequence of anything, and without it a
 * browser shows the ancestor gaining the facet and every node beneath it silently not.
 */
describe('facet inheritance across the corpus', () => {
  it('a facet on an ancestor reaches a deep descendant in the snapshot', async () => {
    const ids = await seed();
    await h.client.facets.set({ path: 'Game' }, { key: 'discipline', value: 'eng' });

    const snapshot = await h.client.searchSnapshot();
    const provider = new LocalNodeProvider();
    provider.loadSnapshot(snapshot);

    const { results } = await new SearchService([provider]).collect(
      parseQuery('facet:discipline=eng').query,
    );
    // Every node in the tree, because `Game` is the root of all of them and nothing negates.
    expect(results.map((result) => result.path).sort()).toEqual([
      'Game',
      'Game.Audio',
      'Game.Audio.CombatMix',
      'Game.Inventory',
      'Game.Inventory.InventoryUI',
    ]);

    // And the same query over HTTP, against the SQL engine, finds the messages hanging off those
    // nodes. One filter, one meaning — the property this milestone exists to restore.
    const overHttp = await h.client.search('facet:discipline=eng');
    expect(overHttp.errors).toEqual([]);
    expect(overHttp.results.map((result) => result.channelId).sort()).toEqual(
      [ids.mix, ids.ui].sort(),
    );
  });

  it('emits a delta for every descendant whose resolved set changed', async () => {
    await seed();
    const provider = new LocalNodeProvider();
    provider.loadSnapshot(await h.client.searchSnapshot());

    // One call, one event, five documents. A client fed only the event's own node would keep four
    // stale rows and answer `facet:` wrongly from them, forever, with nothing to notice it.
    await h.client.facets.set({ path: 'Game' }, { key: 'discipline', value: 'eng' });

    const page = await h.client.searchDeltas(provider.version);
    expect(page.deltas).toHaveLength(1);
    expect(page.deltas[0]!.upserts).toHaveLength(5);

    for (const delta of page.deltas) expect(provider.applyDelta(delta)).toBe('applied');

    const { results } = await new SearchService([provider]).collect(
      parseQuery('facet:discipline=eng').query,
    );
    expect(results).toHaveLength(5);

    // And removing it walks the whole subtree back, rather than stranding the descendants tagged.
    await h.client.facets.remove({ path: 'Game' }, { key: 'discipline', value: 'eng' });
    const after = await h.client.searchDeltas(provider.version);
    for (const delta of after.deltas) expect(provider.applyDelta(delta)).toBe('applied');

    const { results: none } = await new SearchService([provider]).collect(
      parseQuery('facet:discipline=eng').query,
    );
    expect(none).toEqual([]);
  });

  it('lands on the same corpus as a fresh snapshot after a facet change', async () => {
    await seed();
    const provider = new LocalNodeProvider();
    provider.loadSnapshot(await h.client.searchSnapshot());

    await h.client.facets.set({ path: 'Game' }, { key: 'discipline', value: 'eng' });
    await h.client.facets.set(
      { path: 'Game.Inventory' },
      { key: 'discipline', value: 'eng', negated: true },
    );

    const page = await h.client.searchDeltas(provider.version);
    for (const delta of page.deltas) expect(provider.applyDelta(delta)).toBe('applied');

    const fresh = new LocalNodeProvider();
    fresh.loadSnapshot(await h.client.searchSnapshot());

    const matches = async (target: LocalNodeProvider): Promise<string[]> => {
      const { results } = await new SearchService([target]).collect(
        parseQuery('facet:discipline=eng').query,
      );
      return results.map((result) => result.path).sort();
    };

    // The negation excludes `Game.Inventory` and everything under it, on both.
    expect(await matches(provider)).toEqual(['Game', 'Game.Audio', 'Game.Audio.CombatMix']);
    expect(await matches(provider)).toEqual(await matches(fresh));
  });
});

/**
 * `GET /nodes/:ref/facets` after inheritance.
 *
 * Lives in this file rather than nodes.test.ts because the claim is about agreement: the endpoint
 * and `facet:` search read the same resolved column, and a test that asserted one without the
 * other is exactly how they drifted apart last time.
 */
describe('GET /nodes/:ref/facets', () => {
  it('returns inherited values alongside authored ones, each saying which it is', async () => {
    await seed();
    await h.client.facets.set({ path: 'Game' }, { key: 'discipline', value: 'eng' });

    const facets = await h.client.facets.list({ path: 'Game.Audio.CombatMix' });
    expect(facets.map((f) => ({ key: f.key, value: f.value, origin: f.origin }))).toEqual([
      { key: 'discipline', value: 'audio', origin: 'authored' },
      { key: 'discipline', value: 'eng', origin: 'inherited' },
    ]);

    // The ancestor comes back with enough to link to it, which is the only useful thing to do
    // with "inherited".
    const inherited = facets.find((f) => f.origin === 'inherited')!;
    expect(inherited.source).toMatchObject({ path: 'Game', title: 'Game' });
    expect(inherited.setAt).toBeInstanceOf(Date);

    // What the endpoint reports and what search matches are the same set.
    const index = new LocalNodeProvider();
    index.loadSnapshot(await h.client.searchSnapshot());
    const { results } = await new SearchService([index]).collect(
      parseQuery('facet:discipline=eng').query,
    );
    expect(results.map((r) => r.path)).toContain('Game.Audio.CombatMix');
  });

  it('reports a negation as an authored refusal, not as a value the node carries', async () => {
    await seed();
    await h.client.facets.set({ path: 'Game' }, { key: 'discipline', value: 'eng' });
    await h.client.facets.set(
      { path: 'Game.Audio' },
      { key: 'discipline', value: 'eng', negated: true },
    );

    const facets = await h.client.facets.list({ path: 'Game.Audio' });
    expect(facets).toEqual([
      expect.objectContaining({
        key: 'discipline',
        value: 'eng',
        origin: 'negated',
        negated: true,
      }),
    ]);

    // And the descendant sees neither the value nor a source for it.
    expect(await h.client.facets.list({ path: 'Game.Audio.CombatMix' })).toEqual([
      expect.objectContaining({ key: 'discipline', value: 'audio', origin: 'authored' }),
    ]);
  });
});
