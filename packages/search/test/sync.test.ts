import type { NodeDelta, NodeDeltaPage, NodeSnapshot } from '@lattice/schema';
import { describe, expect, it } from 'vitest';
import { LocalNodeProvider } from '../src/local/provider.js';
import { docToRow, encodeSnapshot } from '../src/local/snapshot.js';
import { parseQueryStrict } from '../src/parse/parse.js';
import { SnapshotSync } from '../src/sync/snapshot-sync.js';
import type { SnapshotTransport } from '../src/sync/contract.js';
import { makeDoc, NOW, studioCorpus } from './helpers/corpus.js';

/**
 * A stand-in for the server, built against the documented contract in `sync/contract.ts`.
 *
 * The HTTP and WebSocket adapters are another workstream's, and this suite deliberately does not
 * wait for them: the transport is an interface, so the reconciliation logic is testable on its
 * own and the server side has a written specification to implement against.
 */
class FakeServer implements SnapshotTransport {
  private log: NodeDelta[] = [];
  /** Deltas below this cursor can no longer be replayed. Zero means unlimited, the M1 posture. */
  retentionFloor = 0n;
  snapshotFetches = 0;
  deltaFetches = 0;
  private listener: ((delta: NodeDelta) => void) | null = null;

  constructor(
    private corpus = studioCorpus(),
    private version = 100n,
  ) {}

  async fetchSnapshot(): Promise<NodeSnapshot> {
    this.snapshotFetches += 1;
    return encodeSnapshot(this.corpus, this.version);
  }

  async fetchDeltas(afterSeq: bigint, limit: number): Promise<NodeDeltaPage> {
    this.deltaFetches += 1;
    if (this.retentionFloor > 0n && afterSeq < this.retentionFloor) {
      return {
        fromSeq: afterSeq.toString(),
        toSeq: this.version.toString(),
        deltas: [],
        resyncRequired: true,
        retentionFloor: this.retentionFloor.toString(),
      };
    }
    const deltas = this.log.filter((delta) => BigInt(delta.prevSeq) >= afterSeq).slice(0, limit);
    return {
      fromSeq: afterSeq.toString(),
      toSeq: this.version.toString(),
      deltas,
      resyncRequired: false,
      retentionFloor: null,
    };
  }

  subscribe(onDelta: (delta: NodeDelta) => void): () => void {
    this.listener = onDelta;
    return () => {
      this.listener = null;
    };
  }

  /** Rename a node server-side, appending a delta and advancing the version. */
  rename(path: string, newPath: string, seqStep = 1n): NodeDelta {
    const index = this.corpus.findIndex((doc) => doc.path === path);
    const updated = { ...this.corpus[index]!, path: newPath, title: newPath };
    this.corpus = [...this.corpus.slice(0, index), updated, ...this.corpus.slice(index + 1)];
    const delta: NodeDelta = {
      seq: (this.version + seqStep).toString(),
      prevSeq: this.version.toString(),
      upserts: [docToRow(updated)],
      deletes: [],
    };
    this.version += seqStep;
    this.log.push(delta);
    return delta;
  }

  add(path: string): NodeDelta {
    const doc = makeDoc({ path });
    this.corpus = [...this.corpus, doc];
    const delta: NodeDelta = {
      seq: (this.version + 1n).toString(),
      prevSeq: this.version.toString(),
      upserts: [docToRow(doc)],
      deletes: [],
    };
    this.version += 1n;
    this.log.push(delta);
    return delta;
  }

  /** Deliver over the "socket". */
  push(delta: NodeDelta): void {
    this.listener?.(delta);
  }
}

function has(provider: LocalNodeProvider, source: string): boolean {
  return provider.querySync(parseQueryStrict(source), { now: NOW }).results.length > 0;
}

describe('SnapshotSync', () => {
  it('loads the snapshot and goes live', async () => {
    const provider = new LocalNodeProvider();
    const server = new FakeServer();
    const sync = new SnapshotSync(provider, server);

    await sync.start();

    expect(sync.status.phase).toBe('live');
    expect(sync.status.version).toBe(100n);
    expect(provider.size).toBe(studioCorpus().length);
  });

  it('applies deltas delivered over the socket, in order', async () => {
    const provider = new LocalNodeProvider();
    const server = new FakeServer();
    const sync = new SnapshotSync(provider, server);
    await sync.start();

    const first = server.rename('Game.Inventory.UI', 'Game.Loadout.UI');
    const second = server.add('Game.Loadout.UI.Tooltips');
    server.push(first);
    server.push(second);
    await new Promise((resolve) => setImmediate(resolve));

    expect(provider.version).toBe(102n);
    expect(has(provider, 'path:Game.Loadout.**')).toBe(true);
    expect(sync.status.appliedDeltas).toBe(2);
    expect(server.snapshotFetches).toBe(1);
  });

  it('accepts a jump in seq, because a rolled-back write burns a sequence value', async () => {
    const provider = new LocalNodeProvider();
    const server = new FakeServer();
    const sync = new SnapshotSync(provider, server);
    await sync.start();

    server.push(server.rename('Game.Combat.HUD', 'Game.Combat.Reticle', 40n));
    await new Promise((resolve) => setImmediate(resolve));

    expect(provider.version).toBe(140n);
    expect(server.snapshotFetches).toBe(1);
    expect(sync.status.resyncCount).toBe(0);
  });

  it('fills a hole over HTTP when deltas arrive out of order', async () => {
    const provider = new LocalNodeProvider();
    const server = new FakeServer();
    const sync = new SnapshotSync(provider, server);
    await sync.start();

    const first = server.add('Game.Combat.Ranged');
    const second = server.add('Game.Combat.Ranged.Reload');

    // The socket drops the first frame and delivers the second.
    await sync.ingest(second);

    expect(sync.status.phase).toBe('live');
    expect(provider.version).toBe(BigInt(second.seq));
    expect(has(provider, 'path:Game.Combat.Ranged')).toBe(true);
    expect(has(provider, 'path:Game.Combat.Ranged.Reload')).toBe(true);
    expect(server.deltaFetches).toBeGreaterThan(0);
    expect(server.snapshotFetches).toBe(1);
    expect(BigInt(first.seq)).toBeLessThan(BigInt(second.seq));
  });

  it('re-snapshots when the cursor falls below the retention floor', async () => {
    const provider = new LocalNodeProvider();
    const server = new FakeServer();
    const reasons: string[] = [];
    const sync = new SnapshotSync(provider, server, {
      onResync: (reason) => reasons.push(reason),
    });
    await sync.start();

    server.add('Game.Combat.Ranged');
    const later = server.add('Game.Combat.Ranged.Reload');
    server.retentionFloor = 10_000n;

    await sync.ingest(later);

    expect(reasons).toEqual(['initial', 'gap-unfillable']);
    expect(server.snapshotFetches).toBe(2);
    expect(sync.status.resyncCount).toBe(1);
    expect(has(provider, 'path:Game.Combat.Ranged.Reload')).toBe(true);
  });

  it('re-snapshots rather than hoarding when the buffer overflows', async () => {
    const provider = new LocalNodeProvider();
    const server = new FakeServer();
    const reasons: string[] = [];
    const sync = new SnapshotSync(provider, server, {
      maxBuffer: 2,
      onResync: (reason) => reasons.push(reason),
    });
    await sync.start();

    // Deltas the client can never apply: each claims to follow a version it will never reach,
    // and the replay endpoint has nothing to offer.
    for (let i = 0; i < 4; i += 1) {
      await sync.ingest({
        seq: String(9000 + i * 2),
        prevSeq: String(8999 + i * 2),
        upserts: [],
        deletes: [],
      });
    }

    expect(reasons).toContain('buffer-overflow');
    expect(server.snapshotFetches).toBeGreaterThan(1);
  });

  it('ignores a redelivered delta without touching the index', async () => {
    const provider = new LocalNodeProvider();
    const server = new FakeServer();
    const sync = new SnapshotSync(provider, server);
    await sync.start();

    const delta = server.add('Game.Combat.Ranged');
    await sync.ingest(delta);
    await sync.ingest(delta);

    expect(sync.status.appliedDeltas).toBe(1);
    expect(provider.version).toBe(101n);
  });

  it('surfaces a transport failure instead of throwing into the caller', async () => {
    const provider = new LocalNodeProvider();
    const errors: Error[] = [];
    const broken: SnapshotTransport = {
      fetchSnapshot: () => Promise.reject(new Error('offline')),
      fetchDeltas: () => Promise.reject(new Error('offline')),
    };
    const sync = new SnapshotSync(provider, broken, { onError: (error) => errors.push(error) });

    await sync.start();

    expect(sync.status.phase).toBe('failed');
    expect(errors.map((error) => error.message)).toEqual(['offline']);
  });

  it('stops listening when stopped', async () => {
    const provider = new LocalNodeProvider();
    const server = new FakeServer();
    const sync = new SnapshotSync(provider, server);
    await sync.start();
    sync.stop();

    server.push(server.add('Game.Combat.Ranged'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(provider.version).toBe(100n);
  });
});
