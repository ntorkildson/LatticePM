import { z } from 'zod';
import { pathSchema, principalKindSchema, principalRoleSchema, uuidSchema } from './primitives.js';
import { grantableActionSchema } from './auth.js';
import { messageClassSchema } from './message.js';

/**
 * The append-only event log is the spine for realtime, integrations, and agent legibility
 * (§2, §7.4). Every mutation in `packages/core` writes one row in the same transaction as the
 * write it describes, so there is no window in which the log and the tables disagree.
 *
 * `event.kind` is text in the database, not an enum: plugins will add kinds and an enum means a
 * migration. This list is the core vocabulary and adapters should treat unknown kinds as
 * forward-compatible rather than as errors.
 */
export const EVENT_KINDS = [
  'node.created',
  'node.updated',
  'node.moved',
  'node.archived',
  'node.unarchived',
  'state.changed',
  'facet.set',
  'facet.removed',
  'edge.created',
  'edge.deleted',
  // --- M2: chat -----------------------------------------------------------
  'message.posted',
  'message.edited',
  'message.deleted',
  'message.decided',
  'message.undecided',
  'reference.created',
  'reference.removed',
  'channel.digest.changed',
  // --- M2: auth and administration ----------------------------------------
  // These carry `node_id: null` — they are about the instance, not about a node — except
  // `grant.created` / `grant.revoked`, which name the granted subtree's node.
  'principal.registered',
  'principal.role.changed',
  'principal.disabled',
  'principal.enabled',
  'invite.created',
  'invite.accepted',
  'invite.revoked',
  'grant.created',
  'grant.revoked',
  // --- M3: proposals (§8.5) -----------------------------------------------
  // `event.node_id` is the node the proposed operation TARGETS, so a subtree subscription
  // already delivers these without any new fanout rule — the same trick `reference.created`
  // uses. Every one of them names BOTH the proposer and, once there is one, the decider:
  // attribution for a proposal is two principals or it is misleading.
  'proposal.created',
  'proposal.approved',
  'proposal.rejected',
  'proposal.withdrawn',
  'proposal.applied',
  'proposal.failed',
  // --- M3: API tokens (§7.5) ----------------------------------------------
  // `node_id: null`, like the other credential events. A token is a fact about a principal, and
  // its SCOPE — which does name subtrees — is an attenuation rather than a grant, so filing one
  // of these under a named subtree would read as "somebody was given access here" when the
  // opposite is true. The payload carries the scope's paths so an audit can see what was minted
  // without reading `api_token`, and never the plaintext or its hash.
  'token.issued',
  'token.revoked',
  // --- M4: lenses (§4) ----------------------------------------------------
  // `event.node_id` is the lens, which IS a node, so a subtree subscription already delivers
  // these and a client watching a `Lens` branch needs no new fanout rule. `lens.created` is
  // emitted BESIDE the `node.created` its own transaction writes rather than instead of it: the
  // node event says a node appeared, and this one says what it asks. A changelog reader with
  // only the first would know a lens exists and not what it is for, which is all of the
  // interesting part.
  'lens.created',
  'lens.updated',
] as const;
export const eventKindSchema = z.enum(EVENT_KINDS);
export type EventKind = z.infer<typeof eventKindSchema>;

export const eventSchema = z.object({
  /**
   * Monotonic cursor. Every client — the web app's snapshot sync, an agent's `changelog` poll,
   * a reconnecting WebSocket — resumes from a `seq` it has already seen.
   */
  seq: z.bigint(),
  at: z.date(),
  actorId: uuidSchema.nullable(),
  nodeId: uuidSchema.nullable(),
  kind: z.string().min(1),
  payload: z.record(z.unknown()),
});
export type Event = z.infer<typeof eventSchema>;

// ---------------------------------------------------------------------------
// Payload shapes for the M2 event kinds
// ---------------------------------------------------------------------------

/**
 * `event.payload` is jsonb and `event.kind` is text, both deliberately: plugins will add kinds
 * and an enum means a migration. So these schemas describe payloads, they do not constrain the
 * column, and a consumer that meets an unknown kind must stay forward-compatible.
 *
 * Three conventions, all inherited rather than invented here:
 *
 *   * KEYS ARE snake_case. Domain objects in this system are camelCase and event payloads are
 *     snake_case — `from_path`, `descendants_rewritten` in `node.moved` — and these match. The
 *     one mapping point is `rowToNode()`; a payload is not a domain object and does not go
 *     through it.
 *
 *   * NO `Date`, NO `bigint`. A payload is stored as jsonb and read back as JSON, so timestamps
 *     are ISO strings and any `event.seq` is a decimal string, for the reason `seqStringSchema`
 *     gives: a JSON number loses precision at 2^53.
 *
 *   * A SHORT EXCERPT TRAVELS WITH EVERY MESSAGE EVENT. Not the body. The realtime path is
 *     `LISTEN/NOTIFY` → hydrate by `seq` → fan out over `/ws`, and the NOTIFY envelope is capped
 *     at 8000 bytes — which is why it carries only a `seq`. The hydrated payload has no such cap,
 *     and an excerpt is what lets a toast, a sidebar preview, or an agent's changelog say what
 *     happened without a second fetch. It is plain text, already flattened out of the blocks.
 *
 * M1's payloads are not described here. They are stable and in use, and retrofitting schemas to
 * them is a separate change from defining the ones that do not exist yet.
 */

export const EVENT_EXCERPT_MAX_LENGTH = 280;

/** Plain text cut from the blocks, capped. Never the body; see the note above. */
export const eventExcerptSchema = z.string().max(EVENT_EXCERPT_MAX_LENGTH);

/**
 * `message.posted`. `event.node_id` is the channel, which IS the node the message is attached to,
 * so a subtree subscription already delivers it without any new fanout rule.
 */
export const messagePostedPayloadSchema = z.object({
  message_id: uuidSchema,
  channel_id: uuidSchema,
  author_id: uuidSchema,
  class: messageClassSchema,
  thread_ts: uuidSchema.nullable(),
  excerpt: eventExcerptSchema,
  /** How many `#path` mentions this message resolved. Each one also emits `reference.created`. */
  reference_count: z.number().int().min(0),
});
export type MessagePostedPayload = z.infer<typeof messagePostedPayloadSchema>;

export const messageEditedPayloadSchema = z.object({
  message_id: uuidSchema,
  channel_id: uuidSchema,
  author_id: uuidSchema,
  /** The revision AFTER the edit, so a client holding revision n knows it is behind. */
  revision: z.number().int().min(1),
  excerpt: eventExcerptSchema,
  /** References are recomputed on every edit; this is the resulting count. */
  reference_count: z.number().int().min(0),
  /**
   * Whether the edited message is a pinned Decision.
   *
   * A Decision's pinned excerpt is cut from its body, so editing one changes what the Decisions
   * strip and the node's brief say — and a client with no way to tell either refetches the
   * decision list on every edit in a busy channel or, as `apps/web` did before this field
   * existed, reads a key the server never sent and refetches on none of them.
   */
  is_decision: z.boolean(),
  /**
   * The nodes this message mentions AFTER the edit.
   *
   * A target that was added gets its own `reference.created` and a target that was dropped gets
   * `reference.removed`, but a target that is still mentioned emits nothing on purpose — the
   * reference did not appear or disappear. Its *text* did, and that text is what the referenced
   * node's Mentions view renders, so those ids have to travel on the edit itself.
   */
  reference_targets: z.array(uuidSchema),
});
export type MessageEditedPayload = z.infer<typeof messageEditedPayloadSchema>;

/** No excerpt. A delete event that carried the text would defeat the delete. */
export const messageDeletedPayloadSchema = z.object({
  message_id: uuidSchema,
  channel_id: uuidSchema,
  author_id: uuidSchema,
  /** Not always the author: an admin may delete somebody else's message. */
  deleted_by: uuidSchema,
  /** True when the deleted message was a pinned decision, which is worth surfacing loudly. */
  was_decision: z.boolean(),
  /**
   * The nodes this message mentioned.
   *
   * A delete emits no `reference.removed` — the rows survive, because `deleted_at` is what every
   * read filters on and destroying the linkage would be a hard delete with extra steps. But the
   * mention DOES stop being visible on the node it named, and the only event that says so is this
   * one, whose `node_id` is the source channel. Without these ids a reader with the referenced
   * node's Mentions view open keeps seeing a mention whose sentence has been deleted.
   */
  reference_targets: z.array(uuidSchema),
});
export type MessageDeletedPayload = z.infer<typeof messageDeletedPayloadSchema>;

/** `message.decided`. The demotion twin, `message.undecided`, uses the same shape. */
export const messageDecidedPayloadSchema = z.object({
  message_id: uuidSchema,
  channel_id: uuidSchema,
  decided_by: uuidSchema,
  note: z.string().nullable(),
  /** The decision this one replaces, when it replaces one. Null on `message.undecided`. */
  supersedes: uuidSchema.nullable(),
  excerpt: eventExcerptSchema,
});
export type MessageDecidedPayload = z.infer<typeof messageDecidedPayloadSchema>;

/**
 * `reference.created`.
 *
 * `event.node_id` is the TARGET node, not the source channel. That is the whole mechanism by
 * which a referenced node's channel surfaces the mention: a subscriber watching the inventory
 * subtree learns that a message in the combat channel named it, with no new fanout rule and no
 * change to `/ws`.
 */
export const referenceCreatedPayloadSchema = z.object({
  reference_id: uuidSchema,
  message_id: uuidSchema,
  source_channel_id: uuidSchema,
  /** The referring channel's path, so a notification reads "mentioned in Game.Combat". */
  source_path: pathSchema,
  target_node_id: uuidSchema,
  /** The token as typed. May differ from the target's current path when it arrived via an alias. */
  ref_text: z.string().min(1),
  /** True when the typed path resolved through `path_alias` (§7.3). */
  via_alias: z.boolean(),
  author_id: uuidSchema,
  excerpt: eventExcerptSchema,
});
export type ReferenceCreatedPayload = z.infer<typeof referenceCreatedPayloadSchema>;

/** Emitted when an edit drops a mention the previous revision had. */
export const referenceRemovedPayloadSchema = z.object({
  reference_id: uuidSchema,
  message_id: uuidSchema,
  source_channel_id: uuidSchema,
  target_node_id: uuidSchema,
});
export type ReferenceRemovedPayload = z.infer<typeof referenceRemovedPayloadSchema>;

export const channelDigestChangedPayloadSchema = z.object({
  channel_id: uuidSchema,
  digest_descendants: z.boolean(),
});
export type ChannelDigestChangedPayload = z.infer<typeof channelDigestChangedPayloadSchema>;

// --- auth and administration ------------------------------------------------
// These are audit, and they are in the same log as everything else on purpose: "who was let in,
// by whom, with what role" belongs beside "who moved the art pipeline", not in a second file
// with its own retention story. No payload here carries a secret, a hash, or a password.

export const principalRegisteredPayloadSchema = z.object({
  principal_id: uuidSchema,
  handle: z.string().min(1),
  kind: principalKindSchema,
  role: principalRoleSchema,
  /** `instance_claim` for the first account ever created; `invite` for every one after it. */
  via: z.enum(['instance_claim', 'invite']),
  invite_id: uuidSchema.nullable(),
});
export type PrincipalRegisteredPayload = z.infer<typeof principalRegisteredPayloadSchema>;

export const principalRoleChangedPayloadSchema = z.object({
  principal_id: uuidSchema,
  handle: z.string().min(1),
  from_role: principalRoleSchema,
  to_role: principalRoleSchema,
});
export type PrincipalRoleChangedPayload = z.infer<typeof principalRoleChangedPayloadSchema>;

/** Shared by `principal.disabled` and `principal.enabled`. */
export const principalAvailabilityPayloadSchema = z.object({
  principal_id: uuidSchema,
  handle: z.string().min(1),
  /** Sessions killed as a side effect. Disabling somebody has to actually sign them out. */
  sessions_revoked: z.number().int().min(0),
});
export type PrincipalAvailabilityPayload = z.infer<typeof principalAvailabilityPayloadSchema>;

export const inviteCreatedPayloadSchema = z.object({
  invite_id: uuidSchema,
  role: principalRoleSchema,
  handle_hint: z.string().nullable(),
  email_hint: z.string().nullable(),
  /** ISO 8601. A payload is JSON; there are no `Date`s in one. */
  expires_at: z.string().min(1),
});
export type InviteCreatedPayload = z.infer<typeof inviteCreatedPayloadSchema>;

export const inviteAcceptedPayloadSchema = z.object({
  invite_id: uuidSchema,
  role: principalRoleSchema,
  principal_id: uuidSchema,
  handle: z.string().min(1),
});
export type InviteAcceptedPayload = z.infer<typeof inviteAcceptedPayloadSchema>;

export const inviteRevokedPayloadSchema = z.object({
  invite_id: uuidSchema,
  role: principalRoleSchema,
});
export type InviteRevokedPayload = z.infer<typeof inviteRevokedPayloadSchema>;

/** `grant.created` / `grant.revoked`. `event.node_id` is the granted subtree's root. */
export const pathGrantChangedPayloadSchema = z.object({
  grant_id: uuidSchema,
  principal_id: uuidSchema,
  node_id: uuidSchema,
  path: pathSchema,
  actions: z.array(grantableActionSchema),
});
export type PathGrantChangedPayload = z.infer<typeof pathGrantChangedPayloadSchema>;

// --- proposals (M3) ---------------------------------------------------------
// The gate in `packages/core` turns an agent's destructive call into a `proposal` row; these are
// how everyone else finds out. `params` travels on `proposal.created` because a client rendering
// an approve/reject affordance needs to show what it is approving without a second fetch, and
// `summary` travels beside it because the params are a machine's input and a human needs a
// sentence. No `Date` and no `bigint` anywhere below, per the conventions above.

export const proposalCreatedPayloadSchema = z.object({
  proposal_id: uuidSchema,
  /** A registry key in packages/core/src/proposals.ts. Open text: a plugin will add one. */
  operation: z.string().min(1),
  node_id: uuidSchema,
  path: pathSchema,
  proposed_by: uuidSchema,
  /** The canonical service input, with every node named by id. */
  params: z.record(z.unknown()),
  /** The one-line rendering a human reads. Derived, never stored. */
  summary: z.string().min(1),
  /** The `system` message announcing it in the target node's channel. */
  message_id: uuidSchema.nullable(),
});
export type ProposalCreatedPayload = z.infer<typeof proposalCreatedPayloadSchema>;

/** `proposal.approved` and `proposal.rejected`. Both names, always. */
export const proposalDecidedPayloadSchema = z.object({
  proposal_id: uuidSchema,
  operation: z.string().min(1),
  node_id: uuidSchema,
  proposed_by: uuidSchema,
  decided_by: uuidSchema,
  note: z.string().nullable(),
});
export type ProposalDecidedPayload = z.infer<typeof proposalDecidedPayloadSchema>;

/** `proposal.withdrawn`. No decider distinct from the proposer — that is what withdrawing is. */
export const proposalWithdrawnPayloadSchema = z.object({
  proposal_id: uuidSchema,
  operation: z.string().min(1),
  node_id: uuidSchema,
  proposed_by: uuidSchema,
});
export type ProposalWithdrawnPayload = z.infer<typeof proposalWithdrawnPayloadSchema>;

/**
 * `proposal.applied`.
 *
 * Emitted AFTER the underlying operation's own event, in the same transaction, so a consumer sees
 * (say) `node.archived` attributed to the approving human and then this, which says whose idea it
 * was. The underlying event alone would credit the human with a decision an agent made.
 */
export const proposalAppliedPayloadSchema = z.object({
  proposal_id: uuidSchema,
  operation: z.string().min(1),
  node_id: uuidSchema,
  proposed_by: uuidSchema,
  approved_by: uuidSchema,
  /** Whatever the underlying call returned, JSON-shaped. */
  result: z.record(z.unknown()),
});
export type ProposalAppliedPayload = z.infer<typeof proposalAppliedPayloadSchema>;

/** `proposal.failed`: approved, executed, raised. The reason is on the event and on the row. */
export const proposalFailedPayloadSchema = z.object({
  proposal_id: uuidSchema,
  operation: z.string().min(1),
  node_id: uuidSchema,
  proposed_by: uuidSchema,
  approved_by: uuidSchema,
  error: z.string(),
});
export type ProposalFailedPayload = z.infer<typeof proposalFailedPayloadSchema>;

// --- lenses (M4) ------------------------------------------------------------

/**
 * `lens.created`.
 *
 * The query travels as SOURCE, not as the compiled AST. A reader of the changelog is a human or
 * an agent writing prose, and `facet:system=ui -state:dropped` is the sentence; the AST is an
 * implementation detail of the planner and is recursive, which is exactly the shape §7.2 keeps
 * out of every request and response schema.
 */
export const lensCreatedPayloadSchema = z.object({
  path: pathSchema,
  query: z.string().min(1),
  /** The expression, or null for an ungrouped lens: `state`, `facet:discipline`, `path:2`. */
  group_by: z.string().nullable(),
  pinned: z.boolean(),
});
export type LensCreatedPayload = z.infer<typeof lensCreatedPayloadSchema>;

/** `lens.updated`. Carries the previous query too: "what changed" is the reason to read this. */
export const lensUpdatedPayloadSchema = lensCreatedPayloadSchema.extend({
  from_query: z.string().min(1),
});
export type LensUpdatedPayload = z.infer<typeof lensUpdatedPayloadSchema>;

/**
 * Kind to payload, for the kinds that have one.
 *
 * Partial by construction: M1's kinds are not described (see above) and a plugin's never will be.
 * A consumer looks its kind up and falls back to `z.record(z.unknown())`, which is what
 * `eventSchema.payload` already is.
 */
export const M2_EVENT_PAYLOAD_SCHEMAS = {
  'message.posted': messagePostedPayloadSchema,
  'message.edited': messageEditedPayloadSchema,
  'message.deleted': messageDeletedPayloadSchema,
  'message.decided': messageDecidedPayloadSchema,
  'message.undecided': messageDecidedPayloadSchema,
  'reference.created': referenceCreatedPayloadSchema,
  'reference.removed': referenceRemovedPayloadSchema,
  'channel.digest.changed': channelDigestChangedPayloadSchema,
  'principal.registered': principalRegisteredPayloadSchema,
  'principal.role.changed': principalRoleChangedPayloadSchema,
  'principal.disabled': principalAvailabilityPayloadSchema,
  'principal.enabled': principalAvailabilityPayloadSchema,
  'invite.created': inviteCreatedPayloadSchema,
  'invite.accepted': inviteAcceptedPayloadSchema,
  'invite.revoked': inviteRevokedPayloadSchema,
  'grant.created': pathGrantChangedPayloadSchema,
  'grant.revoked': pathGrantChangedPayloadSchema,
  'proposal.created': proposalCreatedPayloadSchema,
  'proposal.approved': proposalDecidedPayloadSchema,
  'proposal.rejected': proposalDecidedPayloadSchema,
  'proposal.withdrawn': proposalWithdrawnPayloadSchema,
  'proposal.applied': proposalAppliedPayloadSchema,
  'proposal.failed': proposalFailedPayloadSchema,
  'lens.created': lensCreatedPayloadSchema,
  'lens.updated': lensUpdatedPayloadSchema,
} as const satisfies Partial<Record<EventKind, z.ZodTypeAny>>;

export const listEventsOptionsSchema = z.object({
  /** Exclusive lower bound. Omit to start from the beginning of the log. */
  afterSeq: z.bigint().optional(),
  /** Restrict to a node and, optionally, everything beneath it. */
  nodeId: uuidSchema.optional(),
  limit: z.number().int().min(1).max(1000).default(100),
});
export type ListEventsOptions = z.infer<typeof listEventsOptionsSchema>;
