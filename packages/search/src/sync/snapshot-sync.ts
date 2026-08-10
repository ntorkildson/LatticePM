import type { NodeDelta } from '@lattice/schema';
import type { LocalNodeProvider } from '../local/provider.js';
import type { SnapshotTransport } from './contract.js';

/**
 * Keeping the client index current.
 *
 * The index is a synced snapshot, not a cache with a TTL (§6.3). Fetch once, apply deltas in
 * order, and re-fetch when — and only when — the stream cannot be followed. There is no merge
 * logic and no last-writer-wins arbitration, because there is only one writer: the event log.
 *
 * Three things can go wrong and each has exactly one response.
 *
 *  - **A delta arrives out of order.** Buffer it and try to fill the hole over HTTP. Sockets
 *    reorder; that is not a reason to throw the corpus away.
 *  - **The hole cannot be filled** — the server's replay starts after our cursor. Re-snapshot.
 *  - **The buffer grows past its bound.** Re-snapshot. A client far enough behind that it is
 *    hoarding deltas is cheaper to reload than to reconcile.
 */

export type SyncPhase = 'idle' | 'loading' | 'live' | 'catching-up' | 'resyncing' | 'failed';

export interface SyncStatus {
  readonly phase: SyncPhase;
  readonly version: bigint;
  readonly buffered: number;
  readonly resyncCount: number;
  readonly appliedDeltas: number;
  readonly lastError: Error | null;
}

export interface SnapshotSyncOptions {
  /**
   * How many out-of-order deltas to hold before giving up and re-snapshotting.
   *
   * Small on purpose. Buffering is for socket reordering measured in a handful of frames, not
   * for surviving a long disconnect — that is what the HTTP replay is for.
   */
  readonly maxBuffer?: number;
  /** Deltas per replay request. */
  readonly replayLimit?: number;
  readonly onResync?: (reason: ResyncReason) => void;
  readonly onError?: (error: Error) => void;
}

export type ResyncReason = 'initial' | 'gap-unfillable' | 'buffer-overflow' | 'manual';

export class SnapshotSync {
  private phase: SyncPhase = 'idle';
  private readonly buffer = new Map<string, NodeDelta>();
  private unsubscribe: (() => void) | null = null;
  private resyncCount = 0;
  private appliedDeltas = 0;
  private lastError: Error | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly provider: LocalNodeProvider,
    private readonly transport: SnapshotTransport,
    private readonly options: SnapshotSyncOptions = {},
  ) {}

  get status(): SyncStatus {
    return {
      phase: this.phase,
      version: this.provider.version,
      buffered: this.buffer.size,
      resyncCount: this.resyncCount,
      appliedDeltas: this.appliedDeltas,
      lastError: this.lastError,
    };
  }

  /** Fetch the snapshot, then attach the live feed if the transport has one. */
  async start(): Promise<void> {
    await this.resync('initial');
    if (this.transport.subscribe !== undefined && this.unsubscribe === null) {
      this.unsubscribe = this.transport.subscribe((delta) => {
        void this.ingest(delta);
      });
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.phase = 'idle';
  }

  /**
   * Take one delta from the live feed.
   *
   * Safe to call with duplicates and with deltas that arrive early; that is the point of the
   * three-way outcome on `applyDelta`.
   */
  async ingest(delta: NodeDelta): Promise<void> {
    const outcome = this.provider.applyDelta(delta);
    if (outcome === 'stale') return;
    if (outcome === 'applied') {
      this.appliedDeltas += 1;
      this.drainBuffer();
      if (this.phase === 'live' || this.phase === 'catching-up') this.phase = 'live';
      return;
    }

    // A gap. Hold the delta and go fill the hole.
    this.buffer.set(delta.prevSeq, delta);
    if (this.buffer.size > (this.options.maxBuffer ?? 256)) {
      await this.resync('buffer-overflow');
      return;
    }
    await this.catchUp();
  }

  /**
   * Replay over HTTP from the current version until the server has nothing more, or until it
   * says the cursor is unrecoverable.
   */
  async catchUp(): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    this.inFlight = this.runCatchUp();
    try {
      await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  private async runCatchUp(): Promise<void> {
    this.phase = 'catching-up';
    const limit = this.options.replayLimit ?? 500;
    try {
      for (;;) {
        const page = await this.transport.fetchDeltas(this.provider.version, limit);
        if (page.resyncRequired) {
          await this.resync('gap-unfillable');
          return;
        }
        let progressed = false;
        for (const delta of page.deltas) {
          if (this.provider.applyDelta(delta) === 'applied') {
            this.appliedDeltas += 1;
            progressed = true;
          }
        }
        this.drainBuffer();
        if (!progressed || page.deltas.length === 0) break;
      }
      this.phase = 'live';
    } catch (error) {
      this.fail(error);
    }
  }

  /** Throw the corpus away and fetch a fresh one. The only recovery path there is. */
  async resync(reason: ResyncReason): Promise<void> {
    this.phase = reason === 'initial' ? 'loading' : 'resyncing';
    try {
      const snapshot = await this.transport.fetchSnapshot();
      this.provider.loadSnapshot(snapshot);
      this.buffer.clear();
      if (reason !== 'initial') this.resyncCount += 1;
      this.options.onResync?.(reason);
      this.phase = 'live';
      this.lastError = null;
    } catch (error) {
      this.fail(error);
    }
  }

  /** Apply anything in the buffer that has become applicable. */
  private drainBuffer(): void {
    for (;;) {
      const next = this.buffer.get(this.provider.version.toString());
      if (next === undefined) return;
      this.buffer.delete(next.prevSeq);
      if (this.provider.applyDelta(next) === 'applied') this.appliedDeltas += 1;
      else return;
    }
  }

  private fail(error: unknown): void {
    this.lastError = error instanceof Error ? error : new Error(String(error));
    this.phase = 'failed';
    this.options.onError?.(this.lastError);
  }
}
