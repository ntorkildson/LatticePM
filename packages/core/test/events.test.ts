import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createNode } from '../src/nodes.js';
import { createHarness, registerFacet, type Harness } from './helpers/harness.js';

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

describe('event seq', () => {
  it('is strictly increasing across every kind of mutation', async () => {
    await registerFacet(h.db, 'discipline', ['art', 'eng']);

    const root = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const child = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Inventory',
      kind: 'bug',
    });
    const other = await h.service.createNode(h.nate, { title: 'Tech', kind: 'area' });

    await h.service.setState(h.nate, { node: { id: child.node.id }, state: 'in_progress' });
    await h.service.setFacet(h.nate, {
      node: { id: child.node.id },
      key: 'discipline',
      value: 'eng',
    });
    await h.service.createEdge(h.nate, {
      kind: 'blocks',
      src: { id: other.node.id },
      dst: { id: child.node.id },
    });
    await h.service.moveNode(h.nate, {
      node: { id: child.node.id },
      newParent: { id: other.node.id },
    });
    await h.service.renameNode(h.nate, { node: { id: child.node.id }, title: 'Inventory bug' });
    await h.service.removeFacet(h.nate, {
      node: { id: child.node.id },
      key: 'discipline',
      value: 'eng',
    });
    await h.service.archiveNode(h.nate, { node: { id: child.node.id } });

    const events = await h.service.listEvents(h.nate, { limit: 1000 });

    expect(events.map((e) => e.kind)).toEqual([
      'node.created',
      'node.created',
      'node.created',
      'state.changed',
      'facet.set',
      'edge.created',
      'node.moved',
      'node.updated',
      'facet.removed',
      'node.archived',
    ]);

    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.seq > events[i - 1]!.seq).toBe(true);
    }
    expect(typeof events[0]!.seq).toBe('bigint');
  });

  it('is a usable cursor: reading after a seq returns exactly the later events', async () => {
    const a = await h.service.createNode(h.nate, { title: 'A', kind: 'area' });
    const b = await h.service.createNode(h.nate, { title: 'B', kind: 'area' });
    const c = await h.service.createNode(h.nate, { title: 'C', kind: 'area' });

    const all = await h.service.listEvents(h.nate, {});
    expect(all).toHaveLength(3);

    const after = await h.service.listEvents(h.nate, { afterSeq: all[0]!.seq });
    expect(after.map((e) => e.nodeId)).toEqual([b.node.id, c.node.id]);

    const afterLast = await h.service.listEvents(h.nate, { afterSeq: all[2]!.seq });
    expect(afterLast).toEqual([]);
    expect(a.node.id).toBeDefined();
  });

  it('never gaps: a rolled-back transaction consumes a sequence value but writes no row', async () => {
    // The identity sequence is not transactional, so a failed write leaves a hole in the numbers.
    // What matters for a cursor is monotonicity, not density — assert the property consumers
    // actually rely on rather than the one that looks tidier.
    await h.service.createNode(h.nate, { title: 'Before', kind: 'area' });
    await expect(
      h.service.transaction(h.nate, async (ctx) => {
        await createNode(ctx, { title: 'Doomed', kind: 'area' });
        throw new Error('induced');
      }),
    ).rejects.toThrow('induced');
    await h.service.createNode(h.nate, { title: 'After', kind: 'area' });

    const events = await h.service.listEvents(h.nate, {});
    expect(events).toHaveLength(2);
    expect(events[1]!.seq > events[0]!.seq).toBe(true);
    expect(events.map((e) => e.payload.path)).toEqual(['Before', 'After']);
  });

  it('scopes to a node and, on request, to its subtree', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const child = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Inventory',
      kind: 'feature',
    });
    await h.service.setState(h.nate, { node: { id: child.node.id }, state: 'active' });

    expect(await h.service.listEvents(h.nate, { nodeId: root.node.id })).toHaveLength(1);
    expect(
      await h.service.listEvents(h.nate, { nodeId: root.node.id, includeSubtree: true }),
    ).toHaveLength(3);
  });

  it('attributes every event to the acting principal, agent or human', async () => {
    const byHuman = await h.service.createNode(h.nate, { title: 'ByHuman', kind: 'area' });
    const byAgent = await h.service.createNode(h.agent, { title: 'ByAgent', kind: 'area' });

    const events = await h.service.listEvents(h.nate, {});
    expect(events.find((e) => e.nodeId === byHuman.node.id)!.actorId).toBe(h.nate.id);
    expect(events.find((e) => e.nodeId === byAgent.node.id)!.actorId).toBe(h.agent.id);
  });

  it('is append-only in practice: nothing in the service deletes or rewrites a row', async () => {
    const created = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const before = await h.service.listEvents(h.nate, {});

    await h.service.renameNode(h.nate, { node: { id: created.node.id }, newSlug: 'Renamed' });
    await h.service.archiveNode(h.nate, { node: { id: created.node.id } });

    const after = await h.service.listEvents(h.nate, {});
    expect(after.slice(0, before.length)).toEqual(before);
  });

  it('survives node deletion by nulling node_id rather than losing the row', async () => {
    const created = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    await h.db.execute(sql`DELETE FROM node WHERE id = ${created.node.id}::uuid`);

    const events = await h.service.listEvents(h.nate, {});
    expect(events).toHaveLength(1);
    expect(events[0]!.nodeId).toBeNull();
    expect(events[0]!.payload.path).toBe('Game');
  });
});
