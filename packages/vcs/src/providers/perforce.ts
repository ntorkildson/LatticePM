import type { VcsCapabilities } from '@lattice/schema';
import { StubVcsProvider } from './stub.js';

/**
 * Perforce. The backend most likely to be the studio's actual source of truth for assets, and
 * the one whose transport question is a *studio access* question rather than a technical one
 * (design doc §14 q5 asks it directly).
 *
 * - **`change-commit` trigger:** immediate and cheap, but it is a line in the server's trigger
 *   table, which means someone with `super` access and the willingness to edit it. Plenty of
 *   studios — especially ones on a publisher-managed or vendor-hosted server — cannot.
 * - **Polling `p4 changes -l -s submitted`:** the reliable fallback. Reads from a stored
 *   high-water changelist number, needs no server-side cooperation, and doubles as the backfill
 *   mechanism for whatever the trigger missed while it was down. Recommend the trigger, keep
 *   the poller.
 *
 * This stub declares `transport: 'poll'` because polling is the path that always works, and the
 * capability record should describe what a studio can count on rather than the best case. A
 * trigger-fed deployment is the same provider with a receiver in front of it.
 *
 * Changelist numbers are monotonic integers and **globally** so — the one backend here where
 * sorting by ordinal across the whole server is meaningful. `change.id` is still the string
 * form: the rest of the system must not special-case one backend into parsing ids as numbers.
 *
 * Changelists routinely touch thousands of assets, which is why `p4 changes -l` deliberately
 * does not ask for files and `resolveChangedPaths()` runs `p4 describe -s` on demand (§11
 * stores the first N paths inline and fetches the rest lazily).
 */
export interface PerforceProviderConfig {
  id?: string;
  /** `P4PORT`, e.g. `ssl:perforce.studio.local:1666`. */
  port: string;
  /** Depot or stream path to watch, e.g. `//depot/main/...`. */
  depotPath: string;
  /** Poll interval in seconds when running the fallback transport. */
  pollIntervalSeconds?: number;
  /** Name of the ticket/credential the host process resolves. Never stored here. */
  credentialRef?: string;
}

export class PerforceVcsProvider extends StubVcsProvider {
  readonly id: string;
  readonly config: PerforceProviderConfig;

  protected readonly implementationHint =
    'Implement polling over `p4 changes -l -s submitted` from a stored high-water changelist, with `p4 describe -s` for changed paths; optionally accept change-commit trigger posts in front of the same stream.';

  constructor(config: PerforceProviderConfig) {
    super();
    this.config = { pollIntervalSeconds: 60, ...config };
    this.id = config.id ?? `p4:${config.depotPath}`;
  }

  capabilities(): VcsCapabilities {
    return {
      kind: 'perforce',
      transport: 'poll',
      /**
       * The cursor is the high-water changelist number, which is durable, cheap to store, and
       * exactly resumable — the strongest resume story of the four backends, and it comes from
       * the transport everyone assumes is the weak option.
       */
      resume: 'exact',
      /** `p4 changes -l` returns descriptions, not files. Fetch paths separately. */
      pathsWithEvent: false,
      resolvePaths: true,
      getChangeById: true,
      listHistory: true,
      /**
       * Perforce has real exclusive checkouts (`p4 opened`, `+l` filetypes) and for an art team
       * that is the most valuable signal here. Not delivered by the change poller though: it
       * needs its own query, so a first implementation may ship with this false.
       */
      reportsLocks: true,
      /** Streams and branches exist, but the change poller does not emit ref lifecycle events. */
      reportsRefEvents: false,
      reportsRef: true,
      reportsRepo: true,
      /** Changelist numbers are monotonic across the whole server. */
      ordinal: 'global',
      /** `p4 user` names have an email field, but the name is the identity people use. */
      authorEmail: true,
      /**
       * False for the polling transport, which is why polling is the declared default. A
       * `change-commit` trigger deployment flips this to true.
       */
      requiresServerConfig: false,
      webhookVerification: null,
      notes: [
        'Prefer a change-commit trigger when the studio has server access; keep the poller as backfill.',
        'Changelists touch thousands of files: never fetch the full file list eagerly.',
        'Depot paths are case-insensitive on Windows servers; path rules default to caseSensitive=false for this reason.',
        'Shelved changelists are not submitted and must not be ingested.',
      ],
    };
  }
}
