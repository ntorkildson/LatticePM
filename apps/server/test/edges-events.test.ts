import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiHarness, raw, type ApiHarness } from './helpers/harness.js';

/**
 * Edges and the change feed.
 *
 * The feed is the one endpoint every other client depends on for correctness: the WebSocket
 * catch-up path, an agent's hourly poll, and the web client's snapshot sync all resume from the
 * cursor it returns.
 */
describe('edge and event endpoints', () => {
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

  async function seed(): Promise<{ a: string; b: string; c: string }> {
    const a = await h.client.nodes.create({ title: 'A', slug: 'A', kind: 'task' });
    const b = await h.client.nodes.create({ title: 'B', slug: 'B', kind: 'task' });
    const c = await h.client.nodes.create({ title: 'C', slug: 'C', kind: 'task' });
    return { a: a.node.id, b: b.node.id, c: c.node.id };
  }

  describe('edges', () => {
    it('creates, lists, and deletes an edge', async () => {
      const { a, b } = await seed();

      const created = await h.client.edges.create({
        kind: 'blocks',
        src: { id: a },
        dst: { id: b },
        note: 'A has to land first',
      });
      expect(created.edge.srcId).toBe(a);
      expect(created.edge.createdAt).toBeInstanceOf(Date);

      expect(await h.client.edges.listForNode(b, { direction: 'in' })).toHaveLength(1);
      expect(await h.client.edges.listForNode(b, { direction: 'out' })).toHaveLength(0);
      expect(await h.client.edges.listForNode(a, { kind: 'blocks' })).toHaveLength(1);

      await h.client.edges.delete(created.edge.id);
      expect(await h.client.edges.listForNode(b)).toHaveLength(0);
    });

    it('refuses a blocks cycle with 409 and names the chain', async () => {
      const { a, b, c } = await seed();
      await h.client.edges.create({ kind: 'blocks', src: { id: a }, dst: { id: b } });
      await h.client.edges.create({ kind: 'blocks', src: { id: b }, dst: { id: c } });

      const response = await raw(h, 'POST', '/edges', {
        body: { kind: 'blocks', src: { id: c }, dst: { id: a } },
      });

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ error: { code: 'cycle' } });
      const details = (response.body as { error: { details: { cycle: string[] } } }).error.details;
      expect(details.cycle).toEqual(['A', 'B', 'C', 'C']);
    });

    it('refuses a duplicate edge with 409 and a self-edge with 400', async () => {
      const { a, b } = await seed();
      await h.client.edges.create({ kind: 'relates-to', src: { id: a }, dst: { id: b } });

      const duplicate = await raw(h, 'POST', '/edges', {
        body: { kind: 'relates-to', src: { id: a }, dst: { id: b } },
      });
      expect(duplicate.status).toBe(409);

      const self = await raw(h, 'POST', '/edges', {
        body: { kind: 'relates-to', src: { id: a }, dst: { id: a } },
      });
      expect(self.status).toBe(400);
    });

    it('answers 404 when deleting an edge that is not there', async () => {
      const response = await raw(h, 'DELETE', '/edges/6ab19d5b-0000-4000-8000-000000000000');
      expect(response.status).toBe(404);
    });

    it('survives a move of both endpoints, because edges reference UUIDs', async () => {
      const { a, b } = await seed();
      await h.client.edges.create({ kind: 'blocks', src: { id: a }, dst: { id: b } });
      await h.client.nodes.create({ title: 'Box', slug: 'Box', kind: 'area' });

      await h.client.nodes.move(a, { newParent: { path: 'Box' } });
      expect(await h.client.edges.listForNode(b, { direction: 'in' })).toHaveLength(1);
    });
  });

  describe('events', () => {
    it('returns the log in ascending seq with a resumable cursor', async () => {
      await seed();

      const first = await h.client.events.list({ limit: 2 });
      expect(first.events).toHaveLength(2);
      expect(first.events[0]!.seq).toBeLessThan(first.events[1]!.seq);
      expect(first.nextCursor).toBe(first.events[1]!.seq);

      const rest = await h.client.events.list({ afterSeq: first.nextCursor ?? undefined });
      expect(rest.events[0]!.seq).toBeGreaterThan(first.nextCursor!);
      expect(rest.events.map((e) => e.kind)).toEqual(['node.created']);
    });

    it('returns a null cursor at the end of the log', async () => {
      const page = await h.client.events.list({});
      expect(page.events).toHaveLength(0);
      expect(page.nextCursor).toBeNull();
    });

    it('decodes seq as bigint and at as a Date', async () => {
      await seed();
      const page = await h.client.events.list({ limit: 1 });
      expect(typeof page.events[0]!.seq).toBe('bigint');
      expect(page.events[0]!.at).toBeInstanceOf(Date);
    });

    it('filters to one node, and to a subtree', async () => {
      const game = await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
      const inventory = await h.client.nodes.create({
        parent: { id: game.node.id },
        title: 'Inventory',
        slug: 'Inventory',
        kind: 'feature',
      });
      await h.client.nodes.create({ title: 'Elsewhere', slug: 'Elsewhere', kind: 'area' });

      const one = await h.client.events.list({ nodeId: inventory.node.id });
      expect(one.events).toHaveLength(1);

      const subtree = await h.client.events.list({
        nodeId: game.node.id,
        includeSubtree: true,
      });
      expect(subtree.events).toHaveLength(2);
    });

    it('rejects a nonsense cursor with 400', async () => {
      const response = await raw(h, 'GET', '/events?afterSeq=banana');
      expect(response.status).toBe(400);
    });

    it('records one event per write, with the payload the doc specifies', async () => {
      const game = await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
      await h.client.nodes.create({ title: 'Systems', slug: 'Systems', kind: 'area' });
      await h.client.nodes.rename(game.node.id, { newSlug: 'Games' });

      const page = await h.client.events.list({});
      const kinds = page.events.map((event) => event.kind);
      expect(kinds).toEqual(['node.created', 'node.created', 'node.moved']);

      const moved = page.events.at(-1)!;
      expect(moved.payload).toMatchObject({
        from_path: 'Game',
        to_path: 'Games',
        renamed: true,
        reparented: false,
      });
    });
  });
});
