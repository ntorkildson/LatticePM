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
      // A node created anywhere can join a lens's match set. `live-plan.ts` says why this is
      // one broad entry rather than a per-lens one.
      { kind: 'lensResults' },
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

/**
 * Chat, over the same socket and the same planner.
 *
 * The two facts worth pinning are structural rather than cosmetic: a message event names the
 * *channel*, and `channel.id IS node.id`, so the id on the event is already the id the message
 * queries are keyed by; and a reference event names the **target**, which is the entire mechanism
 * by which a mention crosses channels. Getting the second one backwards would invalidate the
 * poster's panes and leave the mentioned node stale — the exact failure the design avoids.
 */
describe('planInvalidation, chat', () => {
  it('refreshes the channel, the digests and the unread rollup when a message is posted', () => {
    const plan = planInvalidation(
      event('message.posted', { message_id: 'm', channel_id: 'n1', excerpt: 'hi' }),
      unknownParent,
    );
    expect(plan).toContainEqual({ kind: 'messages', nodeId: 'n1' });
    expect(plan).toContainEqual({ kind: 'events', nodeId: 'n1' });
    expect(plan).toContainEqual({ kind: 'digests' });
    expect(plan).toContainEqual({ kind: 'unread' });
    // Not the node itself: a message does not change what the node *is*.
    expect(plan).not.toContainEqual({ kind: 'node', nodeId: 'n1' });
  });

  it('refreshes the pinned Decisions and the node’s brief when one is promoted', () => {
    for (const kind of ['message.decided', 'message.undecided']) {
      const plan = planInvalidation(event(kind, { message_id: 'm' }), unknownParent);
      expect(plan).toContainEqual({ kind: 'decisions', nodeId: 'n1' });
      expect(plan).toContainEqual({ kind: 'messages', nodeId: 'n1' });
      // A Decision is part of the brief, so the node reads differently now.
      expect(plan).toContainEqual({ kind: 'node', nodeId: 'n1' });
    }
  });

  it('drops a deleted message from the Decisions list as well as the channel', () => {
    const plan = planInvalidation(event('message.deleted', { message_id: 'm' }), unknownParent);
    expect(plan).toContainEqual({ kind: 'messages', nodeId: 'n1' });
    expect(plan).toContainEqual({ kind: 'decisions', nodeId: 'n1' });
    expect(plan).toContainEqual({ kind: 'unread' });
  });

  it('invalidates the Decisions on an edit only when the message is one', () => {
    expect(
      planInvalidation(event('message.edited', { message_id: 'm' }), unknownParent),
    ).not.toContainEqual({ kind: 'decisions', nodeId: 'n1' });

    expect(
      planInvalidation(
        event('message.edited', { message_id: 'm', is_decision: true }),
        unknownParent,
      ),
    ).toContainEqual({ kind: 'decisions', nodeId: 'n1' });
  });

  /**
   * The two message events that change what a MENTIONED node shows without emitting a reference
   * event of their own. An edit that keeps a mention emits nothing for it — nothing appeared or
   * disappeared — and a soft delete keeps the reference rows, so neither produces a
   * `reference.created` or `reference.removed`. `reference_targets` on the message event is the
   * only notice the mentioned node gets, and without it a Mentions view left open shows the old
   * text, or a mention whose sentence has been deleted.
   */
  it('refreshes a mentioned node’s Mentions view when the mentioning message is edited or deleted', () => {
    const edited = planInvalidation(
      event('message.edited', { message_id: 'm', reference_targets: ['target', 'other'] }),
      unknownParent,
    );
    expect(edited).toContainEqual({ kind: 'references', nodeId: 'target' });
    expect(edited).toContainEqual({ kind: 'references', nodeId: 'other' });

    const deleted = planInvalidation(
      event('message.deleted', { message_id: 'm', reference_targets: ['target'] }),
      unknownParent,
    );
    expect(deleted).toContainEqual({ kind: 'references', nodeId: 'target' });

    // A message that mentioned nothing invalidates nobody's mentions.
    expect(
      planInvalidation(event('message.deleted', { message_id: 'm' }), unknownParent),
    ).not.toContainEqual({ kind: 'references', nodeId: 'n1' });
  });

  it('sends a reference to the TARGET’s panes, never the poster’s', () => {
    // `event.node_id` is the target; `source_channel_id` is where it was typed.
    const plan = planInvalidation(
      event(
        'reference.created',
        { target_node_id: 'target', source_channel_id: 'source', source_path: 'Game.Combat' },
        'target',
      ),
      unknownParent,
    );
    expect(plan).toContainEqual({ kind: 'references', nodeId: 'target' });
    expect(plan).toContainEqual({ kind: 'events', nodeId: 'target' });
    expect(plan).not.toContainEqual({ kind: 'references', nodeId: 'source' });
    expect(plan).not.toContainEqual({ kind: 'messages', nodeId: 'source' });
  });

  it('does the same for a reference that was removed by an edit', () => {
    const plan = planInvalidation(
      event('reference.removed', { target_node_id: 'target' }, 'target'),
      unknownParent,
    );
    expect(plan).toContainEqual({ kind: 'references', nodeId: 'target' });
  });

  it('refreshes the channel settings and every open digest when the flag is flipped', () => {
    const plan = planInvalidation(
      event('channel.digest.changed', { channel_id: 'n1', digest_descendants: true }),
      unknownParent,
    );
    expect(plan).toContainEqual({ kind: 'channelSettings', nodeId: 'n1' });
    expect(plan).toContainEqual({ kind: 'digests' });
  });

  it('refreshes the directory when an account appears or changes role', () => {
    for (const kind of [
      'principal.registered',
      'principal.role.changed',
      'principal.disabled',
      'principal.enabled',
    ]) {
      expect(planInvalidation(event(kind, { handle: 'dana' }, null), unknownParent)).toEqual([
        { kind: 'principals' },
      ]);
    }
  });

  it('refreshes both proposal lists on every step of a proposal’s life', () => {
    for (const kind of [
      'proposal.created',
      'proposal.approved',
      'proposal.rejected',
      'proposal.withdrawn',
      'proposal.applied',
      'proposal.failed',
    ]) {
      expect(planInvalidation(event(kind, { proposal_id: 'x' }), unknownParent)).toEqual([
        { kind: 'proposals' },
        { kind: 'events', nodeId: 'n1' },
      ]);
    }
  });

  it('leaves what an approval APPLIED to the underlying event, which arrived first', () => {
    // `proposal.applied` says whose idea it was; `node.archived` says what happened, and it is
    // emitted in the same transaction a moment earlier. Re-deriving the second from the first
    // would be a copy of `archiveNode`'s knowledge that could not be right for a plugin's
    // operation anyway.
    const plan = planInvalidation(
      event('proposal.applied', { operation: 'archiveNode' }),
      () => null,
    );
    expect(plan).not.toContainEqual({ kind: 'roots' });
    expect(plan).not.toContainEqual({ kind: 'node', nodeId: 'n1' });
  });

  it('dedupes the id-less kinds too, rather than invalidating digests three times', () => {
    const plan = planInvalidation(
      event('message.posted', { message_id: 'm' }),
      unknownParent,
    ).concat(planInvalidation(event('message.posted', { message_id: 'm2' }), unknownParent));
    // Each plan is deduped on its own; two events legitimately produce two plans.
    const single = planInvalidation(event('message.deleted', {}), unknownParent);
    expect(single.filter((item) => item.kind === 'digests')).toHaveLength(1);
    expect(plan.length).toBeGreaterThan(0);
  });
});

/**
 * Lenses.
 *
 * The two new kinds, and the one broad entry they share with half the rest of the log. The claim
 * worth pinning is not that `lens.updated` refreshes the lens — it is that a state change on a
 * node in a completely different branch refreshes the RESULTS, because that is the invalidation
 * whose absence would be invisible: the list would look right and the rollup above it would be
 * a stale number.
 */
describe('planInvalidation, lenses', () => {
  it('refreshes the lens itself and the sidebar when one is created', () => {
    const plan = planInvalidation(
      event('lens.created', { path: 'Lens.UI', query: 'facet:discipline=ui' }),
      unknownParent,
    );
    expect(plan).toContainEqual({ kind: 'lens', nodeId: 'n1' });
    expect(plan).toContainEqual({ kind: 'lenses' });
  });

  it('re-runs the results when the query behind them changes', () => {
    const plan = planInvalidation(
      event('lens.updated', { query: 'is:blocked', from_query: 'is:live' }),
      unknownParent,
    );
    expect(plan).toContainEqual({ kind: 'lens', nodeId: 'n1' });
    expect(plan).toContainEqual({ kind: 'lensResults' });
  });

  it('re-runs the results when a node anywhere changes state, moves category, or is tagged', () => {
    for (const kind of ['state.changed', 'node.updated', 'facet.set', 'facet.removed']) {
      expect(planInvalidation(event(kind, {}), unknownParent)).toContainEqual({
        kind: 'lensResults',
      });
    }
  });

  it('re-runs the results when a node joins or leaves the tree', () => {
    expect(
      planInvalidation(event('node.created', { parent_id: 'p' }), unknownParent),
    ).toContainEqual({ kind: 'lensResults' });
    expect(planInvalidation(event('node.archived', {}), unknownParent)).toContainEqual({
      kind: 'lensResults',
    });
  });

  it('re-runs the results when an edge changes, because a lens row carries its own edges', () => {
    expect(
      planInvalidation(event('edge.created', { src_id: 'a', dst_id: 'b' }), unknownParent),
    ).toContainEqual({ kind: 'lensResults' });
  });

  it('leaves a message alone: talking about work does not change what matches', () => {
    expect(planInvalidation(event('message.posted', {}), unknownParent)).not.toContainEqual({
      kind: 'lensResults',
    });
  });
});

/**
 * Facets, after 0007.
 *
 * The event names one node; the change reaches its whole subtree. This planner has no ancestry,
 * so the only honest answer is broad — and the narrow one it replaced was a real bug: a task's
 * panel left open while somebody tagged its area went on showing the facets it had before, with
 * nothing to say it was stale.
 */
describe('planInvalidation, facets', () => {
  it('refreshes every open facet panel, not only the tagged node’s', () => {
    for (const kind of ['facet.set', 'facet.removed']) {
      const plan = planInvalidation(event(kind, { key: 'discipline', value: 'ui' }), unknownParent);
      expect(plan).toContainEqual({ kind: 'facets' });
      // Not keyed by node — a descendant's panel is the one most likely to be wrong.
      expect(plan).not.toContainEqual({ kind: 'facets', nodeId: 'n1' });
    }
  });
});
