import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConflictError, ValidationError } from '../src/errors.js';
import { createNode } from '../src/nodes.js';
import { allPaths, assertTreeConsistent, createHarness, type Harness } from './helpers/harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
});
afterAll(async () => {
  await h.close();
});

describe('createNode', () => {
  it('creates the node, its channel, and its event in one transaction', async () => {
    const created = await h.service.createNode(h.nate, {
      title: 'Inventory',
      kind: 'feature',
    });

    expect(created.node.path).toBe('Inventory');
    expect(created.node.parentId).toBeNull();
    expect(created.channelId).toBe(created.node.id);

    // channel.id IS node.id — not a copy, the same value.
    const channels = await h.db.execute<{ id: string }>(
      sql`SELECT id FROM channel WHERE id = ${created.node.id}::uuid`,
    );
    expect(channels.rows).toHaveLength(1);
    expect(channels.rows[0]!.id).toBe(created.node.id);

    const events = await h.service.listEvents(h.nate, { nodeId: created.node.id });
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('node.created');
    expect(events[0]!.actorId).toBe(h.nate.id);
    expect(events[0]!.payload.path).toBe('Inventory');
  });

  it('rolls back the node, the channel, and the event together when the transaction fails', async () => {
    // The doc's done-condition for this workstream is "an induced failure mid-create leaves zero
    // nodes without channels". The strongest version of that is: it leaves zero nodes at all.
    await expect(
      h.service.transaction(h.nate, async (ctx) => {
        await createNode(ctx, { title: 'Doomed', kind: 'feature' });
        throw new Error('induced failure after the node, channel, and event were written');
      }),
    ).rejects.toThrow('induced failure');

    const nodes = await h.db.execute<{ count: string }>(sql`SELECT count(*) AS count FROM node`);
    const channels = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM channel`,
    );
    const events = await h.db.execute<{ count: string }>(sql`SELECT count(*) AS count FROM event`);
    expect(Number(nodes.rows[0]!.count)).toBe(0);
    expect(Number(channels.rows[0]!.count)).toBe(0);
    expect(Number(events.rows[0]!.count)).toBe(0);
  });

  it('derives the path from the parent path and the slug', async () => {
    const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const inventory = await h.service.createNode(h.nate, {
      parent: { id: game.node.id },
      title: 'Inventory',
      kind: 'feature',
    });
    const ui = await h.service.createNode(h.nate, {
      parent: { path: 'Game.Inventory' },
      title: 'Inventory UI',
      slug: 'UI',
      kind: 'feature',
    });

    expect(inventory.node.path).toBe('Game.Inventory');
    expect(ui.node.path).toBe('Game.Inventory.UI');
    expect(ui.node.parentId).toBe(inventory.node.id);
    await assertTreeConsistent(h.db);
  });

  it('rejects a duplicate sibling slug', async () => {
    const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    await h.service.createNode(h.nate, {
      parent: { id: game.node.id },
      title: 'Inventory',
      kind: 'feature',
    });

    await expect(
      h.service.createNode(h.nate, {
        parent: { id: game.node.id },
        title: 'Inventory',
        kind: 'feature',
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // Only the first one exists; the rejected create left nothing behind.
    expect(await allPaths(h.db)).toEqual(['Game', 'Game.Inventory']);
  });

  it('rejects a duplicate sibling slug that differs only in case', async () => {
    const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    await h.service.createNode(h.nate, {
      parent: { id: game.node.id },
      title: 'Inventory',
      kind: 'feature',
    });

    await expect(
      h.service.createNode(h.nate, {
        parent: { id: game.node.id },
        title: 'inventory',
        slug: 'inventory',
        kind: 'feature',
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('rejects a duplicate root slug', async () => {
    // parent_id IS NULL never collides with itself under a plain UNIQUE constraint, and D1 makes
    // roots ordinary nodes that people create by the handful, so this needs its own index.
    await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    await expect(
      h.service.createNode(h.nate, { title: 'Game', kind: 'area' }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('allows the same slug under different parents', async () => {
    const a = await h.service.createNode(h.nate, { title: 'Alpha', kind: 'area' });
    const b = await h.service.createNode(h.nate, { title: 'Beta', kind: 'area' });
    await h.service.createNode(h.nate, { parent: { id: a.node.id }, title: 'UI', kind: 'feature' });
    await h.service.createNode(h.nate, { parent: { id: b.node.id }, title: 'UI', kind: 'feature' });

    expect(await allPaths(h.db)).toEqual(['Alpha', 'Alpha.UI', 'Beta', 'Beta.UI']);
  });

  it('rejects an unknown node kind and lists the registered ones', async () => {
    await expect(
      h.service.createNode(h.nate, { title: 'Thing', kind: 'shader' }),
    ).rejects.toMatchObject({
      code: 'validation',
      details: expect.objectContaining({ kind: 'shader' }),
    });
  });

  it('rejects a slug with characters ltree cannot hold', async () => {
    await expect(
      h.service.createNode(h.nate, { title: 'X', slug: 'has space', kind: 'area' }),
    ).rejects.toThrow();
    await expect(
      h.service.createNode(h.nate, { title: 'X', slug: 'has.dot', kind: 'area' }),
    ).rejects.toThrow();
  });

  it('assigns the workflow from the node kind and starts at that workflow initial state', async () => {
    // `bug` maps to the engineering workflow, `doc` to design, `feature` to basic.
    const bug = await h.service.createNode(h.nate, { title: 'Crash on load', kind: 'bug' });
    const doc = await h.service.createNode(h.nate, { title: 'Combat design', kind: 'doc' });
    const feature = await h.service.createNode(h.nate, { title: 'Inventory', kind: 'feature' });

    expect(bug.node.state).toBe('todo');
    expect(bug.node.stateCategory).toBe('open');
    expect(doc.node.state).toBe('idea');
    expect(doc.node.stateCategory).toBe('open');
    expect(feature.node.state).toBe('idea');

    const engineering = await h.service.getWorkflowByKey(h.nate, 'engineering');
    expect(bug.node.workflowId).toBe(engineering.id);
    expect(doc.node.workflowId).not.toBe(engineering.id);
  });

  it('honours an explicit workflow override on the node', async () => {
    const art = await h.service.getWorkflowByKey(h.nate, 'art-asset');
    const created = await h.service.createNode(h.nate, {
      title: 'Icon set',
      kind: 'task', // whose kind would otherwise give it the basic workflow
      workflowId: art.id,
    });

    expect(created.node.workflowId).toBe(art.id);
    expect(created.node.state).toBe('requested');
    expect(created.node.stateCategory).toBe('open');
  });

  it('accepts an explicit initial state that belongs to the resolved workflow', async () => {
    const created = await h.service.createNode(h.nate, {
      title: 'Crash on load',
      kind: 'bug',
      state: 'in_progress',
    });
    expect(created.node.state).toBe('in_progress');
    expect(created.node.stateCategory).toBe('active');
  });

  it('rejects an initial state from a different workflow', async () => {
    await expect(
      h.service.createNode(h.nate, { title: 'Crash on load', kind: 'bug', state: 'approved' }),
    ).rejects.toMatchObject({ code: 'invalid_state' });
  });
});

describe('taxonomy is user-defined (D1)', () => {
  it('starts with an empty tree — no roots are seeded', async () => {
    expect(await h.service.listRoots(h.nate)).toEqual([]);
    expect(await allPaths(h.db)).toEqual([]);
  });

  it('supports many roots with names of the studio choosing', async () => {
    for (const title of ['Pillars', 'Vertical_Slice', 'Sound', 'Publishing', 'ThePit']) {
      await h.service.createNode(h.nate, { title, slug: title, kind: 'area' });
    }
    const roots = await h.service.listRoots(h.nate);
    expect(roots.map((r) => r.path).sort()).toEqual([
      'Pillars',
      'Publishing',
      'Sound',
      'ThePit',
      'Vertical_Slice',
    ]);
  });

  it('supports depth well past the doc suggested four or five segments', async () => {
    let parentId: string | undefined;
    const expected: string[] = [];
    for (let level = 0; level < 12; level++) {
      const created = await h.service.createNode(h.nate, {
        parent: parentId === undefined ? undefined : { id: parentId },
        title: `L${level}`,
        kind: 'area',
      });
      parentId = created.node.id;
      expected.push(created.node.path);
    }
    expect(expected[11]).toBe('L0.L1.L2.L3.L4.L5.L6.L7.L8.L9.L10.L11');
    await assertTreeConsistent(h.db);
  });
});

describe('getNode', () => {
  it('resolves by id and by path', async () => {
    const created = await h.service.createNode(h.nate, { title: 'Inventory', kind: 'feature' });

    const byId = await h.service.getNode(h.nate, { id: created.node.id });
    const byPath = await h.service.getNode(h.nate, { path: 'Inventory' });

    expect(byId.node.id).toBe(created.node.id);
    expect(byPath.node.id).toBe(created.node.id);
    expect(byId.viaAlias).toBe(false);
    expect(byPath.viaAlias).toBe(false);
  });

  it('reports a path that resolves to nothing', async () => {
    await expect(h.service.getNode(h.nate, { path: 'Nowhere.At.All' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('listChildren', () => {
  it('returns direct children in sort_key order and excludes archived by default', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const first = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Combat',
      kind: 'feature',
    });
    const second = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Inventory',
      kind: 'feature',
    });
    // A grandchild, to prove listChildren is not a subtree read.
    await h.service.createNode(h.nate, {
      parent: { id: second.node.id },
      title: 'UI',
      kind: 'feature',
    });

    const children = await h.service.listChildren(h.nate, { id: root.node.id });
    expect(children.map((c) => c.path)).toEqual(['Game.Combat', 'Game.Inventory']);
    expect(children[0]!.sortKey < children[1]!.sortKey).toBe(true);

    await h.service.archiveNode(h.nate, { node: { id: first.node.id } });
    expect((await h.service.listChildren(h.nate, { id: root.node.id })).map((c) => c.path)).toEqual(
      ['Game.Inventory'],
    );
    expect(
      (await h.service.listChildren(h.nate, { id: root.node.id }, { includeArchived: true })).map(
        (c) => c.path,
      ),
    ).toEqual(['Game.Combat', 'Game.Inventory']);
  });
});

describe('archiveNode', () => {
  it('archives the whole subtree by default', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const child = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Inventory',
      kind: 'feature',
    });
    await h.service.createNode(h.nate, {
      parent: { id: child.node.id },
      title: 'UI',
      kind: 'feature',
    });

    const result = await h.service.archiveNode(h.nate, { node: { id: root.node.id } });
    expect(result.archived).toBe(3);

    const live = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM node WHERE archived_at IS NULL`,
    );
    expect(Number(live.rows[0]!.count)).toBe(0);
  });

  it('can archive a single node without its descendants', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Inventory',
      kind: 'feature',
    });

    const result = await h.service.archiveNode(h.nate, {
      node: { id: root.node.id },
      includeDescendants: false,
    });
    expect(result.archived).toBe(1);
  });

  it('emits node.archived with the count', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Inventory',
      kind: 'feature',
    });
    await h.service.archiveNode(h.nate, { node: { id: root.node.id } });

    const events = await h.service.listEvents(h.nate, { nodeId: root.node.id });
    const archived = events.filter((e) => e.kind === 'node.archived');
    expect(archived).toHaveLength(1);
    expect(archived[0]!.payload.archived_count).toBe(2);
  });
});

describe('unarchiveNode', () => {
  it('restores exactly what one archive call archived, and nothing archived earlier', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const older = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Retired',
      kind: 'feature',
    });
    const child = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Inventory',
      kind: 'feature',
    });
    await h.service.createNode(h.nate, {
      parent: { id: child.node.id },
      title: 'UI',
      kind: 'feature',
    });

    // Archived separately, and earlier. An undo of the later archive must leave this alone.
    await h.service.archiveNode(h.nate, { node: { id: older.node.id } });
    const archived = await h.service.archiveNode(h.nate, { node: { id: root.node.id } });
    expect(archived.archived).toBe(3);

    const restored = await h.service.unarchiveNode(h.nate, { node: { id: root.node.id } });
    expect(restored.restored).toBe(3);
    expect(restored.node.archivedAt).toBeNull();

    const live = await h.service.getSubtree(h.nate, { id: root.node.id }, { depth: 3 });
    expect(live.map((entry) => entry.node.path).sort()).toEqual([
      'Game',
      'Game.Inventory',
      'Game.Inventory.UI',
    ]);

    const stillArchived = await h.service.getNode(h.nate, { id: older.node.id });
    expect(stillArchived.node.archivedAt).not.toBeNull();
  });

  it('refuses to restore a node whose parent is still archived', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const child = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Inventory',
      kind: 'feature',
    });
    await h.service.archiveNode(h.nate, { node: { id: root.node.id } });

    await expect(h.service.unarchiveNode(h.nate, { node: { id: child.node.id } })).rejects.toThrow(
      ConflictError,
    );
  });

  it('refuses a node that is not archived', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    await expect(h.service.unarchiveNode(h.nate, { node: { id: root.node.id } })).rejects.toThrow(
      ValidationError,
    );
  });

  it('emits node.unarchived with the count', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Inventory',
      kind: 'feature',
    });
    await h.service.archiveNode(h.nate, { node: { id: root.node.id } });
    await h.service.unarchiveNode(h.nate, { node: { id: root.node.id } });

    const events = await h.service.listEvents(h.nate, { nodeId: root.node.id });
    const unarchived = events.filter((e) => e.kind === 'node.unarchived');
    expect(unarchived).toHaveLength(1);
    expect(unarchived[0]!.payload.restored_count).toBe(2);
  });
});

describe('slug derivation', () => {
  it('turns a title into PascalCase', async () => {
    const created = await h.service.createNode(h.nate, {
      title: 'inventory drag & drop',
      kind: 'feature',
    });
    expect(created.node.slug).toBe('InventoryDragDrop');
  });

  it('refuses to guess when a title has nothing sluggable in it', async () => {
    await expect(
      h.service.createNode(h.nate, { title: '???', kind: 'feature' }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});
