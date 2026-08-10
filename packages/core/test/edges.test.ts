import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConflictError, CycleError, ValidationError } from '../src/errors.js';
import { createHarness, type Harness } from './helpers/harness.js';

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

async function makeNodes(slugs: string[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const slug of slugs) {
    const created = await h.service.createNode(h.nate, { title: slug, slug, kind: 'task' });
    ids.set(slug, created.node.id);
  }
  return ids;
}

describe('createEdge', () => {
  it('creates a typed edge and emits edge.created against the destination', async () => {
    const ids = await makeNodes(['A', 'B']);
    const { edge } = await h.service.createEdge(h.nate, {
      kind: 'blocks',
      src: { path: 'A' },
      dst: { path: 'B' },
      note: 'needs the importer first',
    });

    expect(edge.kind).toBe('blocks');
    expect(edge.srcId).toBe(ids.get('A'));
    expect(edge.dstId).toBe(ids.get('B'));
    expect(edge.note).toBe('needs the importer first');

    // The blocked node is the one whose watchers need to know.
    const events = await h.service.listEvents(h.nate, { nodeId: ids.get('B') });
    const created = events.filter((e) => e.kind === 'edge.created');
    expect(created).toHaveLength(1);
    expect(created[0]!.payload).toMatchObject({ src_path: 'A', dst_path: 'B', kind: 'blocks' });
  });

  it('rejects a self edge', async () => {
    await makeNodes(['A']);
    await expect(
      h.service.createEdge(h.nate, { kind: 'relates-to', src: { path: 'A' }, dst: { path: 'A' } }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects a duplicate edge of the same kind', async () => {
    await makeNodes(['A', 'B']);
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'A' }, dst: { path: 'B' } });
    await expect(
      h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'A' }, dst: { path: 'B' } }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('allows the same pair under different edge kinds', async () => {
    await makeNodes(['A', 'B']);
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'A' }, dst: { path: 'B' } });
    await h.service.createEdge(h.nate, {
      kind: 'relates-to',
      src: { path: 'A' },
      dst: { path: 'B' },
    });
    expect(await h.service.listEdges(h.nate, { path: 'A' })).toHaveLength(2);
  });
});

describe('blocks must stay acyclic', () => {
  it('rejects a direct two-node cycle', async () => {
    await makeNodes(['A', 'B']);
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'A' }, dst: { path: 'B' } });

    await expect(
      h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'B' }, dst: { path: 'A' } }),
    ).rejects.toBeInstanceOf(CycleError);
  });

  it('rejects a long cycle and names the chain that would close it', async () => {
    await makeNodes(['A', 'B', 'C', 'D', 'E']);
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'A' }, dst: { path: 'B' } });
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'B' }, dst: { path: 'C' } });
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'C' }, dst: { path: 'D' } });
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'D' }, dst: { path: 'E' } });

    let caught: unknown;
    try {
      await h.service.createEdge(h.nate, {
        kind: 'blocks',
        src: { path: 'E' },
        dst: { path: 'A' },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CycleError);
    expect((caught as CycleError).details.cycle).toEqual(['A', 'B', 'C', 'D', 'E', 'E']);
    expect((caught as CycleError).message).toContain('A -> B -> C -> D -> E');

    const edges = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM edge WHERE kind = 'blocks'`,
    );
    expect(Number(edges.rows[0]!.count)).toBe(4);
  });

  it('rejects a cycle at the database level, not only in the service', async () => {
    // The service check produces the readable message; the trigger is what makes the invariant
    // hold for writes that never pass through this package.
    const ids = await makeNodes(['A', 'B']);
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'A' }, dst: { path: 'B' } });

    await expect(
      h.pool.query('INSERT INTO edge (kind, src_id, dst_id) VALUES ($1, $2, $3)', [
        'blocks',
        ids.get('B'),
        ids.get('A'),
      ]),
    ).rejects.toThrow(/would create a cycle/);
  });

  it('allows a diamond, which is not a cycle', async () => {
    await makeNodes(['A', 'B', 'C', 'D']);
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'A' }, dst: { path: 'B' } });
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'A' }, dst: { path: 'C' } });
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'B' }, dst: { path: 'D' } });
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'C' }, dst: { path: 'D' } });

    const edges = await h.db.execute<{ count: string }>(sql`SELECT count(*) AS count FROM edge`);
    expect(Number(edges.rows[0]!.count)).toBe(4);
  });

  it('lets every other edge kind cycle freely', async () => {
    await makeNodes(['A', 'B', 'C']);
    for (const kind of ['relates-to', 'references', 'duplicates'] as const) {
      await h.service.createEdge(h.nate, { kind, src: { path: 'A' }, dst: { path: 'B' } });
      await h.service.createEdge(h.nate, { kind, src: { path: 'B' }, dst: { path: 'C' } });
      await h.service.createEdge(h.nate, { kind, src: { path: 'C' }, dst: { path: 'A' } });
    }
    const edges = await h.db.execute<{ count: string }>(sql`SELECT count(*) AS count FROM edge`);
    expect(Number(edges.rows[0]!.count)).toBe(9);
  });
});

describe('listEdges', () => {
  it('filters by direction and by kind', async () => {
    const ids = await makeNodes(['A', 'B', 'C']);
    await h.service.createEdge(h.nate, { kind: 'blocks', src: { path: 'A' }, dst: { path: 'B' } });
    await h.service.createEdge(h.nate, {
      kind: 'relates-to',
      src: { path: 'C' },
      dst: { path: 'B' },
    });

    expect(
      await h.service.listEdges(h.nate, { id: ids.get('B')! }, { direction: 'in' }),
    ).toHaveLength(2);
    expect(
      await h.service.listEdges(h.nate, { id: ids.get('B')! }, { direction: 'out' }),
    ).toHaveLength(0);
    expect(
      await h.service.listEdges(h.nate, { id: ids.get('B')! }, { direction: 'in', kind: 'blocks' }),
    ).toHaveLength(1);
  });
});
