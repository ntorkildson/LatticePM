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
    // hits, because the message provider projected and filtered on `node.facets_resolved` — the
    // inherited set, M2 work, `{}` on every row — while the node corpus had already moved to the
    // direct facets from `node_facet`. `facet:discipline=art` therefore meant one thing on the
    // client index and another over HTTP. It means the same thing on all three surfaces now.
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
    // The facets a node actually carries, from `node_facet`.
    //
    // This used to assert `{}`, because the projection read `node.facets_resolved` — the
    // *inherited* set, which is M2 work and is empty on every row today. The consequence was
    // that `facet:discipline=art`, the design's own example query, matched nothing on the
    // client index and later on the MCP one, silently. A filter that quietly matches nothing is
    // worse than one that refuses, so the corpus now carries the direct facets and inheritance
    // will widen this rather than switch it on.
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
