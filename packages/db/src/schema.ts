import {
  bigint,
  boolean,
  index,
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
  kind: text('kind').notNull().$type<'human' | 'agent' | 'service'>(),
  handle: text('handle').notNull().unique(),
  displayName: text('display_name').notNull(),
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
    assigneeId: uuid('assignee_id').references(() => principal.id),
    sortKey: text('sort_key').notNull(),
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
  ],
);

export const channel = pgTable('channel', {
  /** channel.id IS node.id. There is no separate identifier and nothing to keep in sync. */
  id: uuid('id')
    .primaryKey()
    .references(() => node.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Facets
// ---------------------------------------------------------------------------

export const facetKey = pgTable('facet_key', {
  key: text('key').primaryKey(),
  valueType: text('value_type').notNull().default('enum'),
  multi: boolean('multi').notNull().default(true),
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
    /** Reserved for §7.5 scopes. Nothing reads it yet, and nothing pretends to enforce it. */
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

export type ApiTokenRow = typeof apiToken.$inferSelect;
export type IdempotencyKeyRow = typeof idempotencyKey.$inferSelect;

export type NodeRow = typeof node.$inferSelect;
export type NodeInsert = typeof node.$inferInsert;
export type EventRow = typeof event.$inferSelect;
export type EdgeRow = typeof edge.$inferSelect;
export type WorkflowRow = typeof workflow.$inferSelect;
export type WorkflowStateRow = typeof workflowState.$inferSelect;
export type PrincipalRow = typeof principal.$inferSelect;
export type NodeFacetRow = typeof nodeFacet.$inferSelect;
export type PathAliasRow = typeof pathAlias.$inferSelect;
