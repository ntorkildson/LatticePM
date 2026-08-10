/**
 * Errors the VCS seam defines. They are part of the contract: a caller has to be able to tell
 * "this backend cannot do that" from "this backend is down" from "your cursor is too old",
 * because the three have completely different responses (disable the feature, retry, backfill).
 */

export class VcsError extends Error {
  readonly providerId: string;

  constructor(providerId: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'VcsError';
    this.providerId = providerId;
  }
}

/**
 * Thrown by a stub provider from anything that would need a real client.
 *
 * The four backend stubs exist to prove the interface fits four genuinely different systems.
 * They declare honest capabilities and honest cursor semantics, and then refuse to pretend they
 * have a connection. Anything that returns fake data instead of throwing this is worse than
 * nothing, because it lets a caller ship against behaviour that will not exist.
 */
export class NotImplementedError extends VcsError {
  /** The interface member that is not implemented, e.g. `subscribe`. */
  readonly operation: string;

  constructor(providerId: string, operation: string, detail?: string) {
    super(
      providerId,
      `${providerId}: ${operation}() is not implemented — this is a stub provider with no client wired up.${
        detail ? ` ${detail}` : ''
      }`,
    );
    this.name = 'NotImplementedError';
    this.operation = operation;
  }
}

/**
 * The provider cannot resume from the cursor it was given: the backend has compacted past it,
 * the cursor was minted by a different provider instance, or the backend never supported
 * resume at all.
 *
 * The correct response is a backfill through `listChanges()` (when
 * `capabilities.listHistory`), not a retry — retrying the same cursor fails the same way.
 */
export class CursorExpiredError extends VcsError {
  readonly cursor: string;
  /** The oldest cursor the provider can still serve, when it knows one. */
  readonly earliestAvailable: string | null;

  constructor(providerId: string, cursor: string, earliestAvailable: string | null = null) {
    super(
      providerId,
      `${providerId}: cursor ${JSON.stringify(cursor)} can no longer be resumed from${
        earliestAvailable === null
          ? ''
          : `; earliest available is ${JSON.stringify(earliestAvailable)}`
      }. Backfill with listChanges() instead of retrying.`,
    );
    this.name = 'CursorExpiredError';
    this.cursor = cursor;
    this.earliestAvailable = earliestAvailable;
  }
}

/**
 * A caller asked for something the provider declared it cannot do. Reaching this means the
 * caller did not read `capabilities()` first, which is a bug in the caller.
 */
export class UnsupportedCapabilityError extends VcsError {
  readonly capability: string;

  constructor(providerId: string, capability: string) {
    super(
      providerId,
      `${providerId}: capability ${JSON.stringify(capability)} is not available on this backend. Check capabilities() before calling.`,
    );
    this.name = 'UnsupportedCapabilityError';
    this.capability = capability;
  }
}
