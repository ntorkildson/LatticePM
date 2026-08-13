import { z } from 'zod';
import { edgeKindSchema } from './edge.js';
import { nodeSchema, stateRollupSchema } from './node.js';
import { cursorPageFields, pageQueryFields } from './page.js';
import {
  nodeRefSchema,
  pathSchema,
  slugSchema,
  stateCategorySchema,
  uuidSchema,
} from './primitives.js';

/**
 * Lenses: a saved query that IS a node (§4).
 *
 * `lens.id REFERENCES node(id)`, so a lens has a path, a channel, a conversation, permissions,
 * and a place in the tree exactly like a task does. That is the entire point and it is why this
 * file models a lens as *a node plus three fields* rather than as a record with a title: a
 * cross-cutting concern like "UI" gets a home and a conversation instead of being a transient
 * filter somebody re-types every morning. If the only place to discuss all UI work were a
 * filtered list with no comment box, people would go back to making `UI` a branch of the tree,
 * which is the failure this mechanism exists to prevent.
 *
 * THREE DECISIONS ARE ENCODED BELOW AND EACH ONE HAD AN ALTERNATIVE.
 *
 *   1. `Lens` CARRIES ITS NODE, it does not restate it. A flat shape with `id`, `path`, `title`,
 *      and `state` copied out of `node` would put a second definition of a node's identity on the
 *      wire, and the two would disagree the first time somebody renamed one. `lens.node.id` IS
 *      the lens id, and every list of lenses arrives ready to render — path, title, state,
 *      resolved facets — with no second read.
 *
 *   2. `compiled` IS NOT ON THE WIRE. The column exists (`lens.compiled`) and it is real: the
 *      planner reads it instead of re-parsing on every evaluation. But it is a *cache of a pure
 *      function of `query`*, and every client already ships the function — `parseQuery` from
 *      `@lattice/search` is the same code in the browser, the server, and the MCP process.
 *      Publishing the AST would create a second thing that can be stale and a second thing a
 *      client might edit. A client that wants the tree parses the source.
 *
 *   3. `group_by` IS PARSED, NOT A FREE STRING. The column comment in `0001_init.sql` names three
 *      forms — `state`, `facet:<key>`, `path:<n>` — and a `text` column that accepts anything
 *      means every reader re-invents the split and one of them gets `path:0` or `facet:` wrong.
 *      So the *domain* value is a discriminated union and the *stored and transported* value is
 *      the expression, validated on the way in. One grammar, defined here, used by the service,
 *      the routes, the SDK, and the MCP tools.
 */

// ---------------------------------------------------------------------------
// group_by
// ---------------------------------------------------------------------------

/**
 * How deep `path:<n>` may group.
 *
 * Eight is not a limit anybody will reach on purpose: grouping by more segments than a tree is
 * deep produces one group per node, which is a list with headings. The bound exists so a hostile
 * or mistyped value cannot ask Postgres to build an unbounded `subpath` expression.
 */
export const LENS_GROUP_BY_MAX_DEPTH = 8;

/**
 * A lens's grouping, parsed.
 *
 * `state` groups by the literal workflow state — never by category, because the categories are
 * already the rollup and grouping by them would make every group's rollup a single number.
 * `facet` groups by the values of one facet key, read from `node.facets_resolved`, which means a
 * node inherits its group from an ancestor exactly as it inherits the facet. `path` groups by the
 * first `depth` segments, which is what turns "all UI work" into "UI work in Inventory, in
 * Combat, in Build" — the worked example in §4.
 */
export const lensGroupBySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('state') }),
  z.object({ kind: z.literal('facet'), key: z.string().min(1).max(64) }),
  z.object({
    kind: z.literal('path'),
    depth: z.number().int().min(1).max(LENS_GROUP_BY_MAX_DEPTH),
  }),
]);
export type LensGroupBy = z.infer<typeof lensGroupBySchema>;

/** The stored and transported form: `state`, `facet:discipline`, `path:2`. */
export function formatLensGroupBy(groupBy: LensGroupBy): string {
  switch (groupBy.kind) {
    case 'state':
      return 'state';
    case 'facet':
      return `facet:${groupBy.key}`;
    case 'path':
      return `path:${groupBy.depth}`;
  }
}

const FACET_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Parse a `group_by` expression, or return null.
 *
 * Null rather than a throw because this is called from a Zod refinement, from the service, and
 * from a reader of a row that predates the validation — three callers with three different ideas
 * of what to do about a bad value, and only the first two of them are errors.
 */
export function parseLensGroupBy(expression: string): LensGroupBy | null {
  const text = expression.trim();
  if (text === 'state') return { kind: 'state' };

  const separator = text.indexOf(':');
  if (separator === -1) return null;
  const prefix = text.slice(0, separator);
  const value = text.slice(separator + 1);

  if (prefix === 'facet') {
    return FACET_KEY_PATTERN.test(value) ? { kind: 'facet', key: value } : null;
  }
  if (prefix === 'path') {
    if (!/^\d+$/.test(value)) return null;
    const depth = Number(value);
    if (depth < 1 || depth > LENS_GROUP_BY_MAX_DEPTH) return null;
    return { kind: 'path', depth };
  }
  return null;
}

/**
 * The expression as it travels: a string, validated against the grammar above.
 *
 * A string rather than the union on the wire because that is what the column holds and what the
 * design doc writes in its worked example (`group_by: path:2`). The union is what code branches
 * on, and `parseLensGroupBy` is the one door between them.
 */
export const lensGroupByExprSchema = z
  .string()
  .min(1)
  .max(80)
  .refine((value) => parseLensGroupBy(value) !== null, {
    message: `group_by must be 'state', 'facet:<key>', or 'path:<n>' with n between 1 and ${LENS_GROUP_BY_MAX_DEPTH}`,
  });

// ---------------------------------------------------------------------------
// The lens itself
// ---------------------------------------------------------------------------

export const lensSchema = z.object({
  /**
   * The node this lens IS. `node.id` is the lens id; `node.path` is where it lives in the tree.
   *
   * Not a `nodeId` field beside a duplicated title. See decision 1 in the header.
   */
  node: nodeSchema,
  /** Source syntax, in the one query language (§6.4). User-editable, re-compiled on every write. */
  query: z.string().min(1).max(2000),
  /** Null means one flat list. */
  groupBy: lensGroupBySchema.nullable(),
  /** Pinned lenses are the ones a client offers in its sidebar. A preference, not a permission. */
  pinned: z.boolean(),
});
export type Lens = z.infer<typeof lensSchema>;

/**
 * Creating a lens.
 *
 * The node-shaped fields are the ones `createNodeInput` takes, minus `kind` — a lens is
 * `kind: 'lens'` by construction and letting a caller pass something else would produce a `lens`
 * row hanging off a task. `state` and `workflowId` are absent for the same reason: a lens has no
 * workflow of its own worth choosing, so it takes its kind's, like every other node.
 */
export const createLensInputSchema = z.object({
  /** Omit for a root. `Lens.UI` in the worked example is a child of a `Lens` area. */
  parent: nodeRefSchema.optional(),
  title: z.string().min(1).max(500),
  slug: slugSchema.optional(),
  /** Rejected with a diagnostic if it does not parse. A lens that cannot compile is not saved. */
  query: z.string().min(1).max(2000),
  groupBy: lensGroupByExprSchema.nullish(),
  pinned: z.boolean().optional(),
  objective: z.string().max(2000).optional(),
  body: z.string().optional(),
});
export type CreateLensInput = z.infer<typeof createLensInputSchema>;

/**
 * Updating a lens: the three fields that are the lens rather than the node.
 *
 * Title, objective, body, assignee, and state are a node's fields and are patched through
 * `PATCH /nodes/:ref` — there is one node-patch path and a second one that happened to live
 * under `/lenses` would be a second set of rules to keep in step. Moving or renaming a lens is
 * `POST /nodes/:ref/move`, gate and alias included, because a lens's path is a real address.
 */
export const updateLensInputSchema = z
  .object({
    query: z.string().min(1).max(2000).optional(),
    /** `null` clears the grouping. Omitted leaves it alone; the two are different requests. */
    groupBy: lensGroupByExprSchema.nullish(),
    pinned: z.boolean().optional(),
  })
  .refine(
    (input) =>
      input.query !== undefined || input.groupBy !== undefined || input.pinned !== undefined,
    'updateLens requires query, groupBy, or pinned',
  );
export type UpdateLensInput = z.infer<typeof updateLensInputSchema>;

export const listLensesQuerySchema = z.object({
  /** Only the pinned ones — what a sidebar asks for. */
  pinnedOnly: z.boolean().default(false),
  includeArchived: z.boolean().default(false),
});
export type ListLensesQuery = z.infer<typeof listLensesQuerySchema>;

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/**
 * One edge on a result row, flattened for rendering.
 *
 * Kind, direction, and enough of the node at the other end to draw it — title, path, and
 * `stateCategory`, which is what decides whether a blocker is still blocking. This is here so a
 * client can render a lens result with its dependencies without a request per row: the rows are
 * already being fetched and the edges are one indexed query over the page's ids.
 *
 * `stateCategory` and never `state`: a lens spans disciplines, so the other end of an edge is
 * routinely in a workflow the reader has never seen. `state` travels too, for a tooltip.
 */
export const lensEdgeRefSchema = z.object({
  edgeId: uuidSchema,
  kind: edgeKindSchema,
  /** `out` = this row is the edge's source; `in` = this row is its destination. */
  direction: z.enum(['in', 'out']),
  /** The node at the other end. */
  nodeId: uuidSchema,
  path: pathSchema,
  title: z.string(),
  state: z.string(),
  stateCategory: stateCategorySchema,
  note: z.string().nullable(),
});
export type LensEdgeRef = z.infer<typeof lensEdgeRefSchema>;

/** The bucket a node with no value for the grouping key falls into. */
export const LENS_GROUP_NONE = '';
/** What a client shows for `LENS_GROUP_NONE`. Defined here so every surface says the same thing. */
export const LENS_GROUP_NONE_LABEL = '(none)';

export const lensGroupSchema = z.object({
  /** The literal state, facet value, or path prefix. `LENS_GROUP_NONE` for "no value". */
  key: z.string(),
  /** What to render. Equal to `key` except for the empty bucket. */
  label: z.string(),
  /** Over the whole match set, not the page. */
  rollup: stateRollupSchema,
});
export type LensGroup = z.infer<typeof lensGroupSchema>;

export const lensRowSchema = z.object({
  node: nodeSchema,
  /** Handles, not ids: a lens result is read by people and by agents writing prose. */
  assignee: z.string().nullable(),
  pm: z.string().nullable(),
  /**
   * Which groups this row belongs to. Empty when the lens does not group.
   *
   * A LIST, because facets are multi-valued: a node tagged `discipline:art` and `discipline:eng`
   * appears under both headings, and a group's count can therefore exceed the number of distinct
   * rows. `state` and `path` always produce exactly one entry.
   */
  groups: z.array(z.string()),
  edges: z.array(lensEdgeRefSchema),
});
export type LensRow = z.infer<typeof lensRowSchema>;

export const lensEvaluationSchema = z.object({
  /** The saved lens, or null when the query was supplied inline. */
  lens: lensSchema.nullable(),
  /**
   * The query that actually ran, in source syntax.
   *
   * Not the query as typed: `lens:` references are expanded and the implicit `-kind:lens` is
   * added before this is rendered, so what a reader sees is what was evaluated. A lens whose
   * results surprise somebody is debugged by reading this line.
   */
  query: z.string(),
  groupBy: lensGroupBySchema.nullable(),
  rows: z.array(lensRowSchema),
  /** Counts by state category over the whole match set. Never by literal state. */
  rollup: stateRollupSchema,
  /** Null when the lens does not group. Ordered by count descending, then key. */
  groups: z.array(lensGroupSchema).nullable(),
  /**
   * Clauses that could not be evaluated, in source syntax.
   *
   * Empty is the normal case. Non-empty means those clauses were NOT applied — the rows, the
   * rollup, and the groups all describe the set the remaining clauses select, which is a superset
   * of what was asked for. A client must say so rather than present the result as an answer; the
   * contract is the same one `ResultBatch.unsupported` states in `@lattice/search`.
   */
  unsupported: z.array(z.string()),
  ...cursorPageFields,
});
export type LensEvaluation = z.infer<typeof lensEvaluationSchema>;

/**
 * What `GET /lenses/:ref/evaluate` accepts.
 *
 * `includeArchived` is off by default, like every other read in the system — with one automatic
 * exception the service applies: a query that says `is:archived` or `has:archived` turns it on by
 * itself, because a lens whose whole purpose is to list archived work returning nothing would be
 * a filter silently fighting a filter.
 */
export const evaluateLensQuerySchema = z.object({
  ...pageQueryFields,
  includeArchived: z.boolean().default(false),
});
export type EvaluateLensQuery = z.infer<typeof evaluateLensQuerySchema>;
