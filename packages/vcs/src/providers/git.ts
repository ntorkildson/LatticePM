import type { VcsCapabilities } from '@lattice/schema';
import { StubVcsProvider } from './stub.js';

/**
 * Git. Two transports, and which one a studio gets depends on where the repo lives:
 *
 * - **Hosted (GitHub, GitLab):** a provider webhook posts push events to a receiver Lattice
 *   runs. Signatures are HMAC (`X-Hub-Signature-256` on GitHub, a shared token on GitLab) and
 *   verifying them is not optional — the receiver is a public endpoint that writes to the tree.
 * - **Self-hosted:** a `post-receive` hook posts to the API. Same payload shape once normalised,
 *   but installing it needs access to the server the repo lives on.
 *
 * Either way the provider runs a receiver and feeds the same async iterable. That adaptation is
 * cheap in this direction and impossible in the other, which is the argument for the stream
 * shape (see `VcsProvider`).
 *
 * Push payloads carry commits with their changed paths inline, but hosted providers cap the
 * list (GitHub sends at most 20 commits per push and truncates large file lists), so
 * `pathsComplete` will be false often enough that `resolveChangedPaths()` has to work.
 *
 * Commits are SHAs: opaque, content-addressed, **no ordinal**. Ordering is by commit timestamp
 * and graph topology, and commit timestamps are attacker-controlled and frequently wrong. Never
 * sort a Git history by anything and call it monotonic.
 */
export interface GitProviderConfig {
  id?: string;
  /** Where the webhook comes from; decides signature verification and payload normalisation. */
  host: 'github' | 'gitlab' | 'self-hosted';
  /** `owner/repo` for hosted, or whatever the studio calls the bare repo. */
  repo: string;
  /** Restrict ingest to these ref globs, e.g. `['refs/heads/main', 'refs/heads/release/*']`. */
  refs?: string[];
  /** Name of the webhook signing secret; resolved by the host process, never stored here. */
  webhookSecretRef?: string;
}

export class GitVcsProvider extends StubVcsProvider {
  readonly id: string;
  readonly config: GitProviderConfig;

  protected readonly implementationHint =
    'Implement a webhook receiver (HMAC-verified for GitHub/GitLab, or a post-receive hook for self-hosted) that pushes normalised push events into the subscribe() iterable.';

  constructor(config: GitProviderConfig) {
    super();
    this.config = config;
    this.id = config.id ?? `git:${config.repo}`;
  }

  capabilities(): VcsCapabilities {
    return {
      kind: 'git',
      transport: 'webhook',
      /**
       * A webhook that fires while the receiver is down is gone. The cursor can only mean "the
       * last delivery id we processed", which dedupes redelivery but cannot replay a miss —
       * recovery is a `listChanges()` backfill from the host API or a local clone.
       */
      resume: 'at-least-once',
      /** Push payloads include added/modified/removed per commit, subject to host truncation. */
      pathsWithEvent: true,
      resolvePaths: true,
      getChangeById: true,
      listHistory: true,
      /** Git has no lock concept. `git lfs lock` exists but is not modelled here. */
      reportsLocks: false,
      reportsRefEvents: true,
      reportsRef: true,
      reportsRepo: true,
      /** SHAs are content-addressed. There is no monotonic number, ever. */
      ordinal: 'none',
      /** Git author identity is `Name <email>`; email is present and is the mapping key. */
      authorEmail: true,
      /**
       * Hosted repos need a webhook configured in the host UI; self-hosted needs a
       * `post-receive` hook installed on the server. Both are server-side configuration a
       * studio may not control.
       */
      requiresServerConfig: true,
      webhookVerification: 'hmac',
      notes: [
        'GitHub caps push payloads at 20 commits and truncates large file lists; expect pathsComplete=false.',
        'Commit timestamps are author-supplied and unreliable for ordering.',
        'Self-hosted uses a post-receive hook; hosted uses provider webhooks. Same normalised payload.',
      ],
    };
  }
}
