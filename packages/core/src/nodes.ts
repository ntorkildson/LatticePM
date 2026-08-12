import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { channel, node, nodeKind, pathAlias, type Executor, type NodeRow } from '@lattice/db';
import {
  CLOSED_CATEGORIES,
  STATE_CATEGORIES,
  type CreateNodeInput,
  type GetSubtreeOptions,
  type ListChildrenOptions,
  type MoveNodeInput,
  type Node,
  type NodeRef,
  type RenameNodeInput,
  type ResolvedNode,
  type StateCategory,
  type StateRollup,
  type SubtreeNode,
} from '@lattice/schema';
import { authorize, rowToNode, type OperationContext } from './context.js';
import {
  ConflictError,
  NotFoundError,
  PG_ERRCODE,
  ValidationError,
  CycleError,
  pgErrorCode,
} from './errors.js';
import { appendEvent } from './events.js';
import { repairGrantPaths } from './grants.js';
import { requireProposal } from './proposal-gate.js';
import {
  assertValidSlug,
  childPath,
  isAtOrBelow,
  isStrictlyBelow,
  pathDepth,
  replacePrefix,
  slugFromTitle,
} from './paths.js';
import { sortKeyAfter } from './sort-key.js';
import {
  assertStateInWorkflow,
  assertTransitionAllowed,
  resolveInitialState,
} from './workflows.js';

/**
 * Maximum alias hops when resolving a stale path.
 *
 * The doc specifies "rewrite, retry once" (§2), which covers the common case: one move of one
 * ancestor. A path that has been invalidated by moves at several different depths needs one hop
 * per level, so the loop is bounded rather than fixed. The bound exists only to make a cycle in
 * the alias table — which should be impossible, since every hop resolves to a node's *current*
 * path — terminate instead of hanging.
 */
const MAX_ALIAS_HOPS = 8;

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

async function selectNodeById(exec: Executor, id: string): Promise<NodeRow | undefined> {
  const [row] = await exec.select().from(node).where(eq(node.id, id)).limit(1);
  return row;
}

async function selectNodeByPath(exec: Executor, path: string): Promise<NodeRow | undefined> {
  const [row] = await exec
    .select()
    .from(node)
    .where(sql`${node.path} = ${path}::ltree`)
    .limit(1);
  return row;
}

/**
 * Resolve a possibly-stale path.
 *
 * The rule from §2: exact hit, else longest matching alias prefix, rewrite, retry. Only the moved
 * node gets an alias row, so a path deep inside a moved subtree resolves by substituting the
 * moved ancestor's old prefix for its current one — which is why a move of a thousand-node
 * subtree writes exactly one alias row.
 *
 * The alias's target is looked up by node id, so it always yields that node's *current* path.
 * Chained moves therefore collapse: an alias written three moves ago points at where the node is
 * now, not at where it was next.
 */
async function resolvePath(exec: Executor, requestedPath: string): Promise<ResolvedNode | null> {
  let candidate = requestedPath;

  for (let hop = 0; hop <= MAX_ALIAS_HOPS; hop++) {
    const exact = await selectNodeByPath(exec, candidate);
    if (exact) {
      return {
        node: rowToNode(exact),
        viaAlias: hop > 0,
        requestedPath: hop > 0 ? requestedPath : null,
      };
    }

    const result = await exec.execute<{ old_path: string; current_path: string }>(sql`
      SELECT pa.old_path, n.path AS current_path
        FROM path_alias pa
        JOIN node n ON n.id = pa.node_id
       WHERE ${candidate}::ltree <@ pa.old_path
       ORDER BY nlevel(pa.old_path) DESC
       LIMIT 1
    `);

    const alias = result.rows[0];
    if (!alias) return null;

    const rewritten = replacePrefix(candidate, alias.old_path, alias.current_path);
    // `<@` guaranteed the prefix relationship, so this cannot be null; if the alias points at a
    // path that is a prefix of itself we would loop, hence the hop bound above.
    if (rewritten === null || rewritten === candidate) return null;
    candidate = rewritten;
  }

  return null;
}

export async function resolveNodeRef(exec: Executor, ref: NodeRef): Promise<ResolvedNode> {
  if ('id' in ref) {
    const row = await selectNodeById(exec, ref.id);
    if (!row) throw new NotFoundError(`node ${ref.id} not found`, { id: ref.id });
    return { node: rowToNode(row), viaAlias: false, requestedPath: null };
  }

  const resolved = await resolvePath(exec, ref.path);
  if (!resolved) {
    throw new NotFoundError(`no node at path '${ref.path}', and no alias resolves it`, {
      path: ref.path,
    });
  }
  return resolved;
}

export async function getNode(ctx: OperationContext, ref: NodeRef): Promise<ResolvedNode> {
  const resolved = await resolveNodeRef(ctx.exec, ref);
  authorize(ctx, 'read', resolved.node);
  return resolved;
}

export async function listChildren(
  ctx: OperationContext,
  ref: NodeRef,
  options: ListChildrenOptions = { includeArchived: false },
): Promise<Node[]> {
  const parent = await resolveNodeRef(ctx.exec, ref);
  authorize(ctx, 'read', parent.node);

  const conditions = [eq(node.parentId, parent.node.id)];
  if (!options.includeArchived) conditions.push(isNull(node.archivedAt));

  const rows = await ctx.exec
    .select()
    .from(node)
    .where(and(...conditions))
    .orderBy(asc(node.sortKey));
  return rows.map(rowToNode);
}

/** Roots are nodes with no parent. Under D1 there may be any number of them, including zero. */
export async function listRoots(
  ctx: OperationContext,
  options: ListChildrenOptions = { includeArchived: false },
): Promise<Node[]> {
  authorize(ctx, 'read', null);
  const conditions = [isNull(node.parentId)];
  if (!options.includeArchived) conditions.push(isNull(node.archivedAt));

  const rows = await ctx.exec
    .select()
    .from(node)
    .where(and(...conditions))
    .orderBy(asc(node.sortKey));
  return rows.map(rowToNode);
}

function emptyRollup(): StateRollup {
  return { open: 0, active: 0, blocked: 0, done: 0, dropped: 0, total: 0 };
}

function isStateCategory(value: string): value is StateCategory {
  return (STATE_CATEGORIES as readonly string[]).includes(value);
}

/**
 * A depth-limited subtree with a per-category rollup on every node.
 *
 * The rollup counts *all* descendants, not just the ones inside the requested depth. A collapsed
 * branch still has to be able to say "12 done, 3 blocked" or the depth limit would make the
 * summary lie, which is the one thing a summary must not do.
 *
 * Rollups aggregate by category and never by literal state. A subtree spans disciplines by
 * construction, so `blockout` and `in_review` have to be counted as the same thing — that is
 * precisely the job the category mapping exists to do.
 */
export async function getSubtree(
  ctx: OperationContext,
  ref: NodeRef,
  options: GetSubtreeOptions = { depth: 3, includeArchived: false },
): Promise<SubtreeNode[]> {
  const root = await resolveNodeRef(ctx.exec, ref);
  authorize(ctx, 'read', root.node);

  const rootPath = root.node.path;
  const rootDepth = pathDepth(rootPath);
  const archivedFilter = options.includeArchived ? sql`true` : sql`n.archived_at IS NULL`;

  const scope = await ctx.exec
    .select()
    .from(node)
    .where(
      and(
        sql`${node.path} <@ ${rootPath}::ltree`,
        sql`nlevel(${node.path}) <= ${rootDepth + options.depth}`,
        options.includeArchived ? sql`true` : isNull(node.archivedAt),
      ),
    )
    .orderBy(sql`${node.path} ASC`);

  const rollupRows = await ctx.exec.execute<{
    ancestor_id: string;
    state_category: string;
    count: string | number;
  }>(sql`
    SELECT a.id AS ancestor_id, n.state_category, count(*) AS count
      FROM node a
      JOIN node n ON n.path <@ a.path AND n.id <> a.id
     WHERE a.path <@ ${rootPath}::ltree
       AND nlevel(a.path) <= ${rootDepth + options.depth}
       AND ${archivedFilter}
     GROUP BY a.id, n.state_category
  `);

  const childCountRows = await ctx.exec.execute<{ parent_id: string; count: string | number }>(sql`
    SELECT n.parent_id, count(*) AS count
      FROM node n
      JOIN node a ON a.id = n.parent_id
     WHERE a.path <@ ${rootPath}::ltree
       AND ${archivedFilter}
     GROUP BY n.parent_id
  `);

  const rollups = new Map<string, StateRollup>();
  for (const row of rollupRows.rows) {
    const rollup = rollups.get(row.ancestor_id) ?? emptyRollup();
    const count = Number(row.count);
    if (isStateCategory(row.state_category)) {
      rollup[row.state_category] += count;
    }
    rollup.total += count;
    rollups.set(row.ancestor_id, rollup);
  }

  const childCounts = new Map<string, number>();
  for (const row of childCountRows.rows) {
    childCounts.set(row.parent_id, Number(row.count));
  }

  return scope.map((row) => ({
    node: rowToNode(row),
    depth: pathDepth(row.path) - rootDepth,
    childCount: childCounts.get(row.id) ?? 0,
    rollup: rollups.get(row.id) ?? emptyRollup(),
  }));
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

async function assertSiblingSlugFree(
  exec: Executor,
  parentId: string | null,
  slug: string,
  excludeNodeId?: string,
): Promise<void> {
  const parentCondition =
    parentId === null ? sql`n.parent_id IS NULL` : sql`n.parent_id = ${parentId}::uuid`;
  const excludeCondition =
    excludeNodeId === undefined ? sql`true` : sql`n.id <> ${excludeNodeId}::uuid`;

  const result = await exec.execute<{ id: string; slug: string; path: string }>(sql`
    SELECT n.id, n.slug, n.path::text AS path
      FROM node n
     WHERE ${parentCondition}
       AND lower(n.slug) = lower(${slug})
       AND ${excludeCondition}
     LIMIT 1
  `);

  const clash = result.rows[0];
  if (clash) {
    throw new ConflictError(
      `a sibling with slug '${clash.slug}' already exists at '${clash.path}' (slugs are unique among siblings, case-insensitively)`,
      { slug, parentId, existingNodeId: clash.id, existingPath: clash.path },
    );
  }
}

async function nextSortKey(exec: Executor, parentId: string | null): Promise<string> {
  const parentCondition =
    parentId === null ? sql`n.parent_id IS NULL` : sql`n.parent_id = ${parentId}::uuid`;
  const result = await exec.execute<{ sort_key: string }>(sql`
    SELECT n.sort_key FROM node n WHERE ${parentCondition} ORDER BY n.sort_key DESC LIMIT 1
  `);
  return sortKeyAfter(result.rows[0]?.sort_key ?? null);
}

export interface CreatedNode {
  node: Node;
  /** Always equal to `node.id`. Returned explicitly because callers should not have to know that. */
  channelId: string;
  eventSeq: bigint;
}

/**
 * Create a node, its channel, and its creation event as one atomic unit.
 *
 * The channel is not optional and is not created later. There is no "add chat to this task" flow
 * and no window in which a node exists without a place to talk about it (§5.1). The caller is
 * expected to have opened a transaction; `LatticeService.createNode` does that.
 */
export async function createNode(
  ctx: OperationContext,
  input: CreateNodeInput,
): Promise<CreatedNode> {
  const { exec } = ctx;

  const parent =
    input.parent === undefined ? null : (await resolveNodeRef(exec, input.parent)).node;
  authorize(ctx, 'write', parent);
  // Creating a node WITH an owner or a PM is two acts, and the second one is `assign`. Checked
  // against the parent because the node does not exist yet to be checked against — which is the
  // same subtree a grant would have to cover for the create itself, so this adds a verb rather
  // than a place.
  if (input.assigneeId !== undefined || input.pmId !== undefined) {
    authorize(ctx, 'assign', parent);
  }

  const slug = input.slug ?? slugFromTitle(input.title);
  assertValidSlug(slug);

  const parentId = parent?.id ?? null;
  await assertSiblingSlugFree(exec, parentId, slug);

  const [kindRow] = await exec.select().from(nodeKind).where(eq(nodeKind.key, input.kind)).limit(1);
  if (!kindRow) {
    const available = await exec.select({ key: nodeKind.key }).from(nodeKind);
    throw new ValidationError(
      `unknown node kind '${input.kind}'; registered kinds are ${available.map((k) => k.key).join(', ')}`,
      { kind: input.kind, validKinds: available.map((k) => k.key) },
    );
  }

  // A node's workflow comes from its kind, unless the caller overrides it. It is then stored on
  // the node rather than re-derived, so re-pointing the kind later cannot strand this node on a
  // state its workflow no longer contains.
  const workflowId = input.workflowId ?? kindRow.workflowId;
  const state =
    input.state === undefined
      ? (await resolveInitialState(exec, workflowId)).key
      : (await assertStateInWorkflow(exec, workflowId, input.state), input.state);

  const path = childPath(parent?.path ?? null, slug);
  const sortKey = await nextSortKey(exec, parentId);

  let inserted: NodeRow;
  try {
    const [row] = await exec
      .insert(node)
      .values({
        parentId,
        path,
        slug,
        title: input.title,
        kind: input.kind,
        workflowId,
        state,
        // Written by the `node_sync_state_category` trigger. A value is required here only
        // because the column is NOT NULL and Drizzle has to send something; whatever we send is
        // overwritten by the trigger and then checked by the composite foreign key.
        stateCategory: 'open',
        objective: input.objective ?? null,
        body: input.body ?? null,
        ext: input.ext ?? {},
        assigneeId: input.assigneeId ?? null,
        pmId: input.pmId ?? null,
        sortKey,
        createdBy: ctx.principal.id,
      })
      .returning();
    if (!row) throw new Error('node insert returned no row');
    inserted = row;
  } catch (error) {
    // The pre-check above catches the ordinary case with a good message; this catches the race
    // between two concurrent creates, which the unique indexes settle.
    if (pgErrorCode(error) === PG_ERRCODE.uniqueViolation) {
      throw new ConflictError(`a node already exists at path '${path}'`, { path, slug, parentId });
    }
    throw error;
  }

  await exec.insert(channel).values({ id: inserted.id });

  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: inserted.id,
    kind: 'node.created',
    payload: {
      path: inserted.path,
      slug: inserted.slug,
      title: inserted.title,
      kind: inserted.kind,
      parent_id: inserted.parentId,
      workflow_id: inserted.workflowId,
      state: inserted.state,
      state_category: inserted.stateCategory,
    },
  });

  return { node: rowToNode(inserted), channelId: inserted.id, eventSeq };
}

export interface MovedNode {
  node: Node;
  fromPath: string;
  toPath: string;
  /** Nodes whose path was rewritten, including the moved node itself. */
  rewritten: number;
  eventSeq: bigint;
}

/**
 * Move and/or rename a node.
 *
 * A rename changes the last segment and a move changes the prefix; §2 is right that these are
 * one operation, so there is one implementation and one event kind.
 *
 * The path rewrite is a single UPDATE over `path <@ old`, which is the only way to keep it
 * atomic — a per-node loop leaves the tree half-rewritten if anything fails partway, and a
 * half-rewritten tree is corruption that nothing detects. One alias row is written, for the moved
 * node only; descendant old paths resolve by prefix substitution.
 *
 * What does not move: edges, messages, events, assignments, and the channel, all of which
 * reference the node's UUID. A move relabels a channel, it does not migrate one.
 */
export async function moveNode(ctx: OperationContext, input: MoveNodeInput): Promise<MovedNode> {
  const { exec } = ctx;
  const target = (await resolveNodeRef(exec, input.node)).node;
  authorize(ctx, 'write', target);

  let newParent: Node | null;
  if (input.newParent === undefined) {
    newParent =
      target.parentId === null ? null : (await resolveNodeRef(exec, { id: target.parentId })).node;
  } else if (input.newParent === null) {
    // Promoting to a root is an ordinary operation under D1, not an escape hatch.
    newParent = null;
  } else {
    newParent = (await resolveNodeRef(exec, input.newParent)).node;
    authorize(ctx, 'write', newParent);
  }

  const newSlug = input.newSlug ?? target.slug;
  assertValidSlug(newSlug);

  if (newParent !== null) {
    if (newParent.id === target.id) {
      throw new CycleError(`cannot move node '${target.path}' under itself`, { nodeId: target.id });
    }
    if (isStrictlyBelow(newParent.path, target.path)) {
      throw new CycleError(
        `cannot move '${target.path}' under its own descendant '${newParent.path}'`,
        { nodeId: target.id, newParentId: newParent.id },
      );
    }
  }

  const fromPath = target.path;
  const toPath = childPath(newParent?.path ?? null, newSlug);
  const newSortKey = input.sortKey ?? target.sortKey;
  const reordered = newSortKey !== target.sortKey;

  if (fromPath === toPath && !reordered) {
    // Nothing changed. Writing an alias to itself and an event describing no change would both
    // be lies in the log, so this is a genuine no-op.
    return { node: target, fromPath, toPath, rewritten: 0, eventSeq: 0n };
  }

  if (fromPath === toPath) {
    // A pure reorder among the same siblings. No path changes, so no alias, no subtree rewrite,
    // and no slug collision to check — `sort_key` is only ever compared within one parent.
    await exec
      .update(node)
      .set({ sortKey: newSortKey, updatedAt: sql`now()` })
      .where(eq(node.id, target.id));

    const [moved] = await exec.select().from(node).where(eq(node.id, target.id)).limit(1);
    if (!moved) throw new Error(`node ${target.id} vanished during reorder`);

    const seq = await appendEvent(exec, {
      actorId: ctx.principal.id,
      nodeId: target.id,
      kind: 'node.moved',
      payload: {
        from_path: fromPath,
        to_path: toPath,
        from_parent_id: target.parentId,
        to_parent_id: target.parentId,
        renamed: false,
        reparented: false,
        reordered: true,
        descendants_rewritten: 0,
      },
    });

    return { node: rowToNode(moved), fromPath, toPath, rewritten: 0, eventSeq: seq };
  }

  const newParentId = newParent?.id ?? null;
  await assertSiblingSlugFree(exec, newParentId, newSlug, target.id);

  /**
   * The gate (§8.5). Below the authorize and the validations, above every write: a move rewrites
   * the address of the whole subtree and of every link anybody has pasted anywhere, and it is the
   * canonical example the MCP server's standing instruction names.
   *
   * A pure reorder returns above this line and is NOT gated — changing sibling order changes no
   * address and is trivially visible and trivially undone.
   */
  requireProposal(ctx, {
    operation: 'moveNode',
    params: {
      node: { id: target.id },
      newParent: newParentId === null ? null : { id: newParentId },
      newSlug,
      sortKey: newSortKey,
    },
    target,
  });

  // Only the moved node gets an alias. ON CONFLICT DO NOTHING because a node that moves away and
  // back leaves an alias for a path it once again occupies; the exact-path lookup wins, so the
  // stale row is harmless and re-inserting it is not worth an error.
  await exec.execute(sql`
    INSERT INTO path_alias (old_path, node_id)
    VALUES (${fromPath}::ltree, ${target.id}::uuid)
    ON CONFLICT (old_path) DO NOTHING
  `);

  let rewritten: number;
  try {
    const result = await exec.execute(sql`
      UPDATE node
         SET path = CASE
                      WHEN node.path = ${fromPath}::ltree THEN ${toPath}::ltree
                      ELSE ${toPath}::ltree || subpath(node.path, nlevel(${fromPath}::ltree))
                    END,
             updated_at = now()
       WHERE node.path <@ ${fromPath}::ltree
    `);
    rewritten = result.rowCount ?? 0;
  } catch (error) {
    if (pgErrorCode(error) === PG_ERRCODE.uniqueViolation) {
      throw new ConflictError(
        `moving '${fromPath}' to '${toPath}' would collide with an existing path`,
        { fromPath, toPath },
      );
    }
    throw error;
  }

  await exec
    .update(node)
    .set({ parentId: newParentId, slug: newSlug, sortKey: newSortKey, updatedAt: sql`now()` })
    .where(eq(node.id, target.id));

  /**
   * Repair the path grants over the subtree that just moved.
   *
   * `path_grant` stores `node_id` (what the grant means) and `path` (what the authorizer reads,
   * because a decision runs on every service call and must not join). This UPDATE has rewritten
   * `node.path` and would otherwise leave every grant at or beneath the moved node pointing at
   * an address nothing lives at — silently, because a stale path simply stops matching and a
   * contractor quietly starts being refused the work they were granted.
   *
   * It has to be in THIS transaction. A repair that runs after the commit has a window in which
   * the grant is wrong, and a move that commits while the repair fails is precisely the
   * corruption this exists to prevent.
   */
  await repairGrantPaths(exec, toPath);

  const [updated] = await exec.select().from(node).where(eq(node.id, target.id)).limit(1);
  if (!updated) throw new Error(`node ${target.id} vanished during move`);

  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: target.id,
    kind: 'node.moved',
    payload: {
      from_path: fromPath,
      to_path: toPath,
      from_parent_id: target.parentId,
      to_parent_id: newParentId,
      // A rename and a move differ only in which part of the path changed. Consumers that care
      // — a UI toast, an integration that rewrites links — read this rather than diffing paths.
      renamed: newSlug !== target.slug,
      reparented: newParentId !== target.parentId,
      reordered,
      descendants_rewritten: Math.max(rewritten - 1, 0),
    },
  });

  return { node: rowToNode(updated), fromPath, toPath, rewritten, eventSeq };
}

/**
 * Rename a node: its title, its slug, or both.
 *
 * A slug change delegates to `moveNode`, because it is one. A title-only change is a plain update
 * that leaves the path — and therefore every URL and every stored reference — untouched.
 */
export async function renameNode(
  ctx: OperationContext,
  input: RenameNodeInput,
): Promise<MovedNode> {
  const { exec } = ctx;
  const target = (await resolveNodeRef(exec, input.node)).node;
  authorize(ctx, 'write', target);

  if (input.newSlug === undefined && input.title === undefined) {
    throw new ValidationError('renameNode requires newSlug, title, or both', { nodeId: target.id });
  }

  if (input.title !== undefined && input.title !== target.title) {
    await exec
      .update(node)
      .set({ title: input.title, updatedAt: sql`now()` })
      .where(eq(node.id, target.id));
    await appendEvent(exec, {
      actorId: ctx.principal.id,
      nodeId: target.id,
      kind: 'node.updated',
      payload: { field: 'title', from: target.title, to: input.title },
    });
  }

  if (input.newSlug !== undefined && input.newSlug !== target.slug) {
    return moveNode(ctx, { node: { id: target.id }, newSlug: input.newSlug });
  }

  const [updated] = await exec.select().from(node).where(eq(node.id, target.id)).limit(1);
  if (!updated) throw new Error(`node ${target.id} vanished during rename`);
  return {
    node: rowToNode(updated),
    fromPath: target.path,
    toPath: target.path,
    rewritten: 0,
    eventSeq: 0n,
  };
}

export interface ArchivedNodes {
  node: Node;
  archived: number;
  eventSeq: bigint;
}

/**
 * Soft archive, subtree-aware by default.
 *
 * Archiving a parent and leaving its children live would produce work that is unreachable by
 * navigation but still counted by every rollup, which is the worst of both. Nothing is deleted:
 * `node.parent_id` is `ON DELETE RESTRICT` precisely so that hard deletion has to be a deliberate
 * act, not a cascade someone triggers by accident.
 */
export async function archiveNode(
  ctx: OperationContext,
  input: { node: NodeRef; includeDescendants?: boolean },
): Promise<ArchivedNodes> {
  const { exec } = ctx;
  const target = (await resolveNodeRef(exec, input.node)).node;
  authorize(ctx, 'write', target);

  const includeDescendants = input.includeDescendants ?? true;

  // Archiving hides work from every default view at once, which is precisely "a human cannot
  // cheaply tell by looking that it happened".
  requireProposal(ctx, {
    operation: 'archiveNode',
    params: { node: { id: target.id }, includeDescendants },
    target,
  });

  const scope = includeDescendants
    ? sql`node.path <@ ${target.path}::ltree`
    : sql`node.id = ${target.id}::uuid`;

  const result = await exec.execute(sql`
    UPDATE node SET archived_at = now(), updated_at = now()
     WHERE ${scope} AND node.archived_at IS NULL
  `);
  const archived = result.rowCount ?? 0;

  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: target.id,
    kind: 'node.archived',
    payload: {
      path: target.path,
      include_descendants: includeDescendants,
      archived_count: archived,
    },
  });

  const [updated] = await exec.select().from(node).where(eq(node.id, target.id)).limit(1);
  if (!updated) throw new Error(`node ${target.id} vanished during archive`);
  return { node: rowToNode(updated), archived, eventSeq };
}

export interface UnarchivedNodes {
  node: Node;
  restored: number;
  eventSeq: bigint;
}

/**
 * Undo an archive.
 *
 * The interesting question is *which* nodes to restore, and the answer falls out of how archive
 * works rather than needing a record of it. `archiveNode` sets `archived_at = now()` — the
 * transaction timestamp, identical across every row one call touches — and only where
 * `archived_at IS NULL`, so the set a given archive created is exactly the subtree rows sharing
 * the target's `archived_at`. Restoring that set leaves anything archived earlier, or separately,
 * archived. An undo that silently resurrected work somebody archived last month would be worse
 * than no undo at all.
 *
 * Nothing here is subtree-optional: an archive that skipped descendants archived one row, and
 * that one row is the only one carrying the timestamp.
 */
export async function unarchiveNode(
  ctx: OperationContext,
  input: { node: NodeRef },
): Promise<UnarchivedNodes> {
  const { exec } = ctx;
  const target = (await resolveNodeRef(exec, input.node)).node;
  authorize(ctx, 'write', target);

  if (target.archivedAt === null) {
    throw new ValidationError(`node '${target.path}' is not archived`, { nodeId: target.id });
  }

  // An archived node under a still-archived parent would come back unreachable by navigation,
  // which is the same inconsistency archive's subtree default exists to prevent.
  if (target.parentId !== null) {
    const [parent] = await exec.select().from(node).where(eq(node.id, target.parentId)).limit(1);
    if (parent !== undefined && parent.archivedAt !== null) {
      throw new ConflictError(
        `cannot restore '${target.path}': its parent is archived — restore the parent first`,
        { nodeId: target.id, parentId: target.parentId },
      );
    }
  }

  // Gated for symmetry with archive rather than for danger: restoring a subtree republishes work
  // into everybody's views, and the pair of operations having different rules would be the kind
  // of asymmetry nobody can remember the reason for.
  requireProposal(ctx, {
    operation: 'unarchiveNode',
    params: { node: { id: target.id } },
    target,
  });

  // The timestamp is compared in SQL, never round-tripped through JavaScript: `now()` has
  // microsecond precision and a `Date` has milliseconds, so a bound parameter would be a
  // truncated value that matches nothing.
  const result = await exec.execute(sql`
    UPDATE node SET archived_at = NULL, updated_at = now()
     WHERE node.path <@ ${target.path}::ltree
       AND node.archived_at = (SELECT n.archived_at FROM node n WHERE n.id = ${target.id}::uuid)
  `);
  const restored = result.rowCount ?? 0;

  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: target.id,
    kind: 'node.unarchived',
    payload: {
      path: target.path,
      restored_count: restored,
    },
  });

  const [updated] = await exec.select().from(node).where(eq(node.id, target.id)).limit(1);
  if (!updated) throw new Error(`node ${target.id} vanished during unarchive`);
  return { node: rowToNode(updated), restored, eventSeq };
}

export interface StateChange {
  node: Node;
  fromState: string;
  toState: string;
  fromCategory: StateCategory;
  toCategory: StateCategory;
  eventSeq: bigint;
}

/**
 * Set a node's state.
 *
 * `state` must be a key in the node's own workflow — checked here for a readable error, and
 * again by the database's three-column foreign key so that no write path can bypass it.
 * `state_category` is not passed in and cannot be: the trigger derives it from the workflow, and
 * the foreign key rejects any row where the two disagree.
 */
export async function setState(
  ctx: OperationContext,
  input: { node: NodeRef; state: string },
): Promise<StateChange> {
  const { exec } = ctx;
  const target = (await resolveNodeRef(exec, input.node)).node;
  authorize(ctx, 'write', target);

  const toCategory = await assertStateInWorkflow(exec, target.workflowId, input.state);
  await assertTransitionAllowed(exec, target.workflowId, target.state, input.state);

  /**
   * The gate, CONDITIONALLY (§8.5).
   *
   * Only a transition into a terminal category is gated. Taking work off the board is the
   * destructive half — a `done` node stops appearing in every live view and stops being counted
   * as outstanding — and putting it back on is not, so an agent moving a task from `open` to
   * `in_progress` proceeds directly. The category, not the literal state key, is what decides:
   * workflow states are studio vocabulary (D2) and `approved` means nothing generic, whereas
   * `CLOSED_CATEGORIES` is fixed by construction.
   *
   * This is why the gate lives in `setState` and not on the service method: `patchNode` reaches
   * here for a `{ state: 'done' }` patch, and a gate one level up would have missed it.
   */
  if ((CLOSED_CATEGORIES as readonly string[]).includes(toCategory)) {
    requireProposal(ctx, {
      operation: 'setState',
      params: { node: { id: target.id }, state: input.state },
      target,
    });
  }

  const [updated] = await exec
    .update(node)
    .set({ state: input.state, updatedAt: sql`now()` })
    .where(eq(node.id, target.id))
    .returning();
  if (!updated) throw new Error(`node ${target.id} vanished during setState`);

  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: target.id,
    kind: 'state.changed',
    payload: {
      from: target.state,
      to: updated.state,
      from_category: target.stateCategory,
      to_category: updated.stateCategory,
    },
  });

  return {
    node: rowToNode(updated),
    fromState: target.state,
    toState: updated.state,
    fromCategory: target.stateCategory,
    toCategory,
    eventSeq,
  };
}

/** Exported for tests and for the move implementation; kept here so path rules live in one file. */
export const __internal = {
  resolvePath,
  assertSiblingSlugFree,
  isAtOrBelow,
  pathAliasTable: pathAlias,
};
