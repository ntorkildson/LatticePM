import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LatticeApiError, LatticeClient, type Event } from '@lattice/sdk';
import { createApiHarness, type ApiHarness } from './helpers/harness.js';

/**
 * The SDK's done-condition, from §12 workstream 3: "the SDK can drive every M1 operation from a
 * script."
 *
 * This is that script. It is one flow rather than a grid of unit tests on purpose — the thing
 * worth proving is that the whole surface composes: an id returned by one call is accepted by
 * the next, a path typed by a human works where a UUID does, and the socket sees what the writes
 * produced.
 */
describe('sdk end to end', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await createApiHarness();
  });
  afterAll(async () => {
    await h.close();
  });
  beforeEach(async () => {
    await h.reset();
  });

  it('drives every M1 operation', async () => {
    const client = h.client;
    const seen: Event[] = [];

    // --- system -----------------------------------------------------------
    expect((await client.health()).status).toBe('ok');
    expect((await client.ready()).database).toBe('up');

    // --- realtime, before anything exists ---------------------------------
    const subscription = client.subscribe({ onEvent: (event) => seen.push(event) });
    await subscription.ready();

    try {
      // --- registry -------------------------------------------------------
      const workflow = await client.workflows.create({
        key: 'audio',
        label: 'Audio',
        enforceTransitions: false,
        transitions: [],
        states: [
          { key: 'requested', label: 'Requested', category: 'open' },
          { key: 'recording', label: 'Recording', category: 'active' },
          { key: 'waiting_vo', label: 'Waiting on VO', category: 'blocked' },
          { key: 'mixed', label: 'Mixed', category: 'done' },
          { key: 'cut', label: 'Cut', category: 'dropped' },
        ],
      });
      expect((await client.workflows.list()).map((w) => w.key)).toContain('audio');
      expect((await client.workflows.get('audio')).id).toBe(workflow.id);

      const enforced = await client.workflows.update(workflow.id, {
        enforceTransitions: true,
        transitions: [['requested', 'recording']],
      });
      expect(enforced.enforceTransitions).toBe(true);

      const kind = await client.nodeKinds.create({
        key: 'sfx',
        label: 'Sound effect',
        workflowKey: 'audio',
      });
      expect(kind.workflowId).toBe(workflow.id);
      expect((await client.nodeKinds.list()).map((k) => k.key)).toContain('sfx');

      await client.facets.createKey({
        key: 'discipline',
        multi: true,
        inheritable: true,
        values: ['audio', 'art'],
      });
      await client.facets.addValues('discipline', { values: ['engineering'] });
      expect((await client.facets.vocabulary())[0]?.values).toHaveLength(3);

      // --- the tree -------------------------------------------------------
      const game = await client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
      const audio = await client.nodes.create({
        parent: { id: game.node.id },
        title: 'Audio',
        slug: 'Audio',
        kind: 'area',
      });
      const explosion = await client.nodes.create(
        { parent: { path: 'Game.Audio' }, title: 'Explosion', slug: 'Explosion', kind: 'sfx' },
        { idempotencyKey: 'seed-explosion' },
      );
      expect(explosion.node.state).toBe('requested');
      expect(explosion.channelId).toBe(explosion.node.id);

      // A repeat of the same key is a replay, not a second node.
      const replay = await client.nodes.create(
        { parent: { path: 'Game.Audio' }, title: 'Explosion', slug: 'Explosion', kind: 'sfx' },
        { idempotencyKey: 'seed-explosion' },
      );
      expect(replay.node.id).toBe(explosion.node.id);

      expect((await client.nodes.listRoots()).map((n) => n.slug)).toEqual(['Game']);
      expect((await client.nodes.children('Game')).map((n) => n.slug)).toEqual(['Audio']);
      expect((await client.nodes.get('Game.Audio.Explosion')).node.id).toBe(explosion.node.id);

      const tree = await client.nodes.tree('Game', { depth: 5 });
      expect(tree.map((entry) => entry.node.path)).toEqual([
        'Game',
        'Game.Audio',
        'Game.Audio.Explosion',
      ]);
      expect(tree[0]?.rollup.total).toBe(2);

      // --- editing --------------------------------------------------------
      const patched = await client.nodes.patch(explosion.node.id, {
        objective: 'Punchy, not muddy',
        assigneeId: h.nate.id,
        state: 'recording',
      });
      expect(patched.node.stateCategory).toBe('active');

      // The workflow now enforces transitions, so an illegal one is refused with its code.
      await expect(client.nodes.patch(explosion.node.id, { state: 'mixed' })).rejects.toMatchObject(
        { code: 'invalid_transition', status: 422 },
      );

      await client.facets.set(explosion.node.id, { key: 'discipline', value: 'audio' });
      expect(await client.facets.list(explosion.node.id)).toHaveLength(1);

      // --- edges ----------------------------------------------------------
      const edge = await client.edges.create({
        kind: 'blocks',
        src: { path: 'Game.Audio.Explosion' },
        dst: { id: audio.node.id },
        note: 'no mix without the effect',
      });
      expect(await client.edges.listForNode(audio.node.id, { direction: 'in' })).toHaveLength(1);

      // --- moving ---------------------------------------------------------
      await client.nodes.create({ title: 'Library', slug: 'Library', kind: 'area' });
      const moved = await client.nodes.move('Game.Audio', { newParent: { path: 'Library' } });
      expect(moved.toPath).toBe('Library.Audio');
      expect(moved.rewritten).toBe(2);

      // The stale path still resolves, and says so.
      const stale = await client.nodes.getByPath('Game.Audio.Explosion');
      expect(stale.viaAlias).toBe(true);
      expect(stale.node.path).toBe('Library.Audio.Explosion');

      const renamed = await client.nodes.rename(explosion.node.id, { title: 'Big explosion' });
      expect(renamed.node.title).toBe('Big explosion');

      // Edges are untouched by a move: they reference UUIDs.
      expect(await client.edges.listForNode(audio.node.id, { direction: 'in' })).toHaveLength(1);
      await client.edges.delete(edge.edge.id);
      expect(await client.edges.listForNode(audio.node.id)).toHaveLength(0);

      // --- archiving ------------------------------------------------------
      const archived = await client.nodes.archive('Library.Audio', { includeDescendants: true });
      expect(archived.archived).toBe(2);
      expect(await client.nodes.children('Library')).toHaveLength(0);

      // --- the feed -------------------------------------------------------
      const page = await client.events.list({ limit: 1000 });
      expect(page.events.length).toBeGreaterThan(8);
      expect(page.nextCursor).toBe(page.events.at(-1)!.seq);

      // Everything the writes produced also arrived on the socket, in the same order.
      const deadline = Date.now() + 5000;
      while (seen.length < page.events.length && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(seen.map((event) => event.seq)).toEqual(page.events.map((event) => event.seq));

      // --- search ---------------------------------------------------------
      // Mounted, so this is a real query through @lattice/search. There are no messages in this
      // fixture and the server-side engine searches messages, so the interesting assertion is
      // that the engine ran at all: `unavailable` false and a provider named.
      const found = await client.search('explosion');
      expect(found.unavailable).toBe(false);
      expect(found.errors).toEqual([]);

      // --- the client-side index ------------------------------------------
      const snapshot = await client.searchSnapshot();
      expect(snapshot.count).toBeGreaterThan(0);
      expect(snapshot.columns.path).toContain('Game');
      const deltaPage = await client.searchDeltas(BigInt(snapshot.version));
      expect(deltaPage.deltas).toEqual([]);

      // --- the spec -------------------------------------------------------
      expect((await client.openApi())['openapi']).toBe('3.1.0');
    } finally {
      subscription.close();
    }
  });

  it('reports a domain error as a typed, inspectable error', async () => {
    await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });

    const error = await h.client.nodes
      .create({ title: 'Game', slug: 'Game', kind: 'area' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LatticeApiError);
    const typed = error as LatticeApiError;
    expect(typed.code).toBe('conflict');
    expect(typed.status).toBe(409);
    expect(typed.retryable).toBe(false);
    expect(typed.details['existingPath']).toBe('Game');
  });

  it('reports an unreachable server as a retryable transport error', async () => {
    const offline = new LatticeClient({ baseUrl: 'http://127.0.0.1:1', token: 'x' });
    const error = await offline.nodes.listRoots().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LatticeApiError);
    expect((error as LatticeApiError).code).toBe('transport');
    expect((error as LatticeApiError).retryable).toBe(true);
  });
});
