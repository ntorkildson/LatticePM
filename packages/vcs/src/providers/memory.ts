import type {
  ListVcsChangesOptions,
  VcsAuthor,
  VcsCapabilities,
  VcsChange,
  VcsChangePage,
  VcsChangedPaths,
  VcsCursor,
  VcsEvent,
  VcsHealth,
} from '@lattice/schema';
import { CursorExpiredError } from '../errors.js';
import type { SubscribeOptions, VcsProvider } from '../provider.js';

/**
 * The reference implementation: a complete `VcsProvider` backed by an in-memory log.
 *
 * It exists for two reasons and both are load-bearing. First, the four backend stubs cannot
 * prove that the *behavioural* contract is implementable — they only prove the types line up —
 * so cursor semantics, resume-after-restart, and backfill-after-expiry are all tested here.
 * Second, the web client and the ingest pipeline need something to develop against long before
 * any real client is wired up, and a fake that lives in the same package as the interface
 * cannot drift from it.
 *
 * Cursors are `mem:<seq>` where `seq` is a monotonic integer. That format is deliberately
 * legible: a test that has to decode a cursor to assert on it is testing the wrong thing, but a
 * developer reading a log line should be able to see where a consumer got stuck.
 */

const CURSOR_PREFIX = 'mem:';

function encodeCursor(seq: number): VcsCursor {
  return `${CURSOR_PREFIX}${seq}`;
}

function decodeCursor(cursor: VcsCursor): number | null {
  if (!cursor.startsWith(CURSOR_PREFIX)) return null;
  const seq = Number(cursor.slice(CURSOR_PREFIX.length));
  return Number.isInteger(seq) && seq >= 0 ? seq : null;
}

/** `Omit` that distributes over a union, so the event discriminant survives. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface MemoryVcsProviderOptions {
  id?: string;
  /**
   * Retain only the most recent N log entries. Older cursors then fail with
   * `CursorExpiredError`, which is how a test exercises the backfill path without waiting for a
   * real server to garbage collect. Unbounded by default.
   */
  retain?: number;
  /** Seed changes, appended in order before anything subscribes. */
  changes?: readonly AppendChangeInput[];
}

/** A change with everything optional except what is genuinely required to identify one. */
export interface AppendChangeInput {
  id: string;
  message?: string;
  author?: Partial<VcsAuthor> & { providerUserId: string };
  timestamp?: Date;
  changedPaths?: string[] | null;
  pathsComplete?: boolean;
  ordinal?: number | null;
  ref?: string | null;
  repo?: string | null;
}

/** An event to append, minus the fields the provider owns. */
export type AppendEventInput = DistributiveOmit<
  VcsEvent,
  'providerId' | 'cursor' | 'observedAt'
> & {
  observedAt?: Date;
};

interface LogEntry {
  seq: number;
  event: VcsEvent;
}

const DEFAULT_AUTHOR: VcsAuthor = { providerUserId: 'memory', displayName: 'Memory Provider' };

export class MemoryVcsProvider implements VcsProvider {
  readonly id: string;

  readonly #retain: number;
  #log: LogEntry[] = [];
  #nextSeq = 1;
  /** Highest seq that has been dropped from the log; cursors at or below it cannot resume. */
  #floorSeq = 0;
  #changes = new Map<string, VcsChange>();
  #waiters = new Set<() => void>();
  #closed = false;

  constructor(options: MemoryVcsProviderOptions = {}) {
    this.id = options.id ?? 'memory';
    this.#retain = options.retain ?? Number.POSITIVE_INFINITY;
    for (const change of options.changes ?? []) this.append(change);
  }

  capabilities(): VcsCapabilities {
    return {
      kind: 'memory',
      transport: 'stream',
      resume: 'exact',
      pathsWithEvent: true,
      resolvePaths: true,
      getChangeById: true,
      listHistory: true,
      reportsLocks: true,
      reportsRefEvents: true,
      reportsRef: true,
      reportsRepo: true,
      ordinal: 'global',
      authorEmail: true,
      requiresServerConfig: false,
      webhookVerification: null,
      notes: [
        'In-memory reference implementation. Not a real backend: nothing survives the process.',
        'Declares every capability, so a consumer tested against it exercises every code path.',
      ],
    };
  }

  /* ---------------------------------------------------------------------------------------- *
   * Test and development surface — appending is how you drive this provider.
   * ---------------------------------------------------------------------------------------- */

  /** Append a change and emit a `change` event. Returns the stored record. */
  append(input: AppendChangeInput): VcsChange {
    const change: VcsChange = {
      id: input.id,
      ordinal: input.ordinal === undefined ? this.#nextSeq : input.ordinal,
      author: { ...DEFAULT_AUTHOR, ...(input.author ?? {}) },
      timestamp: input.timestamp ?? new Date(0),
      message: input.message ?? '',
      changedPaths: input.changedPaths === undefined ? [] : input.changedPaths,
      pathsComplete: input.pathsComplete ?? true,
      ref: input.ref ?? null,
      repo: input.repo ?? null,
    };
    this.#changes.set(change.id, change);
    this.#push((cursor) => ({
      kind: 'change',
      providerId: this.id,
      cursor,
      observedAt: change.timestamp,
      change,
    }));
    return change;
  }

  /**
   * Append a ref or lock event. Lore emits these on the same stream as changes, so the
   * reference implementation has to be able to interleave them.
   */
  appendEvent(input: AppendEventInput): VcsEvent {
    return this.#push(
      (cursor) =>
        // The spread reassembles one member of the discriminated union; the assertion is the
        // price of writing this generically over the union rather than six overloads.
        ({
          ...input,
          observedAt: input.observedAt ?? new Date(0),
          providerId: this.id,
          cursor,
        }) as VcsEvent,
    );
  }

  /** Ends every live subscription. Iterators return; they do not throw. */
  close(): void {
    this.#closed = true;
    this.#wake();
  }

  /** The cursor a consumer would pass to see nothing but future events. */
  get headCursor(): VcsCursor {
    return encodeCursor(this.#nextSeq - 1);
  }

  #push(build: (cursor: VcsCursor) => VcsEvent): VcsEvent {
    const seq = this.#nextSeq;
    const event = build(encodeCursor(seq));
    this.#log.push({ seq, event });
    this.#nextSeq = seq + 1;
    if (this.#log.length > this.#retain) {
      const dropped = this.#log.splice(0, this.#log.length - this.#retain);
      const last = dropped[dropped.length - 1];
      if (last !== undefined) this.#floorSeq = last.seq;
    }
    this.#wake();
    return event;
  }

  #wake(): void {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const resolve of waiters) resolve();
  }

  #waitForAppend(signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        this.#waiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      this.#waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /* ---------------------------------------------------------------------------------------- *
   * VcsProvider
   * ---------------------------------------------------------------------------------------- */

  /**
   * Resume strictly after `cursor`; with no cursor, replay the whole retained log and then stay
   * live. Replaying by default is right for a fake: a consumer under test wants determinism,
   * not a race with whatever was appended before it subscribed.
   */
  async *subscribe(options: SubscribeOptions = {}): AsyncIterable<VcsEvent> {
    let after = 0;
    if (options.cursor !== undefined) {
      const decoded = decodeCursor(options.cursor);
      if (decoded === null || decoded < this.#floorSeq) {
        throw new CursorExpiredError(
          this.id,
          options.cursor,
          this.#log.length > 0 ? encodeCursor(this.#floorSeq) : null,
        );
      }
      after = decoded;
    }

    // A function rather than an inline check: `signal.aborted` is a mutable boolean, and reading
    // it twice in one scope makes the compiler narrow the second read to the first read's value.
    const aborted = (): boolean => options.signal?.aborted === true;

    for (;;) {
      if (aborted()) return;

      const batch = this.#log.filter((entry) => entry.seq > after);
      if (batch.length > 0) {
        for (const entry of batch) {
          if (aborted()) return;
          after = entry.seq;
          if (options.ref !== undefined && !matchesRef(entry.event, options.ref)) continue;
          yield entry.event;
        }
        continue;
      }

      if (this.#closed) return;
      await this.#waitForAppend(options.signal);
    }
  }

  async getChange(id: string): Promise<VcsChange | null> {
    return this.#changes.get(id) ?? null;
  }

  async listChanges(options: ListVcsChangesOptions = { limit: 100 }): Promise<VcsChangePage> {
    const limit = options.limit ?? 100;
    const after = options.since === undefined ? 0 : (decodeCursor(options.since) ?? 0);

    const matching: { seq: number; change: VcsChange }[] = [];
    for (const entry of this.#log) {
      if (entry.seq <= after) continue;
      if (entry.event.kind !== 'change') continue;
      if (options.ref !== undefined && entry.event.change.ref !== options.ref) continue;
      matching.push({ seq: entry.seq, change: entry.event.change });
    }

    const page = matching.slice(0, limit);
    const last = page[page.length - 1];
    const exhausted = page.length === matching.length;

    return {
      changes: page.map((entry) => entry.change),
      nextCursor: exhausted || last === undefined ? null : encodeCursor(last.seq),
    };
  }

  async resolveChangedPaths(changeId: string): Promise<VcsChangedPaths> {
    const change = this.#changes.get(changeId);
    return {
      changeId,
      paths: change?.changedPaths ?? [],
      complete: true,
      nextCursor: null,
    };
  }

  async healthCheck(): Promise<VcsHealth> {
    return {
      status: this.#closed ? 'unavailable' : 'ok',
      checkedAt: new Date(),
      detail: this.#closed ? 'provider closed' : undefined,
      cursor: this.#log.length > 0 ? this.headCursor : null,
    };
  }
}

function matchesRef(event: VcsEvent, ref: string): boolean {
  switch (event.kind) {
    case 'change':
      return event.change.ref === ref;
    case 'ref.created':
    case 'ref.deleted':
    case 'ref.updated':
      return event.ref === ref;
    default:
      return true;
  }
}
