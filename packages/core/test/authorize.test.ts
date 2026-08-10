import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Principal } from '@lattice/schema';
import { LatticeService } from '../src/service.js';
import { allowAllAuthenticated, type Action, type Authorizer } from '../src/authorize.js';
import { ForbiddenError } from '../src/errors.js';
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

describe('the permission seam', () => {
  it('allows read and write to any authenticated principal, human or agent', () => {
    for (const action of ['read', 'write', 'post', 'assign', 'admin'] as Action[]) {
      expect(allowAllAuthenticated(h.nate, action, null).allowed).toBe(true);
      expect(allowAllAuthenticated(h.agent, action, null).allowed).toBe(true);
    }
  });

  it('denies a disabled principal', () => {
    const disabled: Principal = { ...h.nate, disabledAt: new Date() };
    const decision = allowAllAuthenticated(disabled, 'read', null);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('disabled');
  });

  it('always states a reason, for allows as well as denials', () => {
    expect(allowAllAuthenticated(h.nate, 'write', null).reason.length).toBeGreaterThan(0);
  });

  it('is consulted by every read and every write, so a stricter policy takes effect everywhere', async () => {
    // The point of the seam is that there is exactly one place to change. This asserts that
    // swapping the implementation reaches every operation, which is the property that will be
    // load-bearing the day a real model is written.
    const seen: Array<{ action: Action; nodeId: string | null }> = [];
    const denyAll: Authorizer = (_principal, action, node) => {
      seen.push({ action, nodeId: node?.id ?? null });
      return { allowed: false, reason: 'test policy denies everything' };
    };

    const strict = new LatticeService({ db: h.db, authorizer: denyAll });
    const permissive = new LatticeService({ db: h.db });
    const node = await permissive.createNode(h.nate, { title: 'Game', kind: 'area' });

    const attempts: Array<[string, () => Promise<unknown>]> = [
      ['getNode', () => strict.getNode(h.nate, { id: node.node.id })],
      ['listChildren', () => strict.listChildren(h.nate, { id: node.node.id })],
      ['listRoots', () => strict.listRoots(h.nate)],
      ['getSubtree', () => strict.getSubtree(h.nate, { id: node.node.id })],
      ['createNode', () => strict.createNode(h.nate, { title: 'Nope', kind: 'area' })],
      ['moveNode', () => strict.moveNode(h.nate, { node: { id: node.node.id }, newSlug: 'Nope' })],
      [
        'renameNode',
        () => strict.renameNode(h.nate, { node: { id: node.node.id }, title: 'Nope' }),
      ],
      ['archiveNode', () => strict.archiveNode(h.nate, { node: { id: node.node.id } })],
      ['setState', () => strict.setState(h.nate, { node: { id: node.node.id }, state: 'active' })],
      [
        'setFacet',
        () => strict.setFacet(h.nate, { node: { id: node.node.id }, key: 'k', value: 'v' }),
      ],
      [
        'removeFacet',
        () => strict.removeFacet(h.nate, { node: { id: node.node.id }, key: 'k', value: 'v' }),
      ],
      ['listFacets', () => strict.listFacets(h.nate, { id: node.node.id })],
      [
        'createEdge',
        () =>
          strict.createEdge(h.nate, {
            kind: 'relates-to',
            src: { id: node.node.id },
            dst: { id: node.node.id },
          }),
      ],
      ['listEdges', () => strict.listEdges(h.nate, { id: node.node.id })],
      ['listEvents', () => strict.listEvents(h.nate)],
      ['getWorkflowByKey', () => strict.getWorkflowByKey(h.nate, 'basic')],
    ];

    for (const [name, attempt] of attempts) {
      await expect(attempt(), `${name} should consult the authorizer`).rejects.toBeInstanceOf(
        ForbiddenError,
      );
    }
    expect(seen.length).toBe(attempts.length);

    // A denied write leaves nothing behind.
    const nodes = await h.db.execute<{ count: string }>(sql`SELECT count(*) AS count FROM node`);
    expect(Number(nodes.rows[0]!.count)).toBe(1);
  });

  it('carries the node into the decision, so a future path-scoped policy has what it needs', async () => {
    const subjects: Array<string | null> = [];
    const recording: Authorizer = (_p, _a, node) => {
      subjects.push(node?.path ?? null);
      return { allowed: true, reason: 'recording' };
    };
    const service = new LatticeService({ db: h.db, authorizer: recording });

    const root = await service.createNode(h.nate, { title: 'Game', kind: 'area' });
    await service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Inventory',
      kind: 'feature',
    });

    // Creating a root is checked against `null` (the whole tree); creating a child is checked
    // against the parent, which is the node a prefix scope would be compared to.
    expect(subjects).toEqual([null, 'Game']);
  });
});
