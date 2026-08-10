import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sortKeyBetween } from '@lattice/sdk';
import { createApiHarness, raw, type ApiHarness } from './helpers/harness.js';

/**
 * Node endpoints: a happy path and the failure that matters for each.
 *
 * The assertions that carry weight here are the ones about the seam rather than about the
 * domain: that a stale path produces a `308` with a `Location`, that a domain error code lands
 * on the right status, and that the response body matches the schema the OpenAPI document
 * advertises (the Router parses every response on the way out, so a shape mismatch fails the
 * request rather than the assertion).
 */
describe('node endpoints', () => {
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

  async function seedTree(): Promise<{ gameId: string; inventoryId: string }> {
    const game = await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
    const inventory = await h.client.nodes.create({
      parent: { id: game.node.id },
      title: 'Inventory',
      slug: 'Inventory',
      kind: 'feature',
    });
    await h.client.nodes.create({
      parent: { id: inventory.node.id },
      title: 'UI',
      slug: 'UI',
      kind: 'task',
    });
    return { gameId: game.node.id, inventoryId: inventory.node.id };
  }

  it('creates a root node with its channel and event', async () => {
    const created = await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });

    expect(created.node.path).toBe('Game');
    expect(created.node.parentId).toBeNull();
    expect(created.channelId).toBe(created.node.id);
    expect(created.eventSeq).toBeGreaterThan(0n);
    // Dates survive the wire as Dates, not as strings.
    expect(created.node.createdAt).toBeInstanceOf(Date);

    const response = await raw(h, 'POST', '/nodes', {
      body: { title: 'Second', slug: 'Second', kind: 'area' },
    });
    expect(response.status).toBe(201);
    expect(response.headers.get('lattice-node-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('rejects a duplicate sibling slug with 409 conflict', async () => {
    await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
    const response = await raw(h, 'POST', '/nodes', {
      body: { title: 'Game again', slug: 'game', kind: 'area' },
    });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'conflict' } });
  });

  it('rejects an unknown node kind with 400 validation and lists the valid kinds', async () => {
    const response = await raw(h, 'POST', '/nodes', {
      body: { title: 'Thing', kind: 'sculpture' },
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'validation' } });
    const details = (response.body as { error: { details: { validKinds: string[] } } }).error
      .details;
    expect(details.validKinds).toContain('area');
  });

  it('rejects a malformed body with 400 naming the field', async () => {
    const response = await raw(h, 'POST', '/nodes', { body: { kind: 'area' } });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'validation' } });
    expect(String((response.body as { error: { message: string } }).error.message)).toContain(
      'title',
    );
  });

  it('gets a node by uuid and by path through the same route', async () => {
    const { inventoryId } = await seedTree();

    const byId = await h.client.nodes.get(inventoryId);
    const byPath = await h.client.nodes.get('Game.Inventory');

    expect(byId.node.id).toBe(inventoryId);
    expect(byPath.node.id).toBe(inventoryId);
    expect(byPath.viaAlias).toBe(false);
  });

  it('returns 404 for a path that never existed', async () => {
    const response = await raw(h, 'GET', '/nodes/by-path/Nope.Nothing');
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'not_found' } });
  });

  it('answers 308 to the canonical path when a path resolves through an alias', async () => {
    const { gameId } = await seedTree();
    await h.client.nodes.create({ title: 'Systems', slug: 'Systems', kind: 'area' });

    // Move Game.Inventory to Systems.Inventory. Game.Inventory.UI is now stale two ways: the
    // node moved, and the request is for a descendant of the moved node.
    const moved = await h.client.nodes.move('Game.Inventory', { newParent: { path: 'Systems' } });
    expect(moved.toPath).toBe('Systems.Inventory');

    const response = await raw(h, 'GET', '/nodes/by-path/Game.Inventory.UI');

    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe('/nodes/by-path/Systems.Inventory.UI');
    expect(response.headers.get('lattice-node-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.body).toMatchObject({
      viaAlias: true,
      requestedPath: 'Game.Inventory.UI',
      node: { path: 'Systems.Inventory.UI' },
    });

    // And the SDK surfaces the redirect as data rather than following it silently.
    const viaSdk = await h.client.nodes.getByPath('Game.Inventory.UI');
    expect(viaSdk.viaAlias).toBe(true);
    expect(viaSdk.node.path).toBe('Systems.Inventory.UI');
    expect(viaSdk.requestedPath).toBe('Game.Inventory.UI');

    // The moved node still has the same identity; only the path changed.
    expect((await h.client.nodes.get(gameId)).node.path).toBe('Game');
  });

  it('lists roots and children', async () => {
    await seedTree();
    await h.client.nodes.create({ title: 'Tech', slug: 'Tech', kind: 'area' });

    const roots = await h.client.nodes.listRoots();
    expect(roots.map((n) => n.slug).sort()).toEqual(['Game', 'Tech']);

    const children = await h.client.nodes.children('Game');
    expect(children.map((n) => n.slug)).toEqual(['Inventory']);
  });

  it('returns a depth-limited subtree with rollups over every descendant', async () => {
    const { gameId } = await seedTree();

    const deep = await h.client.nodes.tree(gameId, { depth: 1 });
    expect(deep.map((entry) => entry.node.path)).toEqual(['Game', 'Game.Inventory']);

    const root = deep.find((entry) => entry.node.path === 'Game');
    expect(root?.depth).toBe(0);
    expect(root?.childCount).toBe(1);
    // The rollup counts UI too, even though depth=1 excluded it from the returned nodes.
    expect(root?.rollup.total).toBe(2);
    expect(root?.rollup.open).toBe(2);
  });

  it('patches title, objective, assignee, and state in one call', async () => {
    const { inventoryId } = await seedTree();

    const patched = await h.client.nodes.patch(inventoryId, {
      title: 'Inventory system',
      objective: 'Ship the grid',
      assigneeId: h.nate.id,
      state: 'active',
    });

    expect(patched.node.title).toBe('Inventory system');
    expect(patched.node.objective).toBe('Ship the grid');
    expect(patched.node.assigneeId).toBe(h.nate.id);
    expect(patched.node.state).toBe('active');
    expect(patched.node.stateCategory).toBe('active');
    // One `node.updated` for the plain fields, one `state.changed` for the state.
    expect(patched.eventSeqs).toHaveLength(2);

    const cleared = await h.client.nodes.patch(inventoryId, { objective: null });
    expect(cleared.node.objective).toBeNull();
  });

  it('rejects a state outside the node’s workflow with 422 and lists the valid states', async () => {
    const { inventoryId } = await seedTree();
    const response = await raw(h, 'PATCH', `/nodes/${inventoryId}`, {
      body: { state: 'approved' },
    });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ error: { code: 'invalid_state' } });
    const details = (response.body as { error: { details: { validStates: string[] } } }).error
      .details;
    expect(details.validStates).toContain('active');
  });

  it('rejects an empty patch with 400', async () => {
    const { inventoryId } = await seedTree();
    const response = await raw(h, 'PATCH', `/nodes/${inventoryId}`, { body: {} });
    expect(response.status).toBe(400);
  });

  it('moves a subtree and rewrites every descendant path', async () => {
    await seedTree();
    await h.client.nodes.create({ title: 'Systems', slug: 'Systems', kind: 'area' });

    const moved = await h.client.nodes.move('Game.Inventory', { newParent: { path: 'Systems' } });

    expect(moved.fromPath).toBe('Game.Inventory');
    expect(moved.toPath).toBe('Systems.Inventory');
    expect(moved.rewritten).toBe(2);
    expect((await h.client.nodes.get('Systems.Inventory.UI')).node.slug).toBe('UI');
  });

  it('refuses to move a node under its own descendant with 409 cycle', async () => {
    await seedTree();
    const response = await raw(h, 'POST', '/nodes/Game/move', {
      body: { newParent: { path: 'Game.Inventory' } },
    });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'cycle' } });
  });

  it('renames a title without touching the path, and a slug as a move', async () => {
    await seedTree();

    const titled = await h.client.nodes.rename('Game.Inventory', { title: 'Inventory v2' });
    expect(titled.node.title).toBe('Inventory v2');
    expect(titled.toPath).toBe('Game.Inventory');

    const slugged = await h.client.nodes.rename('Game.Inventory', { newSlug: 'Items' });
    expect(slugged.toPath).toBe('Game.Items');
    expect((await h.client.nodes.get('Game.Items.UI')).node.title).toBe('UI');
  });

  it('archives a subtree and hides it from listings by default', async () => {
    await seedTree();

    const archived = await h.client.nodes.archive('Game.Inventory');
    expect(archived.archived).toBe(2);
    expect(archived.node.archivedAt).toBeInstanceOf(Date);

    expect(await h.client.nodes.children('Game')).toHaveLength(0);
    expect(await h.client.nodes.children('Game', { includeArchived: true })).toHaveLength(1);
  });

  it('answers the whole brief in one read, the same computation MCP serves', async () => {
    // §8.4's orienting read. It lives in `packages/core` — `getNodeBrief` — so that the MCP
    // `node_brief` tool and this route are two serialisations of one function rather than two
    // implementations of one idea. An agent that can see something a human cannot is a bug.
    const { inventoryId } = await seedTree();
    await h.client.nodes.patch('Game.Inventory', {
      objective: 'Ship a grid inventory good enough for the vertical slice.',
      assigneeId: h.nate.id,
      state: 'active',
    });
    await h.client.nodes.create({
      parent: { id: inventoryId },
      title: 'Persistence',
      slug: 'Persistence',
      kind: 'task',
    });
    await h.client.nodes.patch('Game.Inventory.UI', { state: 'blocked' });
    const blocker = await h.client.nodes.create({
      title: 'Pipeline',
      slug: 'Pipeline',
      kind: 'area',
    });
    await h.client.edges.create({
      kind: 'blocks',
      src: { id: blocker.node.id },
      dst: { path: 'Game.Inventory' },
      note: 'needs the importer',
    });

    const brief = await h.client.nodes.brief('Game.Inventory');

    expect(brief.node.path).toBe('Game.Inventory');
    expect(brief.state).toMatchObject({ key: 'active', category: 'active', workflow: 'basic' });
    expect(brief.assignee?.handle).toBe('nate');
    expect(brief.parent?.path).toBe('Game');
    expect(brief.children.count).toBe(2);
    expect(brief.children.byCategory).toMatchObject({ blocked: 1, open: 1, total: 2 });
    // Blocked first: worst news first, and it is the child a reader has to see.
    expect(brief.children.notable[0]?.path).toBe('Game.Inventory.UI');
    expect(brief.descendants.total).toBe(2);
    expect(brief.blockers).toHaveLength(1);
    expect(brief.blockers[0]).toMatchObject({ path: 'Pipeline', note: 'needs the importer' });
    expect(brief.activity.recent.length).toBeGreaterThan(0);
    // The two fields that need a codec at all: a bigint cursor and Date timestamps.
    expect(typeof brief.cursor).toBe('bigint');
    expect(brief.activity.recent[0]?.seq).toEqual(expect.any(BigInt));
    expect(brief.activity.lastEventAt).toBeInstanceOf(Date);

    const response = await raw(h, 'GET', '/nodes/Game.Inventory/brief?activityLimit=1');
    expect(response.status).toBe(200);
    expect(response.headers.get('lattice-node-id')).toBe(brief.node.id);
    // On the wire the cursor is a decimal string, not a JSON number: it is an `event.seq` and a
    // number loses precision at 2^53.
    expect((response.body as { cursor: unknown }).cursor).toEqual(expect.any(String));
    expect((response.body as { activity: { recent: unknown[] } }).activity.recent).toHaveLength(1);
  });

  it('answers 404 for a brief of a node that does not exist', async () => {
    const response = await raw(h, 'GET', '/nodes/Nope.Missing/brief');
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'not_found' } });
  });

  it('undoes an archive, restoring the same subtree', async () => {
    await seedTree();

    await h.client.nodes.archive('Game.Inventory');
    const restored = await h.client.nodes.unarchive('Game.Inventory');

    expect(restored.restored).toBe(2);
    expect(restored.node.archivedAt).toBeNull();
    expect(await h.client.nodes.children('Game')).toHaveLength(1);
  });

  it('refuses to unarchive a node that is not archived', async () => {
    await seedTree();
    await expect(h.client.nodes.unarchive('Game.Inventory')).rejects.toMatchObject({
      code: 'validation',
    });
  });

  it('reorders a node among its siblings without changing any path', async () => {
    await seedTree();
    await h.client.nodes.create({ parent: { path: 'Game' }, title: 'Audio', kind: 'area' });

    const before = await h.client.nodes.children('Game');
    expect(before.map((n) => n.slug)).toEqual(['Inventory', 'Audio']);

    const moved = await h.client.nodes.move('Game.Audio', {
      sortKey: sortKeyBetween(null, before[0]!.sortKey),
    });
    expect(moved.fromPath).toBe(moved.toPath);

    const after = await h.client.nodes.children('Game');
    expect(after.map((n) => n.slug)).toEqual(['Audio', 'Inventory']);
  });

  it('rejects a reference that is neither a uuid nor a path with 400', async () => {
    const response = await raw(h, 'GET', '/nodes/not%20a%20path');
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'validation' } });
  });

  it('answers 404 with the error envelope for an unrouted path', async () => {
    const response = await raw(h, 'GET', '/no-such-endpoint');
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'not_found' } });
  });
});
