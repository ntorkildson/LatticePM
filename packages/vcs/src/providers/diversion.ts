import type { VcsCapabilities } from '@lattice/schema';
import { StubVcsProvider } from './stub.js';

/**
 * Diversion — a hosted SaaS version control system aimed at game teams, with a REST API and
 * config-driven outbound webhooks.
 *
 * The easiest of the four to integrate and the one with the least to say about it: webhooks are
 * configured in the product rather than installed on a server the studio may not control, and
 * the REST API covers history and file lists for backfill. It is included in the seam mostly to
 * keep the interface honest — a design that only fits Git, Perforce, and Lore would be a design
 * fitted to three transports by coincidence rather than to the shape of the problem.
 *
 * Because it is hosted SaaS, two things follow that do not apply to the others: the webhook
 * receiver must be reachable from the public internet (or the integration runs in poll mode
 * against the REST API), and every capability here is subject to the vendor's current API,
 * which can change without a version bump. Verify against live docs before implementing; treat
 * this record as the shape rather than as a citation.
 */
export interface DiversionProviderConfig {
  id?: string;
  /** Repository id in the Diversion workspace. */
  repo: string;
  /** Restrict ingest to these branch globs. */
  branches?: string[];
  /** Name of the API token the host process resolves. Never stored here. */
  credentialRef?: string;
  /** Name of the webhook signing secret. Never stored here. */
  webhookSecretRef?: string;
}

export class DiversionVcsProvider extends StubVcsProvider {
  readonly id: string;
  readonly config: DiversionProviderConfig;

  protected readonly implementationHint =
    'Implement a webhook receiver fed by Diversion outbound webhooks, with the REST API behind getChange/listChanges/resolveChangedPaths for backfill.';

  constructor(config: DiversionProviderConfig) {
    super();
    this.config = config;
    this.id = config.id ?? `diversion:${config.repo}`;
  }

  capabilities(): VcsCapabilities {
    return {
      kind: 'diversion',
      transport: 'webhook',
      /**
       * Same limitation as any webhook: a delivery missed while the receiver was down is not
       * replayed. The REST API makes the backfill straightforward, which is why this is
       * `at-least-once` rather than `none`.
       */
      resume: 'at-least-once',
      /**
       * Conservatively false. Assuming paths arrive with the event and being wrong means every
       * change silently attaches to nothing; assuming they do not and being wrong costs one
       * redundant API call. Flip it once verified against the live API.
       */
      pathsWithEvent: false,
      resolvePaths: true,
      getChangeById: true,
      listHistory: true,
      reportsLocks: false,
      reportsRefEvents: true,
      reportsRef: true,
      reportsRepo: true,
      ordinal: 'none',
      authorEmail: true,
      /** Webhooks are configured in the hosted product, not installed on a studio server. */
      requiresServerConfig: false,
      webhookVerification: 'hmac',
      notes: [
        'Hosted SaaS: the webhook receiver must be publicly reachable, or run in poll mode.',
        'Capabilities here are the expected shape, not a verified citation — confirm against live API docs before implementing.',
        'pathsWithEvent is conservatively false; flip it only after verifying the payload.',
      ],
    };
  }
}
