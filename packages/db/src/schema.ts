import {
  bigint,
  boolean,
  index,
  inet,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { ltree } from './ltree.js';

/**
 * Drizzle table definitions for the Lattice M1 schema.
 *
 * These mirror `migrations/*.sql`, which is the authority: migrations are hand-written plain SQL
 * because the schema leans on ltree, composite foreign keys, generated columns, and triggers,
 * none of which a schema differ expresses faithfully. This file exists for the typed query
 * layer, not to generate DDL. `pnpm --filter @lattice/db test` (via the core test harness)
 * fails if the two drift on column names or nullability.
 */

// ---------------------------------------------------------------------------
// Principals
// ---------------------------------------------------------------------------

export const principal = pgTable('principal', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** What sort of thing this is. Orthogonal to `role`, which is what it may do. */
  kind: text('kind').notNull().$type<'human' | 'agent' | 'service'>(),
  handle: text('handle').notNull().unique(),
  displayName: text('display_name').notNull(),
  /** Added in 0004. See @lattice/schema PRINCIPAL_ROLES. */
  role: text('role').notNull().default('member').$type<'admin' | 'member' | 'contractor'>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
});

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

export const workflow = pgTable('workflow', {
  id: uuid('id').primaryKey().defaultRandom(),
  key: text('key').notNull().unique(),
  label: text('label').notNull(),
  enforceTransitions: boolean('enforce_transitions').notNull().default(false),
  plugin: text('plugin'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const workflowState = pgTable(
  'workflow_state',
  {
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflow.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    label: text('label').notNull(),
    /** One of the five fixed categories. See @lattice/schema STATE_CATEGORIES. */
    category: text('category')
      .notNull()
      .$type<'open' | 'active' | 'blocked' | 'done' | 'dropped'>(),
    color: text('color'),
    position: integer('position').notNull(),
    isInitial: boolean('is_initial').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.workflowId, t.key] })],
);

export const workflowTransition = pgTable(
  'workflow_transition',
  {
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflow.id, { onDelete: 'cascade' }),
    fromState: text('from_state').notNull(),
    toState: text('to_state').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workflowId, t.fromState, t.toState] })],
);

// ---------------------------------------------------------------------------
// Node kinds
// ---------------------------------------------------------------------------

export const nodeKind = pgTable('node_kind', {
  key: text('key').primaryKey(),
  label: text('label').notNull(),
  plugin: text('plugin'),
  extSchema: jsonb('ext_schema')
    .notNull()
    .default(sql`'{}'::jsonb`),
  workflowId: uuid('workflow_id')
    .notNull()
    .references(() => workflow.id),
});

// ---------------------------------------------------------------------------
// Node
// ---------------------------------------------------------------------------

export const node = pgTable(
  'node',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** NULL for a root. Any number of roots may exist. */
    parentId: uuid('parent_id'),
    path: ltree('path').notNull(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    kind: text('kind')
      .notNull()
      .references(() => nodeKind.key),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflow.id),
    /** A state key belonging to `workflowId`; guaranteed by a composite FK in SQL. */
    state: text('state').notNull(),
    /** Derived from the workflow state by trigger; cannot disagree with `state`. */
    stateCategory: text('state_category')
      .notNull()
      .$type<'open' | 'active' | 'blocked' | 'done' | 'dropped'>(),
    progress: smallint('progress'),
    objective: text('objective'),
    body: text('body'),
    ext: jsonb('ext')
      .notNull()
      .default(sql`'{}'::jsonb`)
      .$type<Record<string, unknown>>(),
    /** The owner (0006 G2 calls this out explicitly; the column predates the name). */
    assigneeId: uuid('assignee_id').references(() => principal.id),
    /**
     * The PM: who is driving this node, as against who owns it. Added in 0006.
     *
     * A second column rather than an assignment table — see 0006 G2 — and it accepts a principal
     * of any `kind`, so an agent holds it exactly as a human does.
     */
    pmId: uuid('pm_id').references(() => principal.id),
    sortKey: text('sort_key').notNull(),
    /**
     * The node's *effective* facets: inherited from the parent, plus its own, minus its own
     * negations. Live as of 0007 (§12); `{}` on every row before that.
     *
     * **Read this; never write it.** It is maintained entirely by triggers — on node insert, on a
     * subtree move, on any change to `node_facet`, and on a flip of `facet_key.inheritable` — so
     * that every writer of this graph gets the same answer whether it arrived through the service,
     * through MCP, or through a psql session during an incident. An UPDATE that sets this column
     * is overwritten the next time anything touches the node. See 0007_facet_inheritance.sql, F1.
     *
     * The shape is `{ key: [sorted, distinct, values] }`, which is what the `node_facets_gin`
     * (jsonb_ops) index answers both `@>` and `?` over.
     */
    facetsResolved: jsonb('facets_resolved')
      .notNull()
      .default(sql`'{}'::jsonb`)
      .$type<Record<string, string[]>>(),
    createdBy: uuid('created_by').references(() => principal.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('node_path_key').on(t.path),
    index('node_sibling_ord').on(t.parentId, t.sortKey),
    index('node_pm').on(t.pmId),
  ],
);

export const channel = pgTable('channel', {
  /** channel.id IS node.id. There is no separate identifier and nothing to keep in sync. */
  id: uuid('id')
    .primaryKey()
    .references(() => node.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /**
   * Opt-in rollup of descendant channel activity (0005). Off by default and deliberately so:
   * a channel that mirrors everything said anywhere beneath it is a channel nobody reads.
   */
  digestDescendants: boolean('digest_descendants').notNull().default(false),
});

// ---------------------------------------------------------------------------
// Facets
// ---------------------------------------------------------------------------

export const facetKey = pgTable('facet_key', {
  key: text('key').primaryKey(),
  valueType: text('value_type').notNull().default('enum'),
  multi: boolean('multi').notNull().default(true),
  /**
   * Whether a value of this key flows from a node to its descendants (0007).
   *
   * It governs propagation only. A node's own facets are in its own resolved set whatever this
   * says — a non-inheritable key tags exactly the node somebody tagged. Flipping it re-resolves
   * the whole forest by trigger, which is why it is an administrative edit rather than a hot one.
   */
  inheritable: boolean('inheritable').notNull().default(true),
  description: text('description'),
});

export const facetValue = pgTable(
  'facet_value',
  {
    key: text('key')
      .notNull()
      .references(() => facetKey.key, { onDelete: 'cascade' }),
    value: text('value').notNull(),
    label: text('label'),
  },
  (t) => [primaryKey({ columns: [t.key, t.value] })],
);

export const nodeFacet = pgTable(
  'node_facet',
  {
    nodeId: uuid('node_id')
      .notNull()
      .references(() => node.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    value: text('value').notNull(),
    /**
     * An explicit "this node, and everything under it, does not carry the value my ancestor set".
     *
     * Live as of 0007. Negation is total because inheritance chains through `facets_resolved`
     * rather than through authored rows: removing the value here removes it from every
     * descendant's inherited set too, until one of them authors it again.
     */
    negated: boolean('negated').notNull().default(false),
    setBy: uuid('set_by').references(() => principal.id),
    setAt: timestamp('set_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.nodeId, t.key, t.value] })],
);

// ---------------------------------------------------------------------------
// Edges
// ---------------------------------------------------------------------------

export const edge = pgTable(
  'edge',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind')
      .notNull()
      .$type<
        'blocks' | 'relates-to' | 'duplicates' | 'implements' | 'derived-from' | 'references'
      >(),
    srcId: uuid('src_id')
      .notNull()
      .references(() => node.id, { onDelete: 'cascade' }),
    dstId: uuid('dst_id')
      .notNull()
      .references(() => node.id, { onDelete: 'cascade' }),
    note: text('note'),
    createdBy: uuid('created_by').references(() => principal.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('edge_kind_src_dst_key').on(t.kind, t.srcId, t.dstId),
    index('edge_src').on(t.srcId, t.kind),
    index('edge_dst').on(t.dstId, t.kind),
  ],
);

// ---------------------------------------------------------------------------
// Path aliases
// ---------------------------------------------------------------------------

export const pathAlias = pgTable('path_alias', {
  oldPath: ltree('old_path').primaryKey(),
  nodeId: uuid('node_id')
    .notNull()
    .references(() => node.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export const event = pgTable(
  'event',
  {
    seq: bigint('seq', { mode: 'bigint' }).primaryKey().generatedAlwaysAsIdentity(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    actorId: uuid('actor_id').references(() => principal.id),
    nodeId: uuid('node_id').references(() => node.id, { onDelete: 'set null' }),
    kind: text('kind').notNull(),
    payload: jsonb('payload')
      .notNull()
      .default(sql`'{}'::jsonb`)
      .$type<Record<string, unknown>>(),
  },
  (t) => [index('event_node').on(t.nodeId, t.seq)],
);

// ---------------------------------------------------------------------------
// Messages (D3 — reserved shape, no behaviour in M1)
// ---------------------------------------------------------------------------

export const messageClass = pgEnum('message_class', ['user', 'system']);

export const message = pgTable('message', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** == node id */
  channelId: uuid('channel_id')
    .notNull()
    .references(() => node.id, { onDelete: 'cascade' }),
  authorId: uuid('author_id')
    .notNull()
    .references(() => principal.id),
  class: messageClass('class').notNull().default('user'),
  /** Block array, never rendered markdown. See design doc §5.2. */
  body: jsonb('body').notNull().$type<unknown[]>(),
  threadTs: uuid('thread_ts'),
  revision: integer('revision').notNull().default(0),
  isDecision: boolean('is_decision').notNull().default(false),
  decidedBy: uuid('decided_by').references(() => principal.id),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  decisionNote: text('decision_note'),
  supersededBy: uuid('superseded_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  editedAt: timestamp('edited_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

// ---------------------------------------------------------------------------
// Lens (table only)
// ---------------------------------------------------------------------------

export const lens = pgTable('lens', {
  id: uuid('id')
    .primaryKey()
    .references(() => node.id, { onDelete: 'cascade' }),
  query: text('query').notNull(),
  compiled: jsonb('compiled')
    .notNull()
    .default(sql`'{}'::jsonb`),
  groupBy: text('group_by'),
  pinned: boolean('pinned').notNull().default(false),
});

// ---------------------------------------------------------------------------
// Transport-owned tables (migration 0003)
// ---------------------------------------------------------------------------
// Bearer tokens and idempotency records exist because there is an HTTP API. `packages/core`
// never reads either one; they are defined here because the typed query layer has one home.

export const apiToken = pgTable(
  'api_token',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    principalId: uuid('principal_id')
      .notNull()
      .references(() => principal.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** sha256 hex of the presented secret. The plaintext is never stored. */
    tokenHash: text('token_hash').notNull().unique(),
    prefix: text('prefix').notNull(),
    /**
     * The §7.5 scope, real since 0006 (G1).
     *
     * `{}` means no attenuation, which is what every token minted before M3 carries. A populated
     * scope only ever NARROWS what the token's principal may do — see `tokenScopeSchema` in
     * `@lattice/schema` for the shape and `verifyToken` for where it is parsed. Typed as the raw
     * jsonb rather than as `TokenScope` because `{}` is not a valid `TokenScope` and the parse
     * is the thing that decides.
     */
    scope: jsonb('scope')
      .notNull()
      .default(sql`'{}'::jsonb`)
      .$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [index('api_token_principal').on(t.principalId)],
);

export const idempotencyKey = pgTable(
  'idempotency_key',
  {
    principalId: uuid('principal_id')
      .notNull()
      .references(() => principal.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    method: text('method').notNull(),
    path: text('path').notNull(),
    status: text('status').notNull().$type<'in_progress' | 'completed'>(),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body').$type<unknown>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.principalId, t.key] })],
);

// ---------------------------------------------------------------------------
// Auth (migration 0004)
// ---------------------------------------------------------------------------
// Human accounts: a password, a server-side session, an invite, and the per-subtree grants that
// give a contractor write access somewhere without giving it everywhere. `packages/core` owns
// all four; none of them is transport. See migrations/0004_auth.sql for why each shape is what
// it is — in particular why the instance claim is an INSERT ... ON CONFLICT DO NOTHING and not
// a read-then-write.

/**
 * One row, ever, recording that somebody has claimed this instance as its admin.
 *
 * Absence means unclaimed. There is no seeded row, so truncating this table (which every test
 * harness does, by cascade from `principal`) returns the instance to a first-run state rather
 * than to a broken one.
 */
export const instanceClaim = pgTable('instance_claim', {
  /** A one-valued primary key. `CHECK (id)` in SQL is what makes it single-row. */
  id: boolean('id').primaryKey().default(true),
  claimedBy: uuid('claimed_by')
    .notNull()
    .references(() => principal.id, { onDelete: 'cascade' }),
  claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Parameters recorded per credential, not per deployment, so cost can be raised in place. */
export interface ScryptParams {
  N: number;
  r: number;
  p: number;
  keylen: number;
}

export const principalCredential = pgTable('principal_credential', {
  principalId: uuid('principal_id')
    .primaryKey()
    .references(() => principal.id, { onDelete: 'cascade' }),
  algorithm: text('algorithm').notNull().$type<'scrypt' | 'argon2id'>(),
  params: jsonb('params')
    .notNull()
    .default(sql`'{}'::jsonb`)
    .$type<ScryptParams | Record<string, unknown>>(),
  /** base64. Per credential, never reused. */
  salt: text('salt').notNull(),
  /** base64 derived key. The password itself is never stored. */
  hash: text('hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const session = pgTable(
  'session',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    principalId: uuid('principal_id')
      .notNull()
      .references(() => principal.id, { onDelete: 'cascade' }),
    /** sha256 hex of the cookie value — the same convention, and the same `hashToken`, as `api_token`. */
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    /** Absolute, and NOT NULL: an abandoned session has to stop working on its own. */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** Descriptive only. Nothing binds a session to a device or an address. */
    userAgent: text('user_agent'),
    ip: inet('ip'),
  },
  (t) => [
    index('session_principal').on(t.principalId, t.createdAt),
    index('session_expiry').on(t.expiresAt),
  ],
);

export const invite = pgTable(
  'invite',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** sha256 hex. The plaintext is shown once, at mint time, and handed over out of band. */
    tokenHash: text('token_hash').notNull().unique(),
    /** The role the holder receives. Chosen by the admin, never by the person accepting. */
    role: text('role').notNull().$type<'admin' | 'member' | 'contractor'>(),
    /** Hints, not identity. Nothing verifies either; they exist so a list of invites is readable. */
    handleHint: text('handle_hint'),
    emailHint: text('email_hint'),
    note: text('note'),
    createdBy: uuid('created_by').references(() => principal.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedPrincipalId: uuid('accepted_principal_id').references(() => principal.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [index('invite_open').on(t.createdAt)],
);

/**
 * A contractor's write access to one subtree.
 *
 * `nodeId` is identity and `path` is the address the check reads; both are stored so that the
 * authorizer needs no join and a subtree move can repair the address. `read` is not grantable:
 * contractors read everything already, so a grant only ever adds capability and there is no
 * precedence rule to get wrong.
 */
export const pathGrant = pgTable(
  'path_grant',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    principalId: uuid('principal_id')
      .notNull()
      .references(() => principal.id, { onDelete: 'cascade' }),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => node.id, { onDelete: 'cascade' }),
    path: ltree('path').notNull(),
    actions: text('actions').array().notNull().$type<('write' | 'post' | 'assign' | 'admin')[]>(),
    note: text('note'),
    grantedBy: uuid('granted_by').references(() => principal.id, { onDelete: 'set null' }),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('path_grant_principal_id_node_id_key').on(t.principalId, t.nodeId),
    index('path_grant_node').on(t.nodeId),
  ],
);

// ---------------------------------------------------------------------------
// Chat (migration 0005)
// ---------------------------------------------------------------------------

/**
 * A resolved `#path` mention: one row per (message, referenced node).
 *
 * References are bidirectional by design (§2) — the message is visible from the node it names
 * and vice versa — which is why this is indexed from both ends. `refText` keeps the token as it
 * was typed, so a mention of a since-renamed node still renders what the author wrote.
 */
export const messageReference = pgTable(
  'message_reference',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    messageId: uuid('message_id')
      .notNull()
      .references(() => message.id, { onDelete: 'cascade' }),
    /** == `message.channel_id`, denormalised so an inbound read needs no join to `message`. */
    sourceChannelId: uuid('source_channel_id')
      .notNull()
      .references(() => node.id, { onDelete: 'cascade' }),
    targetNodeId: uuid('target_node_id')
      .notNull()
      .references(() => node.id, { onDelete: 'cascade' }),
    /** The token as typed, `#` and all. */
    refText: text('ref_text').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('message_reference_message_id_target_node_id_key').on(t.messageId, t.targetNodeId),
    index('message_reference_target').on(t.targetNodeId, t.createdAt),
    index('message_reference_source').on(t.sourceChannelId, t.createdAt),
  ],
);

/**
 * A per-principal read cursor into one channel.
 *
 * `lastReadAt` is the authority — the unread count is a timestamp comparison with no join, and
 * it stays correct when the message that was last read is later soft-deleted.
 * `lastReadMessageId` serves "jump to the first unread" and is allowed to go null.
 */
export const channelRead = pgTable(
  'channel_read',
  {
    channelId: uuid('channel_id')
      .notNull()
      .references(() => node.id, { onDelete: 'cascade' }),
    principalId: uuid('principal_id')
      .notNull()
      .references(() => principal.id, { onDelete: 'cascade' }),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }).notNull(),
    lastReadMessageId: uuid('last_read_message_id').references(() => message.id, {
      onDelete: 'set null',
    }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.principalId] }),
    index('channel_read_principal').on(t.principalId),
  ],
);

// ---------------------------------------------------------------------------
// Proposals (migration 0006)
// ---------------------------------------------------------------------------

/**
 * A destructive operation an agent asked for and a human has not yet answered.
 *
 * The gate that produces these rows lives in `packages/core` — inside the operation functions, so
 * that every adapter and every composite call path inherits it — and is keyed on
 * `principal.kind = 'agent'`. See migration 0006 G3 for which operations are gated and why, and
 * `packages/core/src/proposals.ts` for the registry that decides.
 *
 * `targetPath` and `targetArchived` are a snapshot of what the human read, not a general
 * concurrency token: they are the two facts whose change would make approving apply something
 * other than what was described.
 */
export const proposal = pgTable(
  'proposal',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The node the operation targets. Every read scopes by this. */
    nodeId: uuid('node_id')
      .notNull()
      .references(() => node.id, { onDelete: 'cascade' }),
    /** A key in the proposals registry. Text, not an enum: a plugin will add one. */
    operation: text('operation').notNull(),
    /** The verbatim service input, re-parsed through the operation's schema before it is applied. */
    params: jsonb('params')
      .notNull()
      .default(sql`'{}'::jsonb`)
      .$type<Record<string, unknown>>(),
    status: text('status')
      .notNull()
      .default('pending')
      .$type<'pending' | 'approved' | 'rejected' | 'withdrawn' | 'applied' | 'failed'>(),
    proposedBy: uuid('proposed_by')
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    targetPath: ltree('target_path').notNull(),
    targetArchived: boolean('target_archived').notNull().default(false),
    decidedBy: uuid('decided_by').references(() => principal.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionNote: text('decision_note'),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    /** Whatever the underlying call returned, JSON-shaped. */
    result: jsonb('result').$type<Record<string, unknown> | null>(),
    /** Set only on `failed`. An execution that raised leaves a record, not a log line. */
    error: text('error'),
    /** The announcement in the target node's channel. Nullable: the proposal is the authority. */
    messageId: uuid('message_id').references(() => message.id, { onDelete: 'set null' }),
  },
  (t) => [
    index('proposal_pending_node').on(t.nodeId, t.createdAt),
    index('proposal_pending_proposer').on(t.proposedBy, t.createdAt),
    index('proposal_created').on(t.createdAt),
  ],
);

export type ProposalRow = typeof proposal.$inferSelect;

export type ApiTokenRow = typeof apiToken.$inferSelect;
export type IdempotencyKeyRow = typeof idempotencyKey.$inferSelect;

export type InstanceClaimRow = typeof instanceClaim.$inferSelect;
export type PrincipalCredentialRow = typeof principalCredential.$inferSelect;
export type SessionRow = typeof session.$inferSelect;
export type InviteRow = typeof invite.$inferSelect;
export type PathGrantRow = typeof pathGrant.$inferSelect;
export type MessageRow = typeof message.$inferSelect;
export type MessageReferenceRow = typeof messageReference.$inferSelect;
export type ChannelReadRow = typeof channelRead.$inferSelect;

export type NodeRow = typeof node.$inferSelect;
export type NodeInsert = typeof node.$inferInsert;
export type EventRow = typeof event.$inferSelect;
export type EdgeRow = typeof edge.$inferSelect;
export type WorkflowRow = typeof workflow.$inferSelect;
export type WorkflowStateRow = typeof workflowState.$inferSelect;
export type PrincipalRow = typeof principal.$inferSelect;
export type NodeFacetRow = typeof nodeFacet.$inferSelect;
export type PathAliasRow = typeof pathAlias.$inferSelect;
