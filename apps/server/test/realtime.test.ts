import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Event } from '@lattice/schema';
import type { Subscription, WebSocketLike } from '@lattice/sdk';
import { createApiHarness, type ApiHarness } from './helpers/harness.js';

/**
 * Realtime.
 *
 * These are the tests the design doc's workstream-4 done-condition asks for: events reach a
 * subscriber without polling, and a client that disconnects and reconnects replays what it
 * missed by `seq`. Everything here goes through the real `LISTEN/NOTIFY` path — the trigger
 * added in migration 0003 fires inside the writing transaction, and Postgres delivers on commit.
 */
describe('realtime', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await createApiHarness();
  });
  afterAll(async () => {
    await h.close();
  });
  beforeEach(async () => {
    await h.reset();
  });

  /** Wait for a condition, or fail with what was actually collected. */
  async function until<T>(
    describeIt: string,
    getValue: () => T,
    predicate: (value: T) => boolean,
    timeoutMs = 5000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = getValue();
      if (predicate(value)) return value;
      if (Date.now() > deadline) {
        throw new Error(
          `timed out waiting for ${describeIt}; last value: ${JSON.stringify(
            value,
            (_key, item: unknown) => (typeof item === 'bigint' ? item.toString() : item),
          )}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  function collect(subscriptionOptions: Parameters<typeof h.client.subscribe>[0]): {
    events: Event[];
    errors: unknown[];
    subscription: Subscription;
  } {
    const events: Event[] = [];
    const errors: unknown[] = [];
    const subscription = h.client.subscribe({
      ...subscriptionOptions,
      onEvent: (event) => {
        events.push(event);
        subscriptionOptions.onEvent(event);
      },
      onError: (error) => errors.push(error),
    });
    return { events, errors, subscription };
  }

  it('delivers live events to an all-scope subscriber, in seq order', async () => {
    const seen: Event[] = [];
    const { subscription } = collect({ onEvent: (event) => seen.push(event) });
    try {
      await subscription.ready();

      await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
      await h.client.nodes.create({ title: 'Tech', slug: 'Tech', kind: 'area' });

      await until(
        'two events',
        () => seen,
        (events) => events.length === 2,
      );
      expect(seen.map((event) => event.kind)).toEqual(['node.created', 'node.created']);
      expect(seen[0]!.seq).toBeLessThan(seen[1]!.seq);
      // The socket carries the same shape `GET /events` does, decoded the same way.
      expect(seen[0]!.at).toBeInstanceOf(Date);
      expect(typeof seen[0]!.seq).toBe('bigint');
      expect(subscription.lastSeq).toBe(seen[1]!.seq);
    } finally {
      subscription.close();
    }
  });

  it('delivers a subtree move as ordered events to a subtree subscriber', async () => {
    // Two roots. Inventory starts under Game with two descendants, then moves to Systems.
    const game = await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
    await h.client.nodes.create({ title: 'Systems', slug: 'Systems', kind: 'area' });
    const inventory = await h.client.nodes.create({
      parent: { id: game.node.id },
      title: 'Inventory',
      slug: 'Inventory',
      kind: 'feature',
    });

    const seen: Event[] = [];
    const { subscription } = collect({
      scope: { mode: 'subtree', path: 'Systems' },
      onEvent: (event) => seen.push(event),
    });

    try {
      await subscription.ready();

      const ui = await h.client.nodes.create({
        parent: { id: inventory.node.id },
        title: 'UI',
        slug: 'UI',
        kind: 'task',
      });
      const grid = await h.client.nodes.create({
        parent: { id: ui.node.id },
        title: 'Grid',
        slug: 'Grid',
        kind: 'task',
      });

      const moved = await h.client.nodes.move(inventory.node.id, {
        newParent: { path: 'Systems' },
      });
      expect(moved.rewritten).toBe(3);

      // The two creates happened while the subtree was still under Game, so they are not in
      // scope. The move is: the node's path at notify time is Systems.Inventory.
      await until(
        'the move event',
        () => seen,
        (events) => events.length >= 1,
      );
      await h.client.nodes.patch(grid.node.id, { state: 'active' });
      await until(
        'the state change',
        () => seen,
        (events) => events.length >= 2,
      );

      expect(seen.map((event) => event.kind)).toEqual(['node.moved', 'state.changed']);
      expect(seen[0]!.payload).toMatchObject({
        from_path: 'Game.Inventory',
        to_path: 'Systems.Inventory',
        reparented: true,
        descendants_rewritten: 2,
      });
      // Strictly ascending, which is the ordering guarantee clients resume on.
      for (let i = 1; i < seen.length; i++) {
        expect(seen[i]!.seq).toBeGreaterThan(seen[i - 1]!.seq);
      }

      // And the same events, in the same order, are available over HTTP by seq — which is what
      // makes a dropped socket recoverable rather than a data-loss event.
      const page = await h.client.events.list({ afterSeq: seen[0]!.seq - 1n });
      expect(page.events.slice(0, 2).map((event) => event.seq)).toEqual([
        seen[0]!.seq,
        seen[1]!.seq,
      ]);
    } finally {
      subscription.close();
    }
  });

  it('scopes a node subscription to that node alone', async () => {
    const game = await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
    const seen: Event[] = [];
    const { subscription } = collect({
      scope: { mode: 'node', nodeId: game.node.id },
      onEvent: (event) => seen.push(event),
    });

    try {
      await subscription.ready();
      await h.client.nodes.create({ title: 'Tech', slug: 'Tech', kind: 'area' });
      await h.client.nodes.patch(game.node.id, { title: 'The Game' });

      await until(
        'the patch event',
        () => seen,
        (events) => events.length >= 1,
      );
      // Deliberately give the out-of-scope event time to arrive if the filter were broken.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(seen).toHaveLength(1);
      expect(seen[0]!.kind).toBe('node.updated');
      expect(seen[0]!.nodeId).toBe(game.node.id);
    } finally {
      subscription.close();
    }
  });

  it('replays from afterSeq before streaming live', async () => {
    const game = await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
    await h.client.nodes.create({ title: 'Tech', slug: 'Tech', kind: 'area' });

    const seen: Event[] = [];
    const { subscription } = collect({ afterSeq: 0n, onEvent: (event) => seen.push(event) });

    try {
      await subscription.ready();
      await until(
        'the replayed history',
        () => seen,
        (events) => events.length === 2,
      );

      await h.client.nodes.patch(game.node.id, { title: 'Renamed' });
      await until(
        'the live event',
        () => seen,
        (events) => events.length === 3,
      );

      expect(seen.map((event) => event.kind)).toEqual([
        'node.created',
        'node.created',
        'node.updated',
      ]);
      for (let i = 1; i < seen.length; i++) {
        expect(seen[i]!.seq).toBeGreaterThan(seen[i - 1]!.seq);
      }
    } finally {
      subscription.close();
    }
  });

  it('catches up by seq after the socket drops, delivering each event exactly once', async () => {
    const seen: Event[] = [];
    let socket: WebSocketLike | null = null;

    const subscription = h.client.subscribe({
      onEvent: (event) => seen.push(event),
      webSocket: (url) => {
        const Impl = (globalThis as { WebSocket: new (url: string) => WebSocketLike }).WebSocket;
        socket = new Impl(url);
        return socket;
      },
    });

    try {
      await subscription.ready();
      await h.client.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
      await until(
        'the first event',
        () => seen,
        (events) => events.length === 1,
      );

      // Drop the connection out from under the client, then write while it is down.
      // 1000 rather than 1006: the browser API refuses application-invalid codes, and what
      // matters is that the socket goes away underneath a client that did not ask it to.
      (socket as unknown as WebSocketLike).close();
      await h.client.nodes.create({ title: 'Tech', slug: 'Tech', kind: 'area' });
      await h.client.nodes.create({ title: 'Ops', slug: 'Ops', kind: 'area' });

      await until(
        'the missed events',
        () => seen,
        (events) => events.length === 3,
        10_000,
      );

      const seqs = seen.map((event) => event.seq);
      expect(new Set(seqs).size).toBe(3);
      for (let i = 1; i < seqs.length; i++) {
        expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
      }
      expect(seen.map((event) => event.payload['slug'])).toEqual(['Game', 'Tech', 'Ops']);
    } finally {
      subscription.close();
    }
  });

  it('refuses an unauthenticated socket with close code 4401', async () => {
    const unauthenticated = h.anonymous.subscribe({ onEvent: () => undefined });
    await expect(unauthenticated.ready()).rejects.toThrow();
    expect(unauthenticated.status).toBe('unauthenticated');
    unauthenticated.close();
  });

  it('keeps the notify payload well inside the 8000-byte limit by sending an envelope only', async () => {
    // A payload far larger than a NOTIFY can carry. If the trigger sent the event body this
    // write would fail outright; because it sends an envelope, it does not.
    const bulky = { blob: 'x'.repeat(20_000) };
    const seen: Event[] = [];
    const { subscription } = collect({ onEvent: (event) => seen.push(event) });

    try {
      await subscription.ready();
      const created = await h.client.nodes.create({
        title: 'Big',
        slug: 'Big',
        kind: 'area',
        ext: bulky,
      });
      await h.client.nodes.patch(created.node.id, { ext: { blob: 'y'.repeat(20_000) } });

      await until(
        'both events',
        () => seen,
        (events) => events.length === 2,
      );
      // The hydrated event carries the full payload, which never travelled through NOTIFY.
      const updated = seen[1]!;
      expect(updated.kind).toBe('node.updated');
      expect(JSON.stringify(updated.payload).length).toBeGreaterThan(20_000);
    } finally {
      subscription.close();
    }
  });
});
