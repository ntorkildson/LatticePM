import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConflictError, CycleError } from '../src/errors.js';
import { sortKeyBetween } from '../src/sort-key.js';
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

/**
 * Build a tree from a list of paths. Parents must appear before children.
 * Returns path -> node id, so tests can assert that identity survived the move.
 */
async function buildTree(paths: string[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const path of paths) {
    const lastDot = path.lastIndexOf('.');
    const parentPath = lastDot === -1 ? null : path.slice(0, lastDot);
    const slug = lastDot === -1 ? path : path.slice(lastDot + 1);
    const created = await h.service.createNode(h.nate, {
      parent: parentPath === null ? undefined : { path: parentPath },
      title: slug,
      slug,
      kind: 'area',
    });
    ids.set(path, created.node.id);
  }
  return ids;
}

describe('moveNode — path rewriting', () => {
  it('rewrites every descendant path in a deep subtree', async () => {
    // Fifty-plus descendants across five levels, which is the doc done-condition for this
    // workstream, plus a sibling branch that must not be touched.
    const paths: string[] = ['Game', 'Game.Inventory', 'Tech'];
    for (let a = 0; a < 5; a++) {
      paths.push(`Game.Inventory.A${a}`);
      for (let b = 0; b < 5; b++) {
        paths.push(`Game.Inventory.A${a}.B${b}`);
        paths.push(`Game.Inventory.A${a}.B${b}.C0`);
      }
    }
    paths.push('Tech.Untouched', 'Tech.Untouched.Deep');
    const ids = await buildTree(paths);

    const movable = paths.filter((p) => p.startsWith('Game.Inventory'));
    expect(movable.length).toBeGreaterThan(50);

    const result = await h.service.moveNode(h.nate, {
      node: { path: 'Game.Inventory' },
      newParent: { path: 'Tech' },
    });

    expect(result.fromPath).toBe('Game.Inventory');
    expect(result.toPath).toBe('Tech.Inventory');
    expect(result.rewritten).toBe(movable.length);

    // Every descendant moved, and moved to exactly the right place.
    for (const oldPath of movable) {
      const newPath = `Tech.Inventory${oldPath.slice('Game.Inventory'.length)}`;
      const resolved = await h.service.getNode(h.nate, { path: newPath });
      expect(resolved.node.id).toBe(ids.get(oldPath));
      expect(resolved.viaAlias).toBe(false);
    }

    // Nothing outside the moved subtree changed.
    expect((await h.service.getNode(h.nate, { path: 'Tech.Untouched.Deep' })).node.id).toBe(
      ids.get('Tech.Untouched.Deep'),
    );
    expect((await h.service.getNode(h.nate, { path: 'Game' })).node.id).toBe(ids.get('Game'));

    await assertTreeConsistent(h.db);
  });

  it('writes exactly one alias row for a deep move', async () => {
    await buildTree([
      'Game',
      'Game.Inventory',
      'Game.Inventory.UI',
      'Game.Inventory.UI.IconSet',
      'Tech',
    ]);
    await h.service.moveNode(h.nate, {
      node: { path: 'Game.Inventory' },
      newParent: { path: 'Tech' },
    });

    const aliases = await h.db.execute<{ old_path: string }>(
      sql`SELECT old_path::text AS old_path FROM path_alias`,
    );
    expect(aliases.rows.map((r) => r.old_path)).toEqual(['Game.Inventory']);
  });

  it('resolves every old descendant path through the alias by prefix substitution', async () => {
    const ids = await buildTree([
      'Game',
      'Game.Inventory',
      'Game.Inventory.UI',
      'Game.Inventory.UI.IconSet',
      'Game.Inventory.Persistence',
      'Tech',
    ]);
    await h.service.moveNode(h.nate, {
      node: { path: 'Game.Inventory' },
      newParent: { path: 'Tech' },
    });

    for (const oldPath of [
      'Game.Inventory',
      'Game.Inventory.UI',
      'Game.Inventory.UI.IconSet',
      'Game.Inventory.Persistence',
    ]) {
      const resolved = await h.service.getNode(h.nate, { path: oldPath });
      expect(resolved.node.id).toBe(ids.get(oldPath));
      expect(resolved.viaAlias).toBe(true);
      expect(resolved.requestedPath).toBe(oldPath);
      expect(resolved.node.path).toBe(`Tech.Inventory${oldPath.slice('Game.Inventory'.length)}`);
    }
  });

  it('keeps old paths resolving after several successive moves', async () => {
    const ids = await buildTree(['A', 'B', 'C', 'A.Thing', 'A.Thing.Leaf']);

    await h.service.moveNode(h.nate, { node: { path: 'A.Thing' }, newParent: { path: 'B' } });
    await h.service.moveNode(h.nate, { node: { path: 'B.Thing' }, newParent: { path: 'C' } });
    await h.service.moveNode(h.nate, { node: { path: 'C.Thing' }, newSlug: 'Widget' });

    expect((await h.service.getNode(h.nate, { path: 'C.Widget' })).node.id).toBe(
      ids.get('A.Thing'),
    );

    // Every historical address still lands on the same node — aliases never expire (§7.3).
    for (const stale of ['A.Thing', 'B.Thing', 'C.Thing']) {
      const resolved = await h.service.getNode(h.nate, { path: stale });
      expect(resolved.node.id).toBe(ids.get('A.Thing'));
      expect(resolved.viaAlias).toBe(true);
    }
    for (const stale of ['A.Thing.Leaf', 'B.Thing.Leaf', 'C.Thing.Leaf']) {
      const resolved = await h.service.getNode(h.nate, { path: stale });
      expect(resolved.node.id).toBe(ids.get('A.Thing.Leaf'));
      expect(resolved.node.path).toBe('C.Widget.Leaf');
    }
  });

  it('prefers a live node over an alias when a freed path is reoccupied', async () => {
    const ids = await buildTree(['Root', 'Root.Old', 'Elsewhere']);
    await h.service.moveNode(h.nate, {
      node: { path: 'Root.Old' },
      newParent: { path: 'Elsewhere' },
    });

    const replacement = await h.service.createNode(h.nate, {
      parent: { path: 'Root' },
      title: 'Old',
      slug: 'Old',
      kind: 'area',
    });

    const resolved = await h.service.getNode(h.nate, { path: 'Root.Old' });
    expect(resolved.node.id).toBe(replacement.node.id);
    expect(resolved.node.id).not.toBe(ids.get('Root.Old'));
    expect(resolved.viaAlias).toBe(false);
  });

  it('promotes a node to a root and demotes a root back into the tree', async () => {
    const ids = await buildTree(['Game', 'Game.Audio', 'Game.Audio.Mix']);

    const promoted = await h.service.moveNode(h.nate, {
      node: { path: 'Game.Audio' },
      newParent: null,
    });
    expect(promoted.node.parentId).toBeNull();
    expect(promoted.toPath).toBe('Audio');
    expect((await h.service.getNode(h.nate, { path: 'Audio.Mix' })).node.id).toBe(
      ids.get('Game.Audio.Mix'),
    );
    await assertTreeConsistent(h.db);

    const demoted = await h.service.moveNode(h.nate, {
      node: { path: 'Audio' },
      newParent: { path: 'Game' },
    });
    expect(demoted.toPath).toBe('Game.Audio');
    await assertTreeConsistent(h.db);
  });

  it('moves and renames in one operation', async () => {
    const ids = await buildTree(['Game', 'Game.Inventory', 'Game.Inventory.UI', 'Tech']);

    const result = await h.service.moveNode(h.nate, {
      node: { path: 'Game.Inventory' },
      newParent: { path: 'Tech' },
      newSlug: 'Loadout',
    });

    expect(result.toPath).toBe('Tech.Loadout');
    expect(await allPaths(h.db)).toEqual(['Game', 'Tech', 'Tech.Loadout', 'Tech.Loadout.UI']);
    expect((await h.service.getNode(h.nate, { path: 'Game.Inventory.UI' })).node.id).toBe(
      ids.get('Game.Inventory.UI'),
    );
    await assertTreeConsistent(h.db);
  });

  it('leaves node identity, channel, edges, and events untouched by a move', async () => {
    const ids = await buildTree(['Game', 'Game.Inventory', 'Tech', 'Tech.Pipeline']);
    const inventoryId = ids.get('Game.Inventory')!;

    await h.service.createEdge(h.nate, {
      kind: 'blocks',
      src: { path: 'Tech.Pipeline' },
      dst: { path: 'Game.Inventory' },
    });

    const before = await h.service.listEvents(h.nate, { nodeId: inventoryId });
    expect(before.map((e) => e.kind)).toEqual(['node.created', 'edge.created']);

    await h.service.moveNode(h.nate, { node: { id: inventoryId }, newParent: { path: 'Tech' } });

    const channels = await h.db.execute<{ id: string }>(
      sql`SELECT id FROM channel WHERE id = ${inventoryId}::uuid`,
    );
    expect(channels.rows).toHaveLength(1);

    const edges = await h.service.listEdges(h.nate, { id: inventoryId });
    expect(edges).toHaveLength(1);

    // The move appended one event and rewrote none of the earlier ones.
    const after = await h.service.listEvents(h.nate, { nodeId: inventoryId });
    expect(after.map((e) => e.kind)).toEqual(['node.created', 'edge.created', 'node.moved']);
    expect(after.slice(0, before.length)).toEqual(before);
  });

  it('emits node.moved with the shape a consumer needs to distinguish a rename', async () => {
    await buildTree(['Game', 'Game.Inventory', 'Game.Inventory.UI', 'Tech']);

    await h.service.moveNode(h.nate, { node: { path: 'Game.Inventory' }, newSlug: 'Loadout' });
    let events = await h.service.listEvents(h.nate, { nodeId: undefined });
    let moved = events.filter((e) => e.kind === 'node.moved');
    expect(moved).toHaveLength(1);
    expect(moved[0]!.payload).toMatchObject({
      from_path: 'Game.Inventory',
      to_path: 'Game.Loadout',
      renamed: true,
      reparented: false,
      descendants_rewritten: 1,
    });

    await h.service.moveNode(h.nate, {
      node: { path: 'Game.Loadout' },
      newParent: { path: 'Tech' },
    });
    events = await h.service.listEvents(h.nate, {});
    moved = events.filter((e) => e.kind === 'node.moved');
    expect(moved[1]!.payload).toMatchObject({ renamed: false, reparented: true });
  });
});

describe('moveNode — rejections', () => {
  it('rejects moving a node under itself', async () => {
    await buildTree(['Game']);
    await expect(
      h.service.moveNode(h.nate, { node: { path: 'Game' }, newParent: { path: 'Game' } }),
    ).rejects.toBeInstanceOf(CycleError);
  });

  it('rejects moving a node under its own descendant', async () => {
    await buildTree(['Game', 'Game.Inventory', 'Game.Inventory.UI']);
    await expect(
      h.service.moveNode(h.nate, {
        node: { path: 'Game.Inventory' },
        newParent: { path: 'Game.Inventory.UI' },
      }),
    ).rejects.toBeInstanceOf(CycleError);

    // The rejected move changed nothing — no alias, no partial rewrite.
    expect(await allPaths(h.db)).toEqual(['Game', 'Game.Inventory', 'Game.Inventory.UI']);
    const aliases = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM path_alias`,
    );
    expect(Number(aliases.rows[0]!.count)).toBe(0);
  });

  it('rejects a move that would collide with an existing sibling', async () => {
    await buildTree(['Game', 'Game.Inventory', 'Tech', 'Tech.Inventory']);
    await expect(
      h.service.moveNode(h.nate, {
        node: { path: 'Game.Inventory' },
        newParent: { path: 'Tech' },
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    expect(await allPaths(h.db)).toEqual(['Game', 'Game.Inventory', 'Tech', 'Tech.Inventory']);
  });

  it('is a no-op when the path would not change', async () => {
    await buildTree(['Game', 'Game.Inventory']);
    const result = await h.service.moveNode(h.nate, {
      node: { path: 'Game.Inventory' },
      newSlug: 'Inventory',
    });

    expect(result.rewritten).toBe(0);
    const aliases = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM path_alias`,
    );
    expect(Number(aliases.rows[0]!.count)).toBe(0);
    const moved = (await h.service.listEvents(h.nate, {})).filter((e) => e.kind === 'node.moved');
    expect(moved).toHaveLength(0);
  });
});

describe('moveNode — randomised move sequences', () => {
  it('keeps every path consistent with its parent chain across many random moves', async () => {
    // The doc names silent partial path rewrites as the top risk for this workstream and asks for
    // property-based coverage. Deterministic seed so a failure is reproducible.
    let seed = 0x5eed_1a77;
    const random = () => {
      seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)]!;

    const paths: string[] = [];
    for (let a = 0; a < 3; a++) {
      paths.push(`R${a}`);
      for (let b = 0; b < 3; b++) {
        paths.push(`R${a}.N${b}`);
        for (let c = 0; c < 2; c++) {
          paths.push(`R${a}.N${b}.N${c}`);
        }
      }
    }
    const ids = await buildTree(paths);
    const allIds = [...ids.values()];

    let performed = 0;
    for (let attempt = 0; attempt < 120; attempt++) {
      const nodeId = pick(allIds);
      const targetId = random() < 0.15 ? null : pick(allIds);
      try {
        await h.service.moveNode(h.nate, {
          node: { id: nodeId },
          newParent: targetId === null ? null : { id: targetId },
        });
        performed++;
      } catch (error) {
        // Cycles and sibling collisions are the expected rejections; anything else is a bug.
        const code = (error as { code?: string }).code;
        expect(['cycle', 'conflict']).toContain(code);
      }
      await assertTreeConsistent(h.db);
    }

    expect(performed).toBeGreaterThan(20);

    // No node was lost, duplicated, or left without a channel.
    const remaining = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM node`,
    );
    expect(Number(remaining.rows[0]!.count)).toBe(paths.length);

    // Every node is reachable at its current path, by path and by id, and the two agree.
    for (const id of allIds) {
      const byId = await h.service.getNode(h.nate, { id });
      const byPath = await h.service.getNode(h.nate, { path: byId.node.path });
      expect(byPath.node.id).toBe(id);
      expect(byPath.viaAlias).toBe(false);
    }

    // Alias round-tripping is asserted by the deterministic tests above rather than here. This
    // fixture reuses slugs across branches on purpose (there are three `N0`s), so an original
    // path can be legitimately reoccupied by a different node after enough churn, and a live
    // node correctly outranks an alias. Asserting "every original path still resolves to its
    // original node" would be asserting something the design does not promise.
  });
});

describe('renameNode', () => {
  it('changes the title without touching the path', async () => {
    const ids = await buildTree(['Game', 'Game.Inventory']);
    const result = await h.service.renameNode(h.nate, {
      node: { path: 'Game.Inventory' },
      title: 'Loadout system',
    });

    expect(result.node.title).toBe('Loadout system');
    expect(result.node.path).toBe('Game.Inventory');
    expect(result.node.id).toBe(ids.get('Game.Inventory'));

    const aliases = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM path_alias`,
    );
    expect(Number(aliases.rows[0]!.count)).toBe(0);
  });

  it('changes the slug, rewriting descendants and writing an alias', async () => {
    const ids = await buildTree(['Game', 'Game.Inventory', 'Game.Inventory.UI']);
    const result = await h.service.renameNode(h.nate, {
      node: { path: 'Game.Inventory' },
      newSlug: 'Loadout',
    });

    expect(result.toPath).toBe('Game.Loadout');
    expect(await allPaths(h.db)).toEqual(['Game', 'Game.Loadout', 'Game.Loadout.UI']);
    expect((await h.service.getNode(h.nate, { path: 'Game.Inventory.UI' })).node.id).toBe(
      ids.get('Game.Inventory.UI'),
    );
  });

  it('changes title and slug together, emitting one event for each', async () => {
    await buildTree(['Game', 'Game.Inventory']);
    await h.service.renameNode(h.nate, {
      node: { path: 'Game.Inventory' },
      title: 'Loadout system',
      newSlug: 'Loadout',
    });

    const kinds = (await h.service.listEvents(h.nate, {})).map((e) => e.kind);
    expect(kinds.filter((k) => k === 'node.updated')).toHaveLength(1);
    expect(kinds.filter((k) => k === 'node.moved')).toHaveLength(1);
  });
});

describe('moveNode — sibling order', () => {
  it('reorders within one parent without touching a path or writing an alias', async () => {
    await buildTree(['Game', 'Game.A', 'Game.B', 'Game.C']);
    const before = await h.service.listChildren(h.nate, { path: 'Game' });
    expect(before.map((n) => n.slug)).toEqual(['A', 'B', 'C']);

    // Drag C to the front: its key must sit before A's.
    const newKey = sortKeyBetween(null, before[0]!.sortKey);
    const result = await h.service.moveNode(h.nate, {
      node: { path: 'Game.C' },
      sortKey: newKey,
    });

    expect(result.fromPath).toBe('Game.C');
    expect(result.toPath).toBe('Game.C');
    expect(result.rewritten).toBe(0);
    expect(result.eventSeq).toBeGreaterThan(0n);

    const after = await h.service.listChildren(h.nate, { path: 'Game' });
    expect(after.map((n) => n.slug)).toEqual(['C', 'A', 'B']);

    const aliases = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM path_alias`,
    );
    expect(Number(aliases.rows[0]!.count)).toBe(0);

    const moved = (await h.service.listEvents(h.nate, {})).filter((e) => e.kind === 'node.moved');
    expect(moved).toHaveLength(1);
    expect(moved[0]!.payload.reordered).toBe(true);
    expect(moved[0]!.payload.renamed).toBe(false);
    expect(moved[0]!.payload.reparented).toBe(false);
  });

  it('carries a sort key across a reparent, so a drop lands where it was dropped', async () => {
    await buildTree(['Game', 'Game.X', 'Game.Y', 'Tech', 'Tech.Moving']);
    const targets = await h.service.listChildren(h.nate, { path: 'Game' });

    await h.service.moveNode(h.nate, {
      node: { path: 'Tech.Moving' },
      newParent: { path: 'Game' },
      sortKey: sortKeyBetween(targets[0]!.sortKey, targets[1]!.sortKey),
    });

    const after = await h.service.listChildren(h.nate, { path: 'Game' });
    expect(after.map((n) => n.slug)).toEqual(['X', 'Moving', 'Y']);
  });

  it('is a no-op when the sort key is the one the node already has', async () => {
    await buildTree(['Game', 'Game.A']);
    const [only] = await h.service.listChildren(h.nate, { path: 'Game' });
    const result = await h.service.moveNode(h.nate, {
      node: { path: 'Game.A' },
      sortKey: only!.sortKey,
    });
    expect(result.eventSeq).toBe(0n);
  });
});
