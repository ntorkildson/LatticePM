import { z } from 'zod';
import {
  nodeRefSchema,
  pathSchema,
  slugSchema,
  stateCategorySchema,
  uuidSchema,
} from './primitives.js';
import { stateKeySchema } from './workflow.js';

export const nodeSchema = z.object({
  id: uuidSchema,
  /** NULL for a root. Multiple roots are supported and expected; see docs/taxonomy.md. */
  parentId: uuidSchema.nullable(),
  path: pathSchema,
  slug: slugSchema,
  title: z.string().min(1),
  kind: z.string().min(1),
  /** The workflow this node's `state` is drawn from. Resolved at create time, then fixed. */
  workflowId: uuidSchema,
  /** A state key belonging to `workflowId`. Enforced by a composite foreign key. */
  state: stateKeySchema,
  /** Denormalised from the workflow state's category. Cannot disagree with `state`. */
  stateCategory: stateCategorySchema,
  progress: z.number().int().min(0).max(100).nullable(),
  objective: z.string().nullable(),
  body: z.string().nullable(),
  ext: z.record(z.unknown()),
  /**
   * The owner.
   *
   * The column is called `assignee_id` and predates the vocabulary; M3 fixed the meaning rather
   * than the name, because renaming a column that every adapter, every event payload, and the
   * search corpus already speak would be a rename with nothing to show for it.
   */
  assigneeId: uuidSchema.nullable(),
  /**
   * The PM: who is driving this node, as against who owns it. Added in migration 0006.
   *
   * A second column, not a generalised assignment table — see 0006 G2. Both fields accept a
   * principal of any `kind`, so an agent can be an owner or a PM exactly as a human can; nothing
   * in the authorization path asks what kind of thing an assignment points at.
   *
   * Setting either one requires the `assign` verb, not `write`. That is what the verb exists for,
   * and M3 is the milestone in which it acquired call sites.
   */
  pmId: uuidSchema.nullable(),
  sortKey: z.string().min(1),
  facetsResolved: z.record(z.array(z.string())),
  createdBy: uuidSchema.nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  archivedAt: z.date().nullable(),
});
export type Node = z.infer<typeof nodeSchema>;

export const createNodeInputSchema = z.object({
  /** Omit for a root node. D1: nothing in the system requires a particular root to exist. */
  parent: nodeRefSchema.optional(),
  title: z.string().min(1).max(500),
  /** Derived from `title` when omitted. */
  slug: slugSchema.optional(),
  kind: z.string().min(1),
  /** Overrides the workflow the node kind would otherwise supply. */
  workflowId: uuidSchema.optional(),
  /** Must belong to the resolved workflow. Defaults to that workflow's initial state. */
  state: stateKeySchema.optional(),
  objective: z.string().max(2000).optional(),
  body: z.string().optional(),
  ext: z.record(z.unknown()).optional(),
  /** The owner. Supplying either this or `pmId` makes creation require `assign` as well as `write`. */
  assigneeId: uuidSchema.optional(),
  pmId: uuidSchema.optional(),
});
export type CreateNodeInput = z.infer<typeof createNodeInputSchema>;

/**
 * What a move changes, without the node it changes.
 *
 * Split out from `moveNodeInputSchema` because the HTTP adapter takes the node from the URL and
 * the rest from the body, and `.omit()` is unavailable once `.refine()` has wrapped an object.
 * One definition, two assemblies.
 */
export const moveNodeFieldsSchema = z.object({
  /**
   * The new parent. Omit to keep the current parent. Pass `null` explicitly to promote the
   * node to a root — D1 allows any number of roots, so this is a normal operation.
   */
  newParent: nodeRefSchema.nullable().optional(),
  /** The new last path segment. Omit to keep the current slug. */
  newSlug: slugSchema.optional(),
  /**
   * The node's new position among its siblings, as a fractional index.
   *
   * Compute it with `sortKeyBetween(before, after)` from the keys either side of the drop
   * position. Omitted, the node keeps the key it has — which is what a plain reparent wants,
   * since the key is only ever compared within one parent.
   */
  sortKey: z.string().min(1).max(255).optional(),
});

const MOVE_REQUIRES_A_CHANGE = 'moveNode requires newParent, newSlug, or sortKey';
const movesSomething = (input: {
  newParent?: unknown;
  newSlug?: unknown;
  sortKey?: unknown;
}): boolean =>
  input.newParent !== undefined || input.newSlug !== undefined || input.sortKey !== undefined;

/** The body of `POST /nodes/:ref/move`; the node comes from the URL. */
export const moveNodeBodySchema = moveNodeFieldsSchema.refine(
  movesSomething,
  MOVE_REQUIRES_A_CHANGE,
);

export const moveNodeInputSchema = moveNodeFieldsSchema
  .extend({ node: nodeRefSchema })
  .refine(movesSomething, MOVE_REQUIRES_A_CHANGE);
export type MoveNodeInput = z.infer<typeof moveNodeInputSchema>;

export const renameNodeInputSchema = z.object({
  node: nodeRefSchema,
  newSlug: slugSchema.optional(),
  title: z.string().min(1).max(500).optional(),
});
export type RenameNodeInput = z.infer<typeof renameNodeInputSchema>;

export const setStateInputSchema = z.object({
  node: nodeRefSchema,
  state: stateKeySchema,
});
export type SetStateInput = z.infer<typeof setStateInputSchema>;

export const archiveNodeInputSchema = z.object({
  node: nodeRefSchema,
  /** Archive descendants too. §7.2 calls archive "subtree-aware"; this is that switch. */
  includeDescendants: z.boolean().default(true),
});
export type ArchiveNodeInput = z.infer<typeof archiveNodeInputSchema>;

/**
 * Undo an archive.
 *
 * No `includeDescendants`: the set restored is the set that one archive call created, identified
 * by the `archived_at` those rows share, so there is nothing for a caller to choose.
 */
export const unarchiveNodeInputSchema = z.object({ node: nodeRefSchema });
export type UnarchiveNodeInput = z.infer<typeof unarchiveNodeInputSchema>;

/** Counts of descendants by state category. Every category is present, zero-filled. */
export const stateRollupSchema = z.object({
  open: z.number().int().min(0),
  active: z.number().int().min(0),
  blocked: z.number().int().min(0),
  done: z.number().int().min(0),
  dropped: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type StateRollup = z.infer<typeof stateRollupSchema>;

export const subtreeNodeSchema = z.object({
  node: nodeSchema,
  depth: z.number().int().min(0),
  childCount: z.number().int().min(0),
  /** Rollup over all descendants, excluding the node itself. */
  rollup: stateRollupSchema,
});
export type SubtreeNode = z.infer<typeof subtreeNodeSchema>;

export const getSubtreeOptionsSchema = z.object({
  /** Levels below the root to include. 0 returns the root alone. */
  depth: z.number().int().min(0).max(32).default(3),
  includeArchived: z.boolean().default(false),
});
export type GetSubtreeOptions = z.infer<typeof getSubtreeOptionsSchema>;

export const listChildrenOptionsSchema = z.object({
  includeArchived: z.boolean().default(false),
});
export type ListChildrenOptions = z.infer<typeof listChildrenOptionsSchema>;

/** Result of resolving a possibly-stale path (§7.3). */
export const resolvedNodeSchema = z.object({
  node: nodeSchema,
  /** True when the caller's path was an alias; the HTTP adapter turns this into a 308. */
  viaAlias: z.boolean(),
  /** The path the caller supplied, when it differed from the canonical one. */
  requestedPath: pathSchema.nullable(),
});
export type ResolvedNode = z.infer<typeof resolvedNodeSchema>;
