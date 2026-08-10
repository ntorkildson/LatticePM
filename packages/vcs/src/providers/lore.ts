import type { VcsCapabilities } from '@lattice/schema';
import { StubVcsProvider } from './stub.js';

/**
 * Lore — Epic Games' own version control system (github.com/EpicGames/lore, MIT, pre-1.0, Rust).
 * It is the VCS behind UEFN. It is **not** a Git or Perforce client and does not speak either
 * protocol; anyone who wires this up by reaching for a Git library has misread the problem.
 *
 * **Integration surface: gRPC on port 41337.** Two services matter:
 *
 * - `NotificationService.Subscribe` returns a *long-lived stream* of events:
 *   `branch_pushed`, `branch_created`, `branch_deleted`, `resource_locked`, `resource_unlocked`.
 *   This stream is the reason `VcsProvider.subscribe()` is shaped as an async iterable rather
 *   than a webhook registration. Map the five event names onto `ref.updated`, `ref.created`,
 *   `ref.deleted`, `lock.acquired`, and `lock.released`.
 * - `ThinClientService.RevisionDiff` resolves a revision to the paths it changed. Paths do
 *   **not** arrive with the notification, which is why `pathsWithEvent` is false and why
 *   `resolveChangedPaths()` exists as a separate interface member at all.
 *
 * **Webhooks are unavailable.** Lore's server-side hooks require recompiling the Rust server.
 * Do not design an ingest path that assumes an outbound HTTP callback; the gRPC subscription is
 * the only realistic transport, and it is a better one.
 *
 * **Revision identity is doubled.** Every revision carries a 32-byte BLAKE3 signature *and* a
 * monotonic per-branch `number`. The signature is `change.id` (hex-encoded, opaque). The number
 * is `change.ordinal`, and it is `per-ref`: two revisions on different branches can share an
 * ordinal and mean nothing to each other. Sorting a mixed-branch list by ordinal is a bug.
 *
 * **Authors are bare strings.** `created_by` and `committed_by` carry no email field. This is
 * the single constraint that kept `email` out of the core author contract; a design that keys
 * author mapping on email cannot represent a Lore commit at all.
 */
export interface LoreProviderConfig {
  /** Instance id, so a studio can connect two Lore servers. */
  id?: string;
  /** Host running the Lore server. */
  host: string;
  /** gRPC port. Lore's default is 41337. */
  port?: number;
  /** Repository/workspace name on that server. */
  repo: string;
  /**
   * Name of a credential the host process resolves at connect time. This package never holds a
   * secret and never reads one from the environment; it takes a name and hands it to whatever
   * the deployment uses.
   */
  credentialRef?: string;
}

export const LORE_DEFAULT_GRPC_PORT = 41337;

export class LoreVcsProvider extends StubVcsProvider {
  readonly id: string;
  readonly config: LoreProviderConfig;

  protected readonly implementationHint =
    'Implement over gRPC NotificationService.Subscribe (long-lived stream) plus ThinClientService.RevisionDiff for changed paths.';

  constructor(config: LoreProviderConfig) {
    super();
    this.config = { port: LORE_DEFAULT_GRPC_PORT, ...config };
    this.id = config.id ?? `lore:${config.repo}`;
  }

  capabilities(): VcsCapabilities {
    return {
      kind: 'lore',
      transport: 'stream',
      /**
       * The subscription delivers events as they happen and reconnection restarts from the
       * current head, so a consumer that was down for an hour has to reconcile by walking
       * branch revision numbers rather than by handing back a cursor. Treat redelivery as
       * possible and dedupe on `change.id`.
       */
      resume: 'at-least-once',
      /** Notifications carry the revision, not its paths. RevisionDiff is a second call. */
      pathsWithEvent: false,
      resolvePaths: true,
      getChangeById: true,
      listHistory: true,
      /** `resource_locked` / `resource_unlocked` are first-class stream events. */
      reportsLocks: true,
      reportsRefEvents: true,
      reportsRef: true,
      reportsRepo: true,
      /** The per-branch `number`. Never comparable across branches. */
      ordinal: 'per-ref',
      /** `created_by` / `committed_by` are bare strings. There is no email field. */
      authorEmail: false,
      /** Nothing to install: the gRPC subscription is a client connection, not a server hook. */
      requiresServerConfig: false,
      webhookVerification: null,
      notes: [
        'gRPC on port 41337; NotificationService.Subscribe is a long-lived stream.',
        'Server-side hooks require recompiling the Rust server, so webhooks are not an option.',
        'Revisions carry a 32-byte BLAKE3 signature (id) and a per-branch number (ordinal).',
        'Pre-1.0 upstream: pin the proto definitions and expect breaking changes.',
      ],
    };
  }
}
