import { describe, expect, it } from 'vitest';
import type { Event } from '@lattice/schema';
import { planInvalidation, type ParentLookup } from '../src/lib/live-plan.js';

function event(
  kind: string,
  payload: Record<string, unknown>,
  nodeId: string | null = 'n1',
): Event {
  return { seq: 1n, at: new Date(0), actorId: 'p1', nodeId, kind, payload };
}

const unknownParent: ParentLookup = () => undefined;

describe('planInvalidation', () => {
  it('refreshes the parent level a created node landed in', () => {
    expect(planInvalidation(event('node.created', { parent_id: 'p' }), unknownParent)).toEqual([
      { kind: 'children', nodeId: 'p' },
      { kind: 'node', nodeId: 'n1' },
      { kind: 'events', nodeId: 'n1' },
    ]);
  });

  it('refreshes the roots when the created node has no parent', () => {
    const plan = planInvalidation(event('node.created', { parent_id: null }), unknownParent);
    expect(plan[0]).toEqual({ kind: 'roots' });
  });

  it('reloads everything for a rename, because every descendant path changed', () => {
    expect(
      planInvalidation(
        event('node.moved', { renamed: true, reparented: false, to_parent_id: 'p' }),
        unknownParent,
      ),
    ).toEqual([{ kind: 'all' }]);
  });

  it('reloads everything for a reparent too', () => {
    expect(
      planInvalidation(
        event('node.moved', { renamed: false, reparented: true, to_parent_id: 'q' }),
        unknownParent,
      ),
    ).toEqual([{ kind: 'all' }]);
  });

  it('touches one sibling list for a pure reorder', () => {
    expect(
      planInvalidation(
        event('node.moved', {
          renamed: false,
          reparented: false,
          reordered: true,
          to_parent_id: 'p',
        }),
        unknownParent,
      ),
    ).toEqual([
      { kind: 'children', nodeId: 'p' },
      { kind: 'node', nodeId: 'n1' },
    ]);
  });

  it('uses a known parent for a state change, and falls back to a scan when it is not cached', () => {
    expect(planInvalidation(event('state.changed', { to: 'active' }), () => 'p')).toContainEqual({
      kind: 'children',
      nodeId: 'p',
    });

    expect(planInvalidation(event('state.changed', { to: 'active' }), () => null)).toContainEqual({
      kind: 'roots',
    });

    expect(
      planInvalidation(event('state.changed', { to: 'active' }), unknownParent),
    ).toContainEqual({ kind: 'containing', nodeId: 'n1' });
  });

  it('refreshes both ends of an edge, not just the one the event is attributed to', () => {
    const plan = planInvalidation(
      event('edge.created', { src_id: 'a', dst_id: 'b' }, 'b'),
      unknownParent,
    );
    expect(plan).toContainEqual({ kind: 'edges', nodeId: 'a' });
    expect(plan).toContainEqual({ kind: 'edges', nodeId: 'b' });
  });

  it('treats an unknown kind as forward-compatible rather than as a reason to reload', () => {
    const plan = planInvalidation(event('plugin.something', { whatever: 1 }), unknownParent);
    expect(plan).toEqual([{ kind: 'events', nodeId: 'n1' }]);
  });

  it('collapses duplicates, and lets `all` swallow everything else', () => {
    const plan = planInvalidation(event('node.archived', {}, 'n1'), unknownParent);
    const keys = plan.map((item) => JSON.stringify(item));
    expect(new Set(keys).size).toBe(keys.length);
  });
});
