import type {
  ListVcsChangesOptions,
  VcsCapabilities,
  VcsChange,
  VcsChangePage,
  VcsChangedPaths,
  VcsCursor,
  VcsEvent,
  VcsHealth,
} from '@lattice/schema';
import { NotImplementedError } from '../errors.js';
import type { SubscribeOptions, VcsProvider } from '../provider.js';

/**
 * Shared behaviour for the four backend stubs.
 *
 * A stub declares **honest capabilities and honest cursor semantics** and then refuses to
 * pretend it has a client. That combination is the entire point of the stubs: they prove the
 * interface fits four genuinely different systems — a gRPC stream, a REST SaaS with webhooks, a
 * server-trigger-or-poll depot, and a hook-or-host-webhook DVCS — without anyone standing up
 * four servers, and they leave a shaped hole that says exactly what a real implementation owes.
 *
 * `healthCheck()` is the one member a stub answers for real: it reports `unavailable` with a
 * reason rather than throwing, so an integrations admin screen can list every backend and show
 * three of them as "not configured" instead of crashing on the first one.
 */
export abstract class StubVcsProvider implements VcsProvider {
  abstract readonly id: string;

  abstract capabilities(): VcsCapabilities;

  /** What a real implementation of this backend has to build. Surfaced in `healthCheck`. */
  protected abstract readonly implementationHint: string;

  /**
   * Fails on first iteration, not on the call, because that is where a real provider fails: the
   * connection is opened when the consumer starts draining, and a caller's `for await` loop is
   * already the place that handles a dropped stream.
   */
  subscribe(_options?: SubscribeOptions): AsyncIterable<VcsEvent> {
    const error = new NotImplementedError(this.id, 'subscribe', this.implementationHint);
    return {
      [Symbol.asyncIterator](): AsyncIterator<VcsEvent> {
        return { next: (): Promise<IteratorResult<VcsEvent>> => Promise.reject(error) };
      },
    };
  }

  async getChange(_id: string): Promise<VcsChange | null> {
    throw new NotImplementedError(this.id, 'getChange', this.implementationHint);
  }

  async listChanges(_options?: ListVcsChangesOptions): Promise<VcsChangePage> {
    throw new NotImplementedError(this.id, 'listChanges', this.implementationHint);
  }

  async resolveChangedPaths(_changeId: string, _cursor?: VcsCursor): Promise<VcsChangedPaths> {
    throw new NotImplementedError(this.id, 'resolveChangedPaths', this.implementationHint);
  }

  async healthCheck(): Promise<VcsHealth> {
    return {
      status: 'unavailable',
      checkedAt: new Date(),
      detail: `${this.id}: stub provider, no client wired up. ${this.implementationHint}`,
      cursor: null,
    };
  }
}
