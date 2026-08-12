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
} as const satisfies Partial<Record<EventKind, z.ZodTypeAny>>;

export const listEventsOptionsSchema = z.object({
  /** Exclusive lower bound. Omit to start from the beginning of the log. */
  afterSeq: z.bigint().optional(),
  /** Restrict to a node and, optionally, everything beneath it. */
  nodeId: uuidSchema.optional(),
  limit: z.number().int().min(1).max(1000).default(100),
});
export type ListEventsOptions = z.infer<typeof listEventsOptionsSchema>;
