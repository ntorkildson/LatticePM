import { z } from 'zod';

/**
 * Version-control vocabulary shared by `@lattice/vcs`, the domain service, and any adapter that
 * has to persist or serialise a change record (design doc §11).
 *
 * The shapes here are deliberately the *intersection* of what four very different systems can
 * report — Git, Lore, Perforce, and Diversion. Everything richer than that intersection is
 * declared in `vcsCapabilitiesSchema` and read from there before it is trusted. The four
 * decisions that produced these shapes:
 *
 * 1. Delivery is modelled as a **stream**. Lore's integration surface is a long-lived gRPC
 *    `NotificationService.Subscribe` stream; a webhook-shaped contract cannot express that
 *    without inverting control. Webhook-native backends (Diversion, hosted Git) adapt by
 *    running a receiver that feeds the same stream, which is the cheap direction.
 * 2. Change identity is an **opaque string plus an optional sortable ordinal**. Git has SHAs,
 *    Lore has a 32-byte BLAKE3 signature *and* a monotonic per-branch number, Perforce has a
 *    global changelist integer. Nothing may assume an integer, and nothing may assume ordinals
 *    are comparable across refs.
 * 3. Author identity is a **bare provider string**. Lore's `created_by` / `committed_by` carry
 *    no email field at all, so `email` is optional and never load-bearing. Mapping a provider
 *    author to a Lattice principal is a separate, explicit step (§11, "Author mapping").
 * 4. The only universal change shape is (id, author, timestamp, message, changed paths). Even
 *    changed paths are optional: Lore resolves them with a second `ThinClientService.RevisionDiff`
 *    call, and Perforce changelists routinely touch thousands of files.
 */

/** Backends the seam is designed against. `memory` is the in-process reference implementation. */
export const VCS_KINDS = ['git', 'lore', 'perforce', 'diversion', 'memory'] as const;
export const vcsKindSchema = z.enum(VCS_KINDS);
export type VcsKind = z.infer<typeof vcsKindSchema>;

/**
 * An author as the *provider* reports them, before any mapping to a Lattice principal.
 *
 * `providerUserId` is the only guaranteed field. In Lore it is the bare `created_by` /
 * `committed_by` string; in Perforce it is the `p4 user` name; in Git it is usually the author
 * email but must not be assumed to be one. Changes ingest with this populated even when no
 * principal matches, because silently dropping a contractor's checkins is the failure mode
 * §11 calls out by name.
 */
export const vcsAuthorSchema = z.object({
  providerUserId: z.string().min(1),
  displayName: z.string().min(1).optional(),
  /** Populated only when `capabilities.authorEmail` is true. Never assume it is present. */
  email: z.string().min(1).optional(),
});
export type VcsAuthor = z.infer<typeof vcsAuthorSchema>;

/**
 * A resume token. Opaque to everything outside the provider that minted it.
 *
 * The contract, which is the whole reason the field exists: a cursor handed back to
 * `subscribe()` resumes **strictly after** the event it was attached to, and it must survive a
 * process restart. A provider that cannot honour that declares `resumable: 'none'` and callers
 * fall back to `listChanges()` for backfill.
 */
export const vcsCursorSchema = z.string().min(1);
export type VcsCursor = z.infer<typeof vcsCursorSchema>;

/**
 * The universal change record: id, author, timestamp, message, changed paths. Nothing else here
 * is guaranteed across all four backends, and every optional field names the capability that
 * governs it.
 */
export const vcsChangeSchema = z.object({
  /**
   * Opaque provider identity. A Git SHA, a Lore BLAKE3 signature (hex), a Perforce changelist
   * rendered as a string, a Diversion commit id. Compare with `===`, never parse.
   */
  id: z.string().min(1),
  /**
   * A sortable ordinal when the backend has one: Perforce's changelist number (globally
   * monotonic), Lore's per-branch `number` (monotonic *within a ref only* — see
   * `capabilities.ordinal`). `null` for content-addressed backends like Git.
   */
  ordinal: z.number().int().nonnegative().nullable(),
  author: vcsAuthorSchema,
  timestamp: z.date(),
  /** Commit message or changelist description, verbatim. Parsed for references, never rewritten. */
  message: z.string(),
  /**
   * Changed paths, or `null` when the backend did not deliver them with the change.
   * `null` is not "no files changed" — it means "call `resolveChangedPaths(id)`". Providers
   * with `capabilities.pathsWithEvent === false` always emit `null` here from `subscribe()`.
   */
  changedPaths: z.array(z.string()).nullable(),
  /**
   * False when `changedPaths` is a prefix of the real list. §11 stores the first N paths inline
   * and fetches the rest lazily precisely because changelists touch thousands of assets.
   */
  pathsComplete: z.boolean(),
  /**
   * Branch, stream, or ref the change landed on. Populated only when
   * `capabilities.reportsRef` is true; ref-scoped ordinals are meaningless without it.
   */
  ref: z.string().min(1).nullable(),
  /**
   * Repository, depot, or workspace the change belongs to. Populated only when
   * `capabilities.reportsRepo` is true.
   */
  repo: z.string().min(1).nullable(),
});
export type VcsChange = z.infer<typeof vcsChangeSchema>;

/** The result of a `resolveChangedPaths()` call. */
export const vcsChangedPathsSchema = z.object({
  changeId: z.string().min(1),
  paths: z.array(z.string()),
  /** False when the provider capped the response; page with `nextCursor` if it is set. */
  complete: z.boolean(),
  nextCursor: vcsCursorSchema.nullable(),
});
export type VcsChangedPaths = z.infer<typeof vcsChangedPathsSchema>;

/**
 * Events a provider may emit on its stream.
 *
 * `change` is the only one every backend produces. Ref and lock events exist because Lore's
 * `NotificationService.Subscribe` emits `branch_pushed`, `branch_created`, `branch_deleted`,
 * `resource_locked`, and `resource_unlocked` on the same stream as everything else — modelling
 * them as a separate channel would mean two resume cursors for one connection. Backends that
 * never emit them declare `reportsRefEvents: false` / `reportsLocks: false`, and consumers
 * ignore event kinds they do not handle rather than treating them as errors.
 */
export const VCS_EVENT_KINDS = [
  'change',
  'ref.updated',
  'ref.created',
  'ref.deleted',
  'lock.acquired',
  'lock.released',
] as const;
export const vcsEventKindSchema = z.enum(VCS_EVENT_KINDS);
export type VcsEventKind = z.infer<typeof vcsEventKindSchema>;

const eventBase = {
  /** The provider instance that emitted this event. */
  providerId: z.string().min(1),
  /** Resume token positioned immediately *after* this event. Persist it, then acknowledge. */
  cursor: vcsCursorSchema,
  /** When the provider observed the event, not when the change was authored. */
  observedAt: z.date(),
};

export const vcsEventSchema = z.discriminatedUnion('kind', [
  z.object({ ...eventBase, kind: z.literal('change'), change: vcsChangeSchema }),
  z.object({
    ...eventBase,
    kind: z.literal('ref.updated'),
    ref: z.string().min(1),
    /** Head change id after the push, when the provider reports one. */
    head: z.string().min(1).nullable(),
  }),
  z.object({ ...eventBase, kind: z.literal('ref.created'), ref: z.string().min(1) }),
  z.object({ ...eventBase, kind: z.literal('ref.deleted'), ref: z.string().min(1) }),
  z.object({
    ...eventBase,
    kind: z.literal('lock.acquired'),
    /** Depot path, repo path, or opaque resource identifier — provider-defined. */
    resource: z.string().min(1),
    holder: vcsAuthorSchema.nullable(),
  }),
  z.object({
    ...eventBase,
    kind: z.literal('lock.released'),
    resource: z.string().min(1),
    holder: vcsAuthorSchema.nullable(),
  }),
]);
export type VcsEvent = z.infer<typeof vcsEventSchema>;

/**
 * How a provider gets change notifications out of its backend.
 *
 * - `stream` — the provider holds a long-lived connection open (Lore's gRPC subscription).
 * - `webhook` — the backend posts to a receiver the provider runs; the receiver feeds the same
 *   async iterable, so the interface does not change shape.
 * - `poll` — the provider asks on an interval from a stored high-water mark.
 */
export const VCS_TRANSPORTS = ['stream', 'webhook', 'poll'] as const;
export const vcsTransportSchema = z.enum(VCS_TRANSPORTS);
export type VcsTransport = z.infer<typeof vcsTransportSchema>;

/**
 * Cursor fidelity. This is the field that decides whether an ingest worker can be restarted
 * without losing or duplicating changes.
 *
 * - `exact` — resuming from a cursor replays every event after it, exactly once.
 * - `at-least-once` — resuming may redeliver events already seen; the consumer must dedupe on
 *   change id. A poller reading `p4 changes` from a high-water mark is this.
 * - `none` — no resume. Events that happened while disconnected are lost and must be
 *   recovered with `listChanges()`, if the backend supports history at all.
 */
export const VCS_RESUME_MODES = ['exact', 'at-least-once', 'none'] as const;
export const vcsResumeModeSchema = z.enum(VCS_RESUME_MODES);
export type VcsResumeMode = z.infer<typeof vcsResumeModeSchema>;

/**
 * Ordinal semantics. Sorting changes by ordinal is only valid within the scope declared here.
 *
 * - `global` — monotonic across the whole server (Perforce changelists).
 * - `per-ref` — monotonic within one branch only (Lore's revision `number`). Two changes on
 *   different branches with the same ordinal are unrelated.
 * - `none` — content-addressed; order by timestamp and graph, never by ordinal (Git).
 */
export const VCS_ORDINAL_SCOPES = ['global', 'per-ref', 'none'] as const;
export const vcsOrdinalScopeSchema = z.enum(VCS_ORDINAL_SCOPES);
export type VcsOrdinalScope = z.infer<typeof vcsOrdinalScopeSchema>;

/**
 * What a backend can actually do. Every field is a statement a caller is allowed to rely on, so
 * a stub that lies here is worse than no stub at all — the point of the four stubs is to prove
 * the interface fits four real systems, and that proof is only worth something if the
 * declarations are honest.
 */
export const vcsCapabilitiesSchema = z.object({
  kind: vcsKindSchema,
  /** How events reach the provider. See `vcsTransportSchema`. */
  transport: vcsTransportSchema,
  /** Cursor fidelity across a restart. See `vcsResumeModeSchema`. */
  resume: vcsResumeModeSchema,
  /** True when `subscribe()` change events already carry `changedPaths`. */
  pathsWithEvent: z.boolean(),
  /** True when `resolveChangedPaths()` can fetch paths for an arbitrary change id. */
  resolvePaths: z.boolean(),
  /** True when `getChange()` can fetch an arbitrary change by id. */
  getChangeById: z.boolean(),
  /** True when `listChanges()` can page historical changes for backfill. */
  listHistory: z.boolean(),
  /** True when the provider emits `lock.acquired` / `lock.released`. */
  reportsLocks: z.boolean(),
  /** True when the provider emits `ref.*` events. */
  reportsRefEvents: z.boolean(),
  /** True when `change.ref` is populated. */
  reportsRef: z.boolean(),
  /** True when `change.repo` is populated. */
  reportsRepo: z.boolean(),
  /** Scope within which `change.ordinal` may be compared. See `vcsOrdinalScopeSchema`. */
  ordinal: vcsOrdinalScopeSchema,
  /** True when `author.email` is ever populated. False for Lore, whose authors are bare strings. */
  authorEmail: z.boolean(),
  /**
   * True when standing this up requires changing configuration on a server the studio may not
   * control — a Perforce `change-commit` trigger, a Git `post-receive` hook, a recompiled Lore
   * server. Drives whether the UI should offer the polling path instead.
   */
  requiresServerConfig: z.boolean(),
  /** Signature scheme for the webhook receiver, or `null` when the transport is not webhook. */
  webhookVerification: z.enum(['hmac', 'token', 'none']).nullable(),
  /** Free-text caveats surfaced in the integration admin UI. Not machine-interpreted. */
  notes: z.array(z.string()).default([]),
});
export type VcsCapabilities = z.infer<typeof vcsCapabilitiesSchema>;

export const VCS_HEALTH_STATUSES = ['ok', 'degraded', 'unavailable'] as const;
export const vcsHealthStatusSchema = z.enum(VCS_HEALTH_STATUSES);
export type VcsHealthStatus = z.infer<typeof vcsHealthStatusSchema>;

export const vcsHealthSchema = z.object({
  status: vcsHealthStatusSchema,
  checkedAt: z.date(),
  /** Human-readable reason. Required when the status is not `ok`. */
  detail: z.string().optional(),
  /** The last cursor the provider believes it can resume from, when it knows one. */
  cursor: vcsCursorSchema.nullable(),
});
export type VcsHealth = z.infer<typeof vcsHealthSchema>;

export const listVcsChangesOptionsSchema = z.object({
  /** Exclusive lower bound, as a cursor from a previous page or event. */
  since: vcsCursorSchema.optional(),
  /** Restrict to one branch/stream. Only meaningful when `capabilities.reportsRef`. */
  ref: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(1000).default(100),
});
export type ListVcsChangesOptions = z.infer<typeof listVcsChangesOptionsSchema>;

export const vcsChangePageSchema = z.object({
  changes: z.array(vcsChangeSchema),
  /** Cursor for the next page, or `null` when the caller has reached the end of history. */
  nextCursor: vcsCursorSchema.nullable(),
});
export type VcsChangePage = z.infer<typeof vcsChangePageSchema>;

/* ------------------------------------------------------------------------------------------ *
 * Node linkage (§11)
 * ------------------------------------------------------------------------------------------ */

/**
 * How a change came to be attached to a node. The ordering is strict and is the whole point:
 * an explicit reference wins outright, path rules apply only when there is none, and the
 * unattributed bucket catches the rest so unmatched work is triageable rather than lost.
 */
export const VCS_LINK_SOURCES = [
  'explicit-inline',
  'explicit-trailer',
  'path-rule',
  'unattributed',
] as const;
export const vcsLinkSourceSchema = z.enum(VCS_LINK_SOURCES);
export type VcsLinkSource = z.infer<typeof vcsLinkSourceSchema>;

/**
 * A node selector produced by linkage. Either a concrete path (`Game.Inventory.UI`) or a glob
 * pattern (`Game.**.UI`), which §11's worked example uses.
 *
 * Patterns are *not* resolved here. Resolution needs the node tree, and the linkage layer is
 * pure by construction so it can be tested exhaustively without a database. The caller
 * resolves a pattern against the corpus, exactly as it resolves a path through `path_alias`.
 */
export const vcsNodeSelectorSchema = z.object({
  selector: z.string().min(1),
  kind: z.enum(['path', 'pattern']),
});
export type VcsNodeSelector = z.infer<typeof vcsNodeSelectorSchema>;

export const vcsFacetAssignmentSchema = z.object({
  key: z.string().min(1),
  value: z.string().min(1),
});
export type VcsFacetAssignment = z.infer<typeof vcsFacetAssignmentSchema>;

/**
 * One path-mapping rule, as stored in validated `ext` JSONB on a config node inside the tree
 * (`Meta.Integrations.Perforce` and friends). Editable in-product by whoever notices the
 * mapping is wrong, versioned like anything else, discussed in its own channel.
 *
 * Glob syntax: `*` matches within one segment, `**` matches across segments, `?` matches one
 * character. Perforce's trailing `...` is accepted as a synonym for `**` so depot rules can be
 * pasted verbatim from a protections table.
 */
export const vcsPathRuleSchema = z.object({
  id: z.string().min(1),
  /** Glob over changed file paths, e.g. `//depot/Art/UI/...` or `Source/Inventory/**`. */
  match: z.string().min(1),
  /** Optional glob constraining which ref the rule applies to, e.g. `refs/heads/*`. */
  ref: z.string().min(1).optional(),
  /** Node path or node glob to attach the change to. Omit for a facet-only rule. */
  node: z.string().min(1).optional(),
  facets: z.array(vcsFacetAssignmentSchema).default([]),
  /** Higher wins when two rules disagree; ties break on declaration order. */
  priority: z.number().int().default(0),
  /** Depot paths on Windows servers are case-insensitive; default off. */
  caseSensitive: z.boolean().default(false),
});
export type VcsPathRule = z.infer<typeof vcsPathRuleSchema>;

export const vcsLinkTargetSchema = z.object({
  node: vcsNodeSelectorSchema,
  source: vcsLinkSourceSchema,
  facets: z.array(vcsFacetAssignmentSchema),
  /** Set when `source` is `path-rule`. */
  ruleId: z.string().min(1).optional(),
  /** The changed paths that triggered a path rule. Empty for explicit references. */
  matchedPaths: z.array(z.string()),
});
export type VcsLinkTarget = z.infer<typeof vcsLinkTargetSchema>;

export const vcsLinkageSchema = z.object({
  /** Which tier of the fallback produced `targets`. */
  resolution: z.enum(['explicit', 'path-rule', 'unattributed']),
  targets: z.array(vcsLinkTargetSchema),
});
export type VcsLinkage = z.infer<typeof vcsLinkageSchema>;
