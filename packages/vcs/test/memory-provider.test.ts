import type { VcsCursor, VcsEvent } from '@lattice/schema';
import { describe, expect, it } from 'vitest';
import { CursorExpiredError } from '../src/errors.js';
import { MemoryVcsProvider } from '../src/providers/memory.js';

/** Drain a subscription until `count` events have arrived, then stop. */
async function take(
  stream: AsyncIterable<VcsEvent>,
  count: number,
  controller?: AbortController,
): Promise<VcsEvent[]> {
  const events: VcsEvent[] = [];
  if (count === 0) return events;
  for await (const event of stream) {
    events.push(event);
    if (events.length >= count) break;
  }
  controller?.abort();
  return events;
}

function changeIds(events: VcsEvent[]): string[] {
  return events.flatMap((event) => (event.kind === 'change' ? [event.change.id] : []));
}

describe('MemoryVcsProvider — basics', () => {
  it('declares itself honestly', () => {
    const capabilities = new MemoryVcsProvider().capabilities();
    expect(capabilities.kind).toBe('memory');
    expect(capabilities.transport).toBe('stream');
    expect(capabilities.resume).toBe('exact');
  });

  it('stores and fetches a change by its opaque id', async () => {
    const provider = new MemoryVcsProvider({
      changes: [{ id: 'c1', message: 'first', changedPaths: ['Source/Item.cpp'] }],
    });

    const change = await provider.getChange('c1');
    expect(change?.message).toBe('first');
    expect(change?.changedPaths).toEqual(['Source/Item.cpp']);
    expect(await provider.getChange('nope')).toBeNull();
  });

  it('resolves changed paths in a second call', async () => {
    const provider = new MemoryVcsProvider({
      changes: [{ id: 'c1', changedPaths: ['a.png', 'b.png'] }],
    });
    expect(await provider.resolveChangedPaths('c1')).toEqual({
      changeId: 'c1',
      paths: ['a.png', 'b.png'],
      complete: true,
      nextCursor: null,
    });
  });

  it('reports health, and reports closure as unavailable', async () => {
    const provider = new MemoryVcsProvider({ changes: [{ id: 'c1' }] });
    expect((await provider.healthCheck()).status).toBe('ok');
    provider.close();
    expect((await provider.healthCheck()).status).toBe('unavailable');
  });
});

describe('MemoryVcsProvider — cursor resume', () => {
  it('replays the whole log when no cursor is given', async () => {
    const provider = new MemoryVcsProvider({
      changes: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }],
    });
    provider.close();

    const events = await take(provider.subscribe(), 3);
    expect(changeIds(events)).toEqual(['c1', 'c2', 'c3']);
  });

  it('resumes strictly after the cursor, with no gap and no repeat', async () => {
    const provider = new MemoryVcsProvider({
      changes: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }],
    });
    provider.close();

    const first = await take(provider.subscribe(), 2);
    expect(changeIds(first)).toEqual(['c1', 'c2']);

    const cursor = first[first.length - 1]?.cursor as VcsCursor;
    const resumed = await take(provider.subscribe({ cursor }), 2);
    expect(changeIds(resumed)).toEqual(['c3', 'c4']);
  });

  it('survives a simulated restart: persist the cursor, drop the iterator, resume', async () => {
    // This is the whole reason cursors are on the interface. A worker that cannot do this
    // either loses changes on every deploy or re-ingests all of history.
    const provider = new MemoryVcsProvider({ changes: [{ id: 'c1' }, { id: 'c2' }] });

    let persisted: VcsCursor | undefined;
    const controller = new AbortController();
    for await (const event of provider.subscribe({ signal: controller.signal })) {
      persisted = event.cursor; // acknowledge only after durable handling
      if (changeIds([event])[0] === 'c2') break;
    }
    controller.abort();

    // "Restart": new changes landed while nothing was listening.
    provider.append({ id: 'c3' });
    provider.append({ id: 'c4' });
    provider.close();

    const afterRestart = await take(provider.subscribe({ cursor: persisted }), 2);
    expect(changeIds(afterRestart)).toEqual(['c3', 'c4']);
  });

  it('delivers events appended while a subscriber is live', async () => {
    const provider = new MemoryVcsProvider();
    const controller = new AbortController();
    const pending = take(provider.subscribe({ signal: controller.signal }), 2, controller);

    provider.append({ id: 'live1' });
    provider.append({ id: 'live2' });

    expect(changeIds(await pending)).toEqual(['live1', 'live2']);
  });

  it('a cursor from one event is exactly the resume point for the next', async () => {
    const provider = new MemoryVcsProvider({ changes: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] });
    provider.close();

    const all = await take(provider.subscribe(), 3);
    for (let index = 0; index < all.length; index += 1) {
      const cursor = all[index]?.cursor as VcsCursor;
      const rest = await take(provider.subscribe({ cursor }), all.length - index - 1);
      expect(changeIds(rest)).toEqual(changeIds(all.slice(index + 1)));
    }
  });

  it('throws CursorExpiredError when the log has compacted past the cursor', async () => {
    const provider = new MemoryVcsProvider({ retain: 2 });
    provider.append({ id: 'c1' });
    const stale = (await take(provider.subscribe(), 1))[0]?.cursor as VcsCursor;

    provider.append({ id: 'c2' });
    provider.append({ id: 'c3' });
    provider.append({ id: 'c4' });

    await expect(async () => {
      for await (const _event of provider.subscribe({ cursor: stale })) break;
    }).rejects.toThrow(CursorExpiredError);
  });

  it('rejects a cursor minted by a different provider', async () => {
    const provider = new MemoryVcsProvider({ changes: [{ id: 'c1' }] });
    await expect(async () => {
      for await (const _event of provider.subscribe({ cursor: 'p4:48213' })) break;
    }).rejects.toThrow(CursorExpiredError);
  });

  it('backfills through listChanges after an expired cursor', async () => {
    const provider = new MemoryVcsProvider({ retain: 2 });
    provider.append({ id: 'c1' });
    provider.append({ id: 'c2' });
    provider.append({ id: 'c3' });

    // The documented recovery path: do not retry the cursor, page history instead.
    const page = await provider.listChanges({ limit: 100 });
    expect(page.changes.map((change) => change.id)).toEqual(['c2', 'c3']);
    expect(page.nextCursor).toBeNull();
  });

  it('ends the stream on abort rather than throwing', async () => {
    const provider = new MemoryVcsProvider({ changes: [{ id: 'c1' }] });
    const controller = new AbortController();
    const events: VcsEvent[] = [];

    const drain = (async () => {
      for await (const event of provider.subscribe({ signal: controller.signal })) {
        events.push(event);
      }
    })();

    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(drain).resolves.toBeUndefined();
    expect(changeIds(events)).toEqual(['c1']);
  });
});

describe('MemoryVcsProvider — listing and interleaved events', () => {
  it('pages history and hands back a cursor for the next page', async () => {
    const provider = new MemoryVcsProvider({
      changes: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }, { id: 'c5' }],
    });

    const first = await provider.listChanges({ limit: 2 });
    expect(first.changes.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(first.nextCursor).not.toBeNull();

    const second = await provider.listChanges({ since: first.nextCursor ?? undefined, limit: 2 });
    expect(second.changes.map((c) => c.id)).toEqual(['c3', 'c4']);

    const third = await provider.listChanges({ since: second.nextCursor ?? undefined, limit: 2 });
    expect(third.changes.map((c) => c.id)).toEqual(['c5']);
    expect(third.nextCursor).toBeNull();
  });

  it('filters history by ref', async () => {
    const provider = new MemoryVcsProvider({
      changes: [
        { id: 'c1', ref: 'refs/heads/main' },
        { id: 'c2', ref: 'refs/heads/art' },
        { id: 'c3', ref: 'refs/heads/main' },
      ],
    });
    const page = await provider.listChanges({ ref: 'refs/heads/main', limit: 10 });
    expect(page.changes.map((c) => c.id)).toEqual(['c1', 'c3']);
  });

  it('interleaves lock and ref events on the same stream, sharing one cursor sequence', async () => {
    // Lore emits branch and lock notifications on the same gRPC subscription as pushes; the
    // reference implementation has to be able to represent that or the fake is lying.
    const provider = new MemoryVcsProvider();
    provider.append({ id: 'c1', ref: 'main' });
    provider.appendEvent({
      kind: 'lock.acquired',
      resource: '//depot/Art/UI/slot.png',
      holder: null,
    });
    provider.appendEvent({ kind: 'ref.created', ref: 'feature/inventory' });
    provider.close();

    const events = await take(provider.subscribe(), 3);
    expect(events.map((event) => event.kind)).toEqual(['change', 'lock.acquired', 'ref.created']);
    expect(new Set(events.map((event) => event.cursor)).size).toBe(3);

    const resumed = await take(provider.subscribe({ cursor: events[0]?.cursor }), 2);
    expect(resumed.map((event) => event.kind)).toEqual(['lock.acquired', 'ref.created']);
  });

  it('filters a live subscription by ref', async () => {
    const provider = new MemoryVcsProvider({
      changes: [
        { id: 'c1', ref: 'main' },
        { id: 'c2', ref: 'art' },
        { id: 'c3', ref: 'main' },
      ],
    });
    provider.close();

    const events = await take(provider.subscribe({ ref: 'main' }), 2);
    expect(changeIds(events)).toEqual(['c1', 'c3']);
  });
});
