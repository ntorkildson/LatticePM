import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiHarness, raw, type ApiHarness } from './helpers/harness.js';

/**
 * `/lenses`, over HTTP and through the SDK.
 *
 * What this suite is for, given that `packages/core/test/lenses.test.ts` already proves the
 * evaluator: the *adapter* claims. That a lens survives the wire codecs with its grouping intact,
 * that a bad query is a 400 rather than a 500, that the routes appear in the generated OpenAPI
 * document, and that the SDK's `lenses` namespace drives all of it. Everything else is core's.
 */
describe('lens endpoints', () => {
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

  async function seed(): Promise<{ game: string; iconSet: string; hud: string }> {
    const game = await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
    const iconSet = await h.client.nodes.create({
      parent: { id: game.node.id },
      title: 'Icon set',
      slug: 'IconSet',
      kind: 'task',
      state: 'active',
    });
    const hud = await h.client.nodes.create({
      parent: { id: game.node.id },
      title: 'HUD',
      slug: 'HUD',
      kind: 'bug',
      state: 'blocked',
    });
    return { game: game.node.id, iconSet: iconSet.node.id, hud: hud.node.id };
  }

  it('creates, reads, lists, updates, and archives through the SDK', async () => {
    await seed();

    const created = await h.client.lenses.create({
      title: 'Game work',
      slug: 'GameWork',
      query: 'in:Game',
      groupBy: 'path:2',
      pinned: true,
    });
    expect(created.lens.node.kind).toBe('lens');
    expect(created.channelId).toBe(created.lens.node.id);
    // The grouping is a string on the wire and a union in the client. Both survive the trip.
    expect(created.lens.groupBy).toEqual({ kind: 'path', depth: 2 });

    expect((await h.client.lenses.get('GameWork')).query).toBe('in:Game');
    expect((await h.client.lenses.list()).map((lens) => lens.node.path)).toEqual(['GameWork']);
    expect(await h.client.lenses.list({ pinnedOnly: true })).toHaveLength(1);

    const updated = await h.client.lenses.update('GameWork', {
      query: 'in:Game is:blocked',
      groupBy: null,
    });
    expect(updated.lens.query).toBe('in:Game is:blocked');
    expect(updated.lens.groupBy).toBeNull();

    const archived = await h.client.lenses.archive('GameWork');
    expect(archived.node.archivedAt).not.toBeNull();
    expect(await h.client.lenses.list()).toHaveLength(0);
  });

  it('evaluates, paging and counting the whole set', async () => {
    const ids = await seed();
    await h.client.lenses.create({ title: 'Game work', slug: 'GameWork', query: 'in:Game' });

    const first = await h.client.lenses.evaluate('GameWork', { limit: 1 });
    expect(first.rows).toHaveLength(1);
    expect(first.hasMore).toBe(true);
    // Three nodes under Game — the area and its two children — counted by category, not state.
    expect(first.rollup).toMatchObject({ open: 1, active: 1, blocked: 1, total: 3 });
    expect(first.unsupported).toEqual([]);
    // `updatedAt` arrives as a Date, not the ISO string the wire carried.
    expect(first.rows[0]!.node.updatedAt).toBeInstanceOf(Date);

    const rest = await h.client.lenses.evaluate('GameWork', {
      limit: 10,
      cursor: first.nextCursor!,
    });
    const seen = [...first.rows, ...rest.rows].map((row) => row.node.id);
    expect(new Set(seen).size).toBe(3);
    expect(new Set(seen)).toEqual(new Set([ids.game, ids.iconSet, ids.hud]));
  });

  it('carries each row’s edges so a client renders dependencies without a request per row', async () => {
    const ids = await seed();
    await h.client.edges.create({ kind: 'blocks', src: { id: ids.hud }, dst: { id: ids.iconSet } });
    await h.client.lenses.create({ title: 'Game work', slug: 'GameWork', query: 'in:Game' });

    const result = await h.client.lenses.evaluate('GameWork');
    const blocked = result.rows.find((row) => row.node.id === ids.iconSet)!;
    expect(blocked.edges).toMatchObject([{ kind: 'blocks', direction: 'in', nodeId: ids.hud }]);
  });

  it('answers 400 for a query that does not parse, naming the offending range', async () => {
    const response = await raw(h, 'POST', '/lenses', {
      body: { title: 'Broken', query: 'facet:' },
    });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: { code: 'validation', details: { errors: [{ code: 'empty-field-value' }] } },
    });
  });

  it('answers 404 for a node that is not a lens, saying what it is', async () => {
    const ids = await seed();
    const response = await raw(h, 'GET', `/lenses/${ids.iconSet}`);
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      error: { code: 'not_found', details: { kind: 'task' } },
    });
  });

  it('answers 409 with the chain when two lenses reference each other', async () => {
    await h.client.lenses.create({ title: 'A', slug: 'A', query: 'is:open' });
    await h.client.lenses.create({ title: 'B', slug: 'B', query: 'lens:A' });
    await h.client.lenses.update('A', { query: 'lens:B' });

    const response = await raw(h, 'GET', '/lenses/A/evaluate');
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      error: { code: 'cycle', details: { cycle: ['B', 'A', 'B'] } },
    });
  });

  it('refuses an agent’s DELETE with a proposal, because a lens is a node', async () => {
    await h.client.lenses.create({ title: 'Game work', slug: 'GameWork', query: 'in:Game' });
    const response = await raw(h, 'DELETE', '/lenses/GameWork', { token: h.agentToken });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'proposal_required' } });
  });

  it('replays a create under the same Idempotency-Key rather than making a second lens', async () => {
    const body = { title: 'Game work', slug: 'GameWork', query: 'in:Game' };
    const first = await raw(h, 'POST', '/lenses', {
      body,
      headers: { 'idempotency-key': 'lens-1' },
    });
    const second = await raw(h, 'POST', '/lenses', {
      body,
      headers: { 'idempotency-key': 'lens-1' },
    });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get('idempotency-replay')).toBe('true');
    expect(await h.client.lenses.list()).toHaveLength(1);
  });

  it('is in the generated OpenAPI document, because the routes generated it', async () => {
    const document = (await raw(h, 'GET', '/openapi.json')).body as {
      paths: Record<string, Record<string, { operationId: string }>>;
    };
    expect(Object.keys(document.paths)).toEqual(
      expect.arrayContaining(['/lenses', '/lenses/{ref}', '/lenses/{ref}/evaluate']),
    );
    expect(document.paths['/lenses']!.post!.operationId).toBe('createLens');
    expect(document.paths['/lenses/{ref}/evaluate']!.get!.operationId).toBe('evaluateLens');
  });

  it('surfaces typed edges on the node brief, not just their counts', async () => {
    const ids = await seed();
    await h.client.edges.create({
      kind: 'relates-to',
      src: { id: ids.iconSet },
      dst: { id: ids.hud },
      note: 'same grid',
    });

    const brief = await h.client.nodes.brief(ids.iconSet);
    expect(brief.relatedCounts).toEqual({ 'relates-to': 1 });
    expect(brief.related).toMatchObject([
      { kind: 'relates-to', direction: 'out', path: 'Game.HUD', note: 'same grid' },
    ]);
  });
});
