import { asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { lens, node, type Executor, type NodeRow } from '@lattice/db';
import {
  LENS_GROUP_NONE,
  LENS_GROUP_NONE_LABEL,
  STATE_CATEGORIES,
  formatLensGroupBy,
  parseLensGroupBy,
  pathSchema,
  uuidSchema,
  type CreateLensInput,
  type EvaluateLensQuery,
  type Lens,
  type LensEdgeRef,
  type LensEvaluation,
  type LensGroup,
  type LensGroupBy,
  type LensRow,
  type ListLensesQuery,
  type Node,
  type NodeRef,
  type StateCategory,
  type StateRollup,
  type UpdateLensInput,
} from '@lattice/schema';
import {
  Params,
  QuerySyntaxError,
  and as andQuery,
  formatQuery,
  not as notQuery,
  or as orQuery,
  parseQueryStrict,
  planQuery,
  queryContains,
  type Query,
} from '@lattice/search';
import { authorize, rowToNode, type OperationContext } from './context.js';
import { CycleError, NotFoundError, ValidationError } from './errors.js';
import { appendEvent } from './events.js';
import { keysetAnchor, pageFetchLimit, pagePosition, toPage } from './pagination.js';
import { archiveNode, createNode, resolveNodeRef, type ArchivedNodes } from './nodes.js';

/**
 * Lenses: a saved query that IS a node (§4).
 *
 * `lens.id REFERENCES node(id)`. That single line is the feature: a lens has a path, a channel, a
 * conversation, an inbox, permissions, and a place in the tree, because it is a node with three
 * extra columns rather than a saved filter in a preferences blob. A cross-cutting concern like
 * "UI" gets a home, and "we should standardise the icon grid metrics" gets said once in the lens
 * channel instead of three times in three feature channels.
 *
 * WHAT IS HERE AND WHAT IS DELIBERATELY NOT
 *
 * There is no second node-creation path, no second archive path, and no second rename path. A
 * lens is created by `createNode(kind: 'lens')` plus one INSERT in the same transaction, and it
 * is archived by `archiveNode`. That means it inherits the channel, the `node.created` event, the
 * slug rules, the alias-writing move, the proposal gate, and — since migration 0007 — facet
 * inheritance, all without this file knowing about any of them. The consequence worth stating
 * out loud, because it was checked rather than assumed: **archiving a lens IS gated for agents**,
 * because `archiveNode` gates unconditionally. An agent that asks to delete a lens gets a
 * proposal, which is right — a lens's channel is a conversation, and archiving it takes the
 * conversation with it.
 *
 * `updateLens` is NOT gated. Changing a query changes what a view shows and nothing else; it is
 * visible the moment somebody looks and is undone by changing it back, which is the test §8.5
 * sets ("could a human cheaply tell by looking that it happened").
 *
 * THE EVALUATOR IS THE SUBSTANTIVE PART, and four decisions in it are load-bearing:
 *
 *   E1  ROLLUPS ARE BY `state_category`, NEVER BY `state`. A lens spans disciplines by
 *       construction — that is what a lens is for — so an art node in `blockout` and an
 *       engineering node in `in_review` have to count as the same thing. The five categories are
 *       fixed by construction (D2) and the literal states are studio vocabulary. `group_by:
 *       state` groups by the literal state and *rolls each group up by category*, which is the
 *       only combination that reads correctly on a mixed-discipline set.
 *
 *   E2  ROLLUPS COVER THE WHOLE MATCH SET, THE ROWS ARE A PAGE. A count computed from the page
 *       would say "3 blocked" on page one and "5 blocked" on page two, which is a summary that
 *       lies — the thing a summary must never do. So there are three queries against one
 *       predicate: the aggregate, the group aggregate, and the page.
 *
 *   E3  A CLAUSE THAT CANNOT BE PUSHED IS REPORTED, NOT APPLIED. `planQuery` splits the AST into
 *       a SQL predicate and a JS residual; for the node corpus the only clause that ever lands in
 *       the residual is `regex`, which cannot be pushed because Postgres regular expressions are
 *       POSIX and this language's are JavaScript's. The alternative — fetch candidates and
 *       re-check the residual in JavaScript, which is what `PgMessageProvider` does — was
 *       rejected HERE for a reason specific to this read: it would make the rows a filtered
 *       subset of the set the rollups counted, so a lens would show nine rows under a heading
 *       that said twelve. A lens that says "I could not apply `/FX_[A-Z]+/`" is honest; a lens
 *       whose counts disagree with its own list is not. The clauses come back in `unsupported`,
 *       the same contract `ResultBatch.unsupported` states, and the rows, the rollup, and the
 *       groups all describe exactly the set the pushed predicate selects.
 *
 *   E4  RESULTS EXCLUDE LENSES UNLESS THE QUERY ASKS FOR THEM. See `EXCLUDE_LENSES` below.
 */

/**
 * How deep a chain of `lens:` references may go.
 *
 * A cycle is caught by identity and reported by name, so this bound is not the cycle defence —
 * it is the defence against a legitimately absurd chain, and against a future where two lenses
 * reference each other through some path this code has not thought of. Eight is far past any
 * honest use; a lens that stands on eight other lenses is a lens nobody can read.
 */
const MAX_LENS_DEPTH = 8;

/**
 * The clause every lens evaluation gets unless it asks not to (E4).
 *
 * A lens that lists other lenses as work is noise: lenses are how you look at the tree, not
 * things in it, and "all UI work" listing the UI lens itself is the same category error as a
 * folder appearing inside its own search results. So `-kind:lens` is appended to every evaluated
 * query — UNLESS the query mentions `kind:lens` anywhere, including inside a lens it references,
 * in which case somebody has explicitly asked about lenses and gets them.
 *
 * "Anywhere, including inside a referenced lens" is a real choice: the check runs on the EXPANDED
 * query, so a lens over other lenses stays a lens over other lenses when someone builds on it.
 * The narrower rule — look only at the text the caller typed — would make `lens:Lens.AllLenses`
 * return nothing, which is a rule that is technically defensible and practically baffling.
 */
const EXCLUDE_LENSES: Query = {
  op: 'not',
  term: { op: 'field', field: 'kind', cmp: 'eq', value: 'lens' },
};

const LENS_KIND = 'lens';

// ---------------------------------------------------------------------------
// Compiling
// ---------------------------------------------------------------------------

/**
 * Source syntax to AST, or a clean validation error.
 *
 * `parseQueryStrict` exists for exactly this (`parse.ts`: "lens compilation, mostly"): the
 * forgiving parser drops a term it cannot understand and keeps going, which is right for a search
 * box being typed into and wrong for a query somebody is about to SAVE. A lens whose stored
 * source and stored AST disagree about one term is a lens that quietly returns the wrong rows
 * forever, so a syntax error refuses the write.
 *
 * The diagnostics travel in `details` with their source offsets, so a client can underline the
 * offending token rather than reprinting the message.
 */
function compileLensQuery(source: string): Query {
  try {
    return parseQueryStrict(source);
  } catch (error) {
    if (error instanceof QuerySyntaxError) {
      throw new ValidationError(`lens query does not parse: ${error.message}`, {
        query: source,
        errors: error.errors.map((e) => ({
          code: e.code,
          message: e.message,
          start: e.start,
          end: e.end,
          ...(e.hint === undefined ? {} : { hint: e.hint }),
        })),
      });
    }
    throw error;
  }
}

function parseGroupByOrThrow(expression: string): LensGroupBy {
  const parsed = parseLensGroupBy(expression);
  if (parsed === null) {
    // The Zod schema refuses this first; this is the guard for a caller inside the package and
    // for a row written before the refinement existed.
    throw new ValidationError(
      `'${expression}' is not a group_by: use 'state', 'facet:<key>', or 'path:<n>'`,
      { groupBy: expression },
    );
  }
  return parsed;
}

/** The AST as stored, or re-derived from the source when the stored copy is unusable. */
function storedQuery(row: { query: string; compiled: unknown }): Query {
  const compiled = row.compiled;
  if (
    typeof compiled === 'object' &&
    compiled !== null &&
    typeof (compiled as Query).op === 'string'
  ) {
    return compiled as Query;
  }
  // A `lens` row inserted before this module existed carries the column's `'{}'::jsonb` default.
  // Re-parsing costs microseconds and is exactly what produced the cache in the first place, so
  // falling back is strictly better than refusing to evaluate a row somebody can see.
  return compileLensQuery(row.query);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

interface LensRowRecord {
  query: string;
  compiled: unknown;
  groupBy: string | null;
  pinned: boolean;
}

/**
 * Takes the domain `Node`, not the row.
 *
 * `resolveNodeRef` already ran `rowToNode` on the row it read, so every caller here has one in
 * hand; asking for a `NodeRow` instead would mean a second SELECT of a row this transaction has
 * just read, purely to hand it back to the same mapper.
 */
function toLens(lensNode: Node, lensRow: LensRowRecord): Lens {
  return {
    node: lensNode,
    query: lensRow.query,
    groupBy: lensRow.groupBy === null ? null : parseLensGroupBy(lensRow.groupBy),
    pinned: lensRow.pinned,
  };
}

async function loadLensRow(exec: Executor, nodeId: string): Promise<LensRowRecord | undefined> {
  const [row] = await exec.select().from(lens).where(eq(lens.id, nodeId)).limit(1);
  return row;
}

/** Resolve a ref to a node that is actually a lens, with a message that says which half failed. */
async function resolveLens(
  ctx: OperationContext,
  ref: NodeRef,
): Promise<{ node: Node; row: LensRowRecord }> {
  const resolved = await resolveNodeRef(ctx.exec, ref);
  const row = await loadLensRow(ctx.exec, resolved.node.id);
  if (row === undefined) {
    throw new NotFoundError(`'${resolved.node.path}' is a ${resolved.node.kind}, not a lens`, {
      nodeId: resolved.node.id,
      path: resolved.node.path,
      kind: resolved.node.kind,
    });
  }
  return { node: resolved.node, row };
}

export async function getLens(ctx: OperationContext, ref: NodeRef): Promise<Lens> {
  const { node: lensNode, row } = await resolveLens(ctx, ref);
  authorize(ctx, 'read', lensNode);
  return toLens(lensNode, row);
}

async function requireNodeRow(exec: Executor, id: string): Promise<NodeRow> {
  const [row] = await exec.select().from(node).where(eq(node.id, id)).limit(1);
  if (!row) throw new NotFoundError(`node ${id} not found`, { id });
  return row;
}

/**
 * Every lens, in path order.
 *
 * Unpaginated for the reason `page.ts` gives: the length is bounded by how many concerns somebody
 * named on purpose. Path order rather than creation order because a lens's path is where it lives
 * and a sidebar renders the tree.
 */
export async function listLenses(ctx: OperationContext, query: ListLensesQuery): Promise<Lens[]> {
  authorize(ctx, 'read', null);

  const conditions: SQL[] = [];
  if (query.pinnedOnly) conditions.push(sql`${lens.pinned}`);
  if (!query.includeArchived) conditions.push(sql`${node.archivedAt} IS NULL`);

  const rows = await ctx.exec
    .select({ node, lens })
    .from(lens)
    .innerJoin(node, eq(node.id, lens.id))
    .where(conditions.length === 0 ? sql`true` : sql.join(conditions, sql` AND `))
    .orderBy(asc(node.path));

  return rows.map((row) => toLens(rowToNode(row.node), row.lens));
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface CreatedLens {
  lens: Lens;
  /** Always equal to `lens.node.id`. Returned explicitly, exactly as `createNode` does. */
  channelId: string;
  eventSeq: bigint;
}

/**
 * Create a lens: its node, its channel, its `lens` row, and its events, as one atomic unit.
 *
 * ONE TRANSACTION, and it is the same one `createNode` runs in — `ctx.exec` is passed straight
 * through, so a failure in the `lens` INSERT rolls back the node and the channel with it. The
 * alternative (create the node, then insert the lens row in a second call) would leave a node of
 * kind `lens` with no lens behind it on any failure: a row that renders in the tree, opens as a
 * page, and has no query. There is no repair pass for that because there is no window in which
 * it can exist.
 *
 * The query is compiled BEFORE the node is created, so a syntax error costs nothing and produces
 * a 400 rather than a rolled-back node and a 500.
 */
export async function createLens(
  ctx: OperationContext,
  input: CreateLensInput,
): Promise<CreatedLens> {
  const compiled = compileLensQuery(input.query);
  const groupBy =
    input.groupBy === undefined || input.groupBy === null
      ? null
      : parseGroupByOrThrow(input.groupBy);

  const created = await createNode(ctx, {
    kind: LENS_KIND,
    title: input.title,
    ...(input.parent === undefined ? {} : { parent: input.parent }),
    ...(input.slug === undefined ? {} : { slug: input.slug }),
    ...(input.objective === undefined ? {} : { objective: input.objective }),
    ...(input.body === undefined ? {} : { body: input.body }),
  });

  const pinned = input.pinned ?? false;
  await ctx.exec.insert(lens).values({
    id: created.node.id,
    query: input.query,
    compiled,
    groupBy: groupBy === null ? null : formatLensGroupBy(groupBy),
    pinned,
  });

  const eventSeq = await appendEvent(ctx.exec, {
    actorId: ctx.principal.id,
    nodeId: created.node.id,
    kind: 'lens.created',
    payload: {
      path: created.node.path,
      query: input.query,
      group_by: groupBy === null ? null : formatLensGroupBy(groupBy),
      pinned,
    },
  });

  return {
    lens: { node: created.node, query: input.query, groupBy, pinned },
    channelId: created.channelId,
    eventSeq,
  };
}

export interface UpdatedLens {
  lens: Lens;
  eventSeq: bigint;
}

/**
 * Change a lens's query, grouping, or pinned flag.
 *
 * The node's own fields are not here on purpose — title, objective, body, and state are patched
 * through `patchNode`, and moving or renaming a lens is `moveNode`, alias and gate included.
 * There is one node-patch path in this system and a second one living under `/lenses` would be a
 * second set of rules to keep in step forever.
 *
 * The query is recompiled on every change, in the same statement that stores the new source, so
 * `lens.query` and `lens.compiled` cannot describe different queries.
 */
export async function updateLens(
  ctx: OperationContext,
  ref: NodeRef,
  input: UpdateLensInput,
): Promise<UpdatedLens> {
  const { node: lensNode, row } = await resolveLens(ctx, ref);
  authorize(ctx, 'write', lensNode);

  const nextQuery = input.query ?? row.query;
  const compiled = input.query === undefined ? storedQuery(row) : compileLensQuery(input.query);

  const nextGroupBy =
    input.groupBy === undefined
      ? row.groupBy === null
        ? null
        : parseLensGroupBy(row.groupBy)
      : input.groupBy === null
        ? null
        : parseGroupByOrThrow(input.groupBy);

  const nextPinned = input.pinned ?? row.pinned;

  await ctx.exec
    .update(lens)
    .set({
      query: nextQuery,
      compiled,
      groupBy: nextGroupBy === null ? null : formatLensGroupBy(nextGroupBy),
      pinned: nextPinned,
    })
    .where(eq(lens.id, lensNode.id));

  // `node.updated_at` is what the tree and the search corpus order by, and a lens whose query
  // changed IS a changed node from a reader's point of view even though no `node` column moved.
  await ctx.exec
    .update(node)
    .set({ updatedAt: sql`now()` })
    .where(eq(node.id, lensNode.id));

  const eventSeq = await appendEvent(ctx.exec, {
    actorId: ctx.principal.id,
    nodeId: lensNode.id,
    kind: 'lens.updated',
    payload: {
      path: lensNode.path,
      from_query: row.query,
      query: nextQuery,
      group_by: nextGroupBy === null ? null : formatLensGroupBy(nextGroupBy),
      pinned: nextPinned,
    },
  });

  const updatedNode = await requireNodeRow(ctx.exec, lensNode.id);
  return {
    lens: {
      node: rowToNode(updatedNode),
      query: nextQuery,
      groupBy: nextGroupBy,
      pinned: nextPinned,
    },
    eventSeq,
  };
}

/**
 * Archive a lens.
 *
 * Straight to `archiveNode`, which is the point: a lens is a node, so "delete this lens" is the
 * node archive, with its subtree rule, its `node.archived` event, its undo (`unarchiveNode`), and
 * its proposal gate. Nothing here re-implements any of that, and nothing here can drift from it.
 *
 * The `lens` row is not deleted. `ON DELETE CASCADE` would take it if the node were ever hard
 * deleted, and archiving is not deletion: the query, the grouping, and the channel are all still
 * there when somebody restores it.
 */
export async function archiveLens(ctx: OperationContext, ref: NodeRef): Promise<ArchivedNodes> {
  const { node: lensNode } = await resolveLens(ctx, ref);
  return archiveNode(ctx, { node: { id: lensNode.id } });
}

// ---------------------------------------------------------------------------
// `lens:` expansion
// ---------------------------------------------------------------------------

/** A UUID or a dot path, the same two forms every ref in this system accepts (§7.3). */
function lensRefFromString(value: string): NodeRef {
  const trimmed = value.trim();
  if (uuidSchema.safeParse(trimmed).success) return { id: trimmed };
  const path = pathSchema.safeParse(trimmed);
  if (!path.success) {
    throw new ValidationError(
      `'${value}' is neither a UUID nor a valid dot path, so it cannot name a lens`,
      { ref: value },
    );
  }
  return { path: path.data };
}

/** One entry of the reference chain, kept for the error message rather than for the check. */
interface LensFrame {
  id: string;
  path: string;
}

/**
 * Replace every `lens:<ref>` term with the query that lens stands for.
 *
 * WHY HERE AND NOT IN THE PARSER. The parser is pure and synchronous because it runs on every
 * keystroke in a browser with nothing to call; resolving a reference needs a row. Inlining at
 * parse time would also freeze a snapshot of the referenced lens into `lens.compiled`, so editing
 * "UI" would stop changing "UI, blocked" — the exact staleness a reference exists to avoid. The
 * expansion therefore happens here, at evaluation, against the referenced lens's CURRENT query.
 *
 * CYCLES. `Lens.A` referencing `Lens.B` referencing `Lens.A` must not hang, and must not return
 * an arbitrary truncation either. The stack carries the chain by node id; a ref that resolves to
 * something already on it raises `CycleError` naming the whole loop in path order, which is the
 * only form of that message somebody can act on. Depth is bounded separately, for a chain that is
 * deep without being circular.
 */
async function expandLensTerms(
  ctx: OperationContext,
  query: Query,
  stack: readonly LensFrame[],
): Promise<Query> {
  switch (query.op) {
    case 'and': {
      const terms: Query[] = [];
      for (const term of query.terms) terms.push(await expandLensTerms(ctx, term, stack));
      return andQuery(terms);
    }
    case 'or': {
      const terms: Query[] = [];
      for (const term of query.terms) terms.push(await expandLensTerms(ctx, term, stack));
      return orQuery(terms);
    }
    case 'not':
      return notQuery(await expandLensTerms(ctx, query.term, stack));
    case 'field': {
      if (query.field !== 'lens') return query;
      return expandOneLens(ctx, query.value, stack);
    }
    default:
      return query;
  }
}

async function expandOneLens(
  ctx: OperationContext,
  ref: string,
  stack: readonly LensFrame[],
): Promise<Query> {
  if (stack.length >= MAX_LENS_DEPTH) {
    throw new ValidationError(
      `lens references nest more than ${MAX_LENS_DEPTH} deep: ${stack.map((f) => f.path).join(' -> ')} -> ${ref}`,
      { depth: stack.length, chain: stack.map((f) => f.path), ref },
    );
  }

  const resolved = await resolveNodeRef(ctx.exec, lensRefFromString(ref));
  const target = resolved.node;

  const cycleAt = stack.findIndex((frame) => frame.id === target.id);
  if (cycleAt !== -1) {
    const loop = [...stack.slice(cycleAt).map((frame) => frame.path), target.path];
    throw new CycleError(`lens '${target.path}' references itself: ${loop.join(' -> ')}`, {
      nodeId: target.id,
      path: target.path,
      cycle: loop,
    });
  }

  const row = await loadLensRow(ctx.exec, target.id);
  if (row === undefined) {
    throw new NotFoundError(
      `lens:${ref} names '${target.path}', which is a ${target.kind} and not a lens`,
      { ref, nodeId: target.id, path: target.path, kind: target.kind },
    );
  }

  return expandLensTerms(ctx, storedQuery(row), [...stack, { id: target.id, path: target.path }]);
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/** Evaluate a saved lens, or a query somebody typed. Both go through the same machinery. */
export type LensTarget =
  { readonly lens: NodeRef } | { readonly query: string; readonly groupBy?: LensGroupBy | null };

function emptyRollup(): StateRollup {
  return { open: 0, active: 0, blocked: 0, done: 0, dropped: 0, total: 0 };
}

function isStateCategory(value: string): value is StateCategory {
  return (STATE_CATEGORIES as readonly string[]).includes(value);
}

function addToRollup(rollup: StateRollup, category: string, count: number): void {
  if (isStateCategory(category)) rollup[category] += count;
  rollup.total += count;
}

/**
 * The planner emits `$1`-style placeholders; Drizzle wants its own fragments.
 *
 * Splicing rather than dropping to the raw pool because everything else in this package runs
 * through `ctx.exec`, and a query that bypassed it would not be in the caller's transaction. The
 * split is safe because the planner never emits a `$` inside a SQL string literal — every value
 * that came from a user is a parameter, by construction, which is the property that makes the
 * planner injection-proof in the first place.
 */
function spliceParams(text: string, values: readonly unknown[]): SQL {
  const chunks: SQL[] = [];
  const pattern = /\$(\d+)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    chunks.push(sql.raw(text.slice(last, match.index)));
    chunks.push(sql`${values[Number(match[1]) - 1]}`);
    last = match.index + match[0].length;
  }
  chunks.push(sql.raw(text.slice(last)));
  return sql.join(chunks);
}

/**
 * The rows this caller may see.
 *
 * `TRUE`, today, and that is a statement about the design rather than a stub. Read is not
 * restricted in this system for anybody: `authorize.ts` says so in its header, `GRANTABLE_ACTIONS`
 * has no `read` entry so a path grant cannot express a read restriction, and `scopedAuthorizer`'s
 * first rule is that a token scope never attenuates a read. A per-row filter here would therefore
 * be dead code pretending to be a security boundary.
 *
 * It exists as a named predicate anyway, applied identically to the page query, the rollup, and
 * the group aggregate, because that is the shape the fix has to take if read ever becomes
 * restrictable. Filtering the ROWS in JavaScript and leaving the three SQL aggregates alone —
 * the tempting version — would produce a lens whose counts describe a set its list does not.
 * One predicate, three queries, or none.
 */
function readableNodes(_ctx: OperationContext): SQL {
  return sql`TRUE`;
}

const FROM_NODES = sql`
    FROM node n
    LEFT JOIN principal assignee ON assignee.id = n.assignee_id
    LEFT JOIN principal pm       ON pm.id = n.pm_id
    LEFT JOIN principal author   ON author.id = n.created_by`;

/** `n.body` is nullable and every text clause treats a missing body as empty, not as unknown. */
const NODE_TEXT_COLUMN = "coalesce(n.body, '')";

function residualClauses(residual: Query | null): Query[] {
  if (residual === null) return [];
  return residual.op === 'and' ? [...residual.terms] : [residual];
}

function mentionsLensKind(query: Query): boolean {
  return queryContains(
    query,
    (term) =>
      term.op === 'field' && term.field === 'kind' && term.value.toLowerCase() === LENS_KIND,
  );
}

/**
 * Does the query itself ask about archived work?
 *
 * `is:archived` and `has:archived` both compile to `has exists 'archived'`. A lens whose whole
 * point is "what did we drop last quarter" would return nothing if the default archived filter
 * fought it, and requiring the caller to pass `includeArchived` as well as writing the filter
 * would be one switch too many for one intention.
 */
function mentionsArchived(query: Query): boolean {
  return queryContains(
    query,
    (term) => term.op === 'field' && term.field === 'has' && term.value === 'archived',
  );
}

interface GroupExpressions {
  /** A `text[]` expression naming every group a row belongs to. */
  readonly perRow: string;
  /** A FROM extension for the aggregate, or the empty string. */
  readonly aggregateJoin: string;
  /** The group key expression for the aggregate. */
  readonly aggregateKey: string;
}

/**
 * How each grouping reaches its key, in SQL.
 *
 * The facet case is the one that got cheap. Before migration 0007 it would have meant a recursive
 * walk up the tree per row, or an aggregate over `node_facet` with inheritance re-derived; it is
 * now one lateral over `node.facets_resolved`, a trigger-maintained jsonb column with a GIN index,
 * and a node inherits its grouping from an ancestor for free.
 *
 * A facet is multi-valued, so a node can land in several groups and the group counts can sum to
 * more than the row count. `path` and `state` always produce exactly one. A node with no value
 * for the key falls into `LENS_GROUP_NONE`, which is a group rather than an omission: "17 nodes
 * with no discipline" is usually the most interesting row in the table.
 */
function groupExpressions(groupBy: LensGroupBy, params: Params): GroupExpressions {
  switch (groupBy.kind) {
    case 'state':
      return {
        perRow: 'ARRAY[n.state]',
        aggregateJoin: '',
        aggregateKey: 'n.state',
      };
    case 'path': {
      const depth = params.add(groupBy.depth);
      // `least(nlevel(...), depth)` so a node shallower than the grouping depth groups under its
      // own path rather than vanishing.
      const expression = `subpath(n.path, 0, least(nlevel(n.path), ${depth}))::text`;
      return {
        perRow: `ARRAY[${expression}]`,
        aggregateJoin: '',
        aggregateKey: expression,
      };
    }
    case 'facet': {
      const key = params.add(groupBy.key);
      const values = `CASE WHEN jsonb_typeof(n.facets_resolved -> ${key}) = 'array' THEN n.facets_resolved -> ${key} ELSE '[]'::jsonb END`;
      return {
        perRow: `ARRAY(SELECT jsonb_array_elements_text(${values}))`,
        // LEFT JOIN LATERAL so a node carrying none of this key still contributes one row, with a
        // NULL key, which becomes the `(none)` bucket.
        aggregateJoin: ` LEFT JOIN LATERAL jsonb_array_elements_text(${values}) AS facet_group(value) ON TRUE`,
        aggregateKey: `coalesce(facet_group.value, '')`,
      };
    }
  }
}

export async function evaluateLens(
  ctx: OperationContext,
  target: LensTarget,
  options: EvaluateLensQuery,
): Promise<LensEvaluation> {
  // --- what are we running, and may the caller read it ----------------------
  let saved: Lens | null = null;
  let source: Query;
  let groupBy: LensGroupBy | null;

  if ('lens' in target) {
    const { node: lensNode, row } = await resolveLens(ctx, target.lens);
    authorize(ctx, 'read', lensNode);
    saved = toLens(lensNode, row);
    source = storedQuery(row);
    groupBy = saved.groupBy;
  } else {
    authorize(ctx, 'read', null);
    source = compileLensQuery(target.query);
    groupBy = target.groupBy ?? null;
  }

  // --- expand, then decide what the query means -----------------------------
  const expanded = await expandLensTerms(ctx, source, []);
  const effective = mentionsLensKind(expanded) ? expanded : andQuery([expanded, EXCLUDE_LENSES]);
  const includeArchived = options.includeArchived || mentionsArchived(expanded);

  // --- plan --------------------------------------------------------------
  const params = new Params();
  const plan = planQuery(effective, {
    params,
    target: 'node',
    textMode: 'substring',
    textColumn: NODE_TEXT_COLUMN,
  });
  const unsupported = residualClauses(plan.residual).map(formatQuery);

  const predicate = spliceParams(plan.sql ?? 'TRUE', params.values);
  const archivedFilter = includeArchived ? sql`TRUE` : sql`n.archived_at IS NULL`;
  const where = sql`${predicate} AND ${archivedFilter} AND ${readableNodes(ctx)}`;

  // --- rollup over the whole match set (E2) --------------------------------
  const rollupRows = await ctx.exec.execute<{ category: string; count: string | number }>(sql`
    SELECT n.state_category AS category, count(*) AS count
    ${FROM_NODES}
     WHERE ${where}
     GROUP BY n.state_category`);

  const rollup = emptyRollup();
  for (const row of rollupRows.rows) addToRollup(rollup, row.category, Number(row.count));

  // --- groups, when the lens groups ----------------------------------------
  let groups: LensGroup[] | null = null;
  let perRowGroups: string | null = null;

  if (groupBy !== null) {
    const groupParams = new Params();
    const expressions = groupExpressions(groupBy, groupParams);
    perRowGroups = spliceGroupExpression(expressions.perRow, groupParams.values);

    const groupRows = await ctx.exec.execute<{
      key: string | null;
      category: string;
      count: string | number;
    }>(sql`
      SELECT ${spliceParams(expressions.aggregateKey, groupParams.values)} AS key,
             n.state_category AS category,
             count(*) AS count
      ${FROM_NODES}${spliceParams(expressions.aggregateJoin, groupParams.values)}
       WHERE ${where}
       GROUP BY 1, 2`);

    const byKey = new Map<string, StateRollup>();
    for (const row of groupRows.rows) {
      const key = row.key ?? LENS_GROUP_NONE;
      const bucket = byKey.get(key) ?? emptyRollup();
      addToRollup(bucket, row.category, Number(row.count));
      byKey.set(key, bucket);
    }

    groups = [...byKey.entries()]
      .map(([key, bucket]) => ({
        key,
        label: key === LENS_GROUP_NONE ? LENS_GROUP_NONE_LABEL : key,
        rollup: bucket,
      }))
      // Biggest first, ties broken by name so the order is stable between calls.
      .sort((a, b) => b.rollup.total - a.rollup.total || a.key.localeCompare(b.key));
  }

  // --- the page ------------------------------------------------------------
  const position = pagePosition(options.cursor);
  const keyset =
    position === null
      ? sql`TRUE`
      : sql`(n.updated_at, n.id) < ${keysetAnchor('node', 'updated_at', position)}`;

  const fetchLimit = pageFetchLimit(options.limit);
  const groupSelect = perRowGroups === null ? sql`ARRAY[]::text[]` : sql.raw(`(${perRowGroups})`);

  const pageRows = await ctx.exec.execute<{
    id: string;
    assignee_handle: string | null;
    pm_handle: string | null;
    groups: string[] | null;
  }>(sql`
    SELECT n.id,
           assignee.handle AS assignee_handle,
           pm.handle       AS pm_handle,
           ${groupSelect}  AS groups
    ${FROM_NODES}
     WHERE ${where} AND ${keyset}
     ORDER BY n.updated_at DESC, n.id DESC
     LIMIT ${fetchLimit}`);

  /**
   * The node rows are fetched by id in a second statement rather than aliased into the one above.
   *
   * `exec.execute` hands raw driver rows back, which means snake_case keys and timestamps as
   * strings — Drizzle's type parsers only run for its own column mappers. Re-selecting by primary
   * key costs one indexed lookup and buys real `Date`s and exactly one definition of row-to-domain
   * (`rowToNode`), instead of twenty hand-written aliases and a date coercion this file would own.
   */
  const ids = pageRows.rows.map((row) => row.id);
  const nodeRows =
    ids.length === 0 ? [] : await ctx.exec.select().from(node).where(inArray(node.id, ids));
  const nodesById = new Map(nodeRows.map((row) => [row.id, rowToNode(row)]));

  const edgesByNode = await loadEdgesFor(ctx.exec, ids);

  const rows: LensRow[] = [];
  for (const row of pageRows.rows) {
    const domain = nodesById.get(row.id);
    // Concurrently deleted between the two statements. Skipping is right: the alternative is a
    // 500 on a read because somebody else committed.
    if (domain === undefined) continue;
    const groupKeys = row.groups ?? [];
    rows.push({
      node: domain,
      assignee: row.assignee_handle,
      pm: row.pm_handle,
      // A grouped lens puts a row with no value into the `(none)` bucket rather than into none.
      groups: groupBy === null ? [] : groupKeys.length === 0 ? [LENS_GROUP_NONE] : groupKeys,
      edges: edgesByNode.get(row.id) ?? [],
    });
  }

  const page = toPage(rows, options.limit, (row) => ({
    at: row.node.updatedAt,
    id: row.node.id,
  }));

  return {
    lens: saved,
    query: formatQuery(effective),
    groupBy,
    rows: page.items,
    rollup,
    groups,
    unsupported,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
  };
}

/**
 * `sql.raw` cannot carry parameters, and the per-row group expression sits inside a SELECT list.
 *
 * The two group expressions that take a parameter (`path:<n>`, `facet:<key>`) take a number and a
 * registry key, neither of which can contain a quote — the depth is an integer this package
 * bounded at `LENS_GROUP_BY_MAX_DEPTH`, and a facet key matched `[A-Za-z0-9_-]+` on the way in.
 * They are therefore inlined as literals here rather than parameterised, which is the one place
 * in this file that does that, and it is safe for a reason the reader can check rather than for a
 * reason they have to trust.
 */
function spliceGroupExpression(text: string, values: readonly unknown[]): string {
  return text.replace(/\$(\d+)/g, (_match, index: string) => {
    const value = values[Number(index) - 1];
    if (typeof value === 'number' && Number.isInteger(value)) return String(value);
    if (typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value)) return `'${value}'`;
    throw new ValidationError('group_by value is not renderable', { value: String(value) });
  });
}

/**
 * Every edge touching the page's nodes, in one query (typed edges, API side).
 *
 * A request per row is what this exists to prevent: a lens result and a node brief both already
 * fetch the rows, and the edges are one indexed lookup over the ids they just read. What comes
 * back is what a renderer needs and nothing else — kind, direction, and the other node's title,
 * path, state, and `stateCategory`, which is what decides whether a blocker is still blocking.
 *
 * The `unnest` join rather than `WHERE src_id = ANY(...) OR dst_id = ANY(...)` because an edge
 * with BOTH ends on the page belongs to both rows, and the simpler form would report it once.
 *
 * The ids are spelled out as `ARRAY[$1, $2, …]` rather than bound as one array parameter: Drizzle
 * expands a JavaScript array into a parenthesised parameter list, so `${ids}::uuid[]` compiles to
 * `($1, $2)::uuid[]`, which Postgres reads as a row constructor and refuses to cast.
 */
async function loadEdgesFor(
  exec: Executor,
  ids: readonly string[],
): Promise<Map<string, LensEdgeRef[]>> {
  const byNode = new Map<string, LensEdgeRef[]>();
  if (ids.length === 0) return byNode;

  const result = await exec.execute<{
    row_id: string;
    edge_id: string;
    kind: string;
    direction: 'in' | 'out';
    note: string | null;
    other_id: string;
    other_path: string;
    other_title: string;
    other_state: string;
    other_category: string;
  }>(sql`
    SELECT r.row_id,
           e.id                                                   AS edge_id,
           e.kind,
           CASE WHEN e.src_id = r.row_id THEN 'out' ELSE 'in' END AS direction,
           e.note,
           o.id                                                   AS other_id,
           o.path::text                                           AS other_path,
           o.title                                                AS other_title,
           o.state                                                AS other_state,
           o.state_category                                       AS other_category
      FROM unnest(ARRAY[${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )}]::uuid[]) AS r(row_id)
      JOIN edge e ON e.src_id = r.row_id OR e.dst_id = r.row_id
      JOIN node o ON o.id = CASE WHEN e.src_id = r.row_id THEN e.dst_id ELSE e.src_id END
     ORDER BY e.created_at`);

  for (const row of result.rows) {
    const list = byNode.get(row.row_id) ?? [];
    list.push({
      edgeId: row.edge_id,
      kind: row.kind as LensEdgeRef['kind'],
      direction: row.direction,
      nodeId: row.other_id,
      path: row.other_path,
      title: row.other_title,
      state: row.other_state,
      stateCategory: isStateCategory(row.other_category) ? row.other_category : 'open',
      note: row.note,
    });
    byNode.set(row.row_id, list);
  }

  return byNode;
}

/** Exported for the tests that pin cycle handling and the lens-excludes-lenses rule. */
export const __lensInternal = {
  EXCLUDE_LENSES,
  MAX_LENS_DEPTH,
  compileLensQuery,
  expandLensTerms,
  mentionsLensKind,
};
