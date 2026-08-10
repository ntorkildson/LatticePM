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

/** Options for `VcsProvider.subscribe()`. */
export interface SubscribeOptions {
  /**
   * Resume strictly after this cursor. Omit to start from the provider's default position,
   * which is "now" for stream and webhook transports and "the stored high-water mark" for
   * pollers — a provider must document which, because the difference is a backfill.
   *
   * Throws `CursorExpiredError` when the backend cannot honour the cursor.
   */
  cursor?: VcsCursor;
  /** Restrict to one branch/stream, where the backend supports it. */
  ref?: string;
  /** Ends the stream. The async iterable returns; it does not throw. */
  signal?: AbortSignal;
}

/**
 * The seam every version-control backend implements. One interface covers Git, Lore, Perforce,
 * and Diversion, and the two decisions that make that possible are worth restating because
 * they are easy to undo by accident:
 *
 * **`subscribe()` returns a stream, not a webhook handler.** Lore's integration surface is a
 * long-lived gRPC `NotificationService.Subscribe` call on port 41337 that yields events until
 * the connection drops. A webhook-shaped interface (`onChange(handler)` plus an HTTP route)
 * cannot express that without an awkward inversion where the provider fakes callbacks from a
 * stream it is already draining. The reverse adapts cleanly: a webhook-native backend runs a
 * receiver and pushes into a queue that this iterable drains, and a poller does the same on a
 * timer. Stream is the general case; webhook and polling are special cases of it.
 *
 * **Every event carries a cursor.** A stream that cannot resume after a restart is useless for
 * an ingest worker — it either loses changes or re-ingests history on every deploy. The
 * contract is: persist `event.cursor` *after* you have durably handled the event, and pass the
 * last persisted one to `subscribe()` on restart. `capabilities().resume` says what that
 * actually buys you (`exact`, `at-least-once`, or `none`), and consumers must dedupe on
 * `change.id` unless the provider promises `exact`.
 */
export interface VcsProvider {
  /** Stable instance identifier. Appears on every event and in every error. */
  readonly id: string;

  /**
   * What this backend can do. Must be honest — this is the record callers branch on to decide
   * whether to run a poller, whether to make a second call for changed paths, and whether the
   * "who has this file locked" UI exists at all.
   *
   * Synchronous and side-effect free: capabilities are a property of the backend, not of the
   * current connection. Anything that depends on the connection belongs in `healthCheck()`.
   */
  capabilities(): VcsCapabilities;

  /**
   * The change stream. Yields until the signal aborts or the provider is closed.
   *
   * A provider must not silently swallow a dropped connection: either it reconnects internally
   * and keeps yielding (preferred, since it owns the cursor) or it throws so the caller can
   * restart the loop from its last persisted cursor.
   */
  subscribe(options?: SubscribeOptions): AsyncIterable<VcsEvent>;

  /**
   * Fetch a single change by its opaque id. Returns `null` when the backend has no such change
   * — a shelved changelist that was never submitted, a commit that was garbage collected.
   *
   * Requires `capabilities().getChangeById`.
   */
  getChange(id: string): Promise<VcsChange | null>;

  /**
   * Page historical changes. This is the backfill path: it is what runs after a
   * `CursorExpiredError`, after a trigger was down, or when an integration is first connected
   * and the studio wants the last month of history attached to nodes.
   *
   * Requires `capabilities().listHistory`.
   */
  listChanges(options?: ListVcsChangesOptions): Promise<VcsChangePage>;

  /**
   * Fetch the changed paths for a change. Always available in principle, but only *necessary*
   * when `capabilities().pathsWithEvent` is false — Lore resolves a revision to paths with a
   * separate `ThinClientService.RevisionDiff` call, and Perforce changelists are large enough
   * that the poller deliberately does not ask for files up front.
   *
   * Requires `capabilities().resolvePaths`.
   */
  resolveChangedPaths(changeId: string, cursor?: VcsCursor): Promise<VcsChangedPaths>;

  /**
   * Is the backend reachable and are credentials valid. Cheap, safe to call on a timer, and
   * never throws for an expected failure — an unreachable server is a `status: 'unavailable'`
   * result, not an exception.
   */
  healthCheck(): Promise<VcsHealth>;
}
