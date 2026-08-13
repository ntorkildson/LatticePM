import { and, asc, eq, sql } from 'drizzle-orm';
import { node, nodeFacet, principal, workflow, workflowState } from '@lattice/db';
import { STATE_CATEGORIES, type Node, type NodeRef, type Principal } from '@lattice/schema';
import type { StateCategory, StateRollup } from '@lattice/schema';
import { authorize, type OperationContext } from './context.js';
import { resolveNodeRef } from './nodes.js';

/**
 * The node brief: everything needed to act on a node, in one read (§8.4).
 *
 * This lives in `packages/core` and not in the MCP adapter, for the reason §7.1 gives: "if an
 * MCP tool needs to compute a state rollup or rank actionable work, that computation is a service
 * method with a name, a Zod-typed input, and a test, and the REST API exposes it too." The MCP
 * `node_brief` tool and the `lattice://node/<path>` resource are both thin serialisations of what
 * this function returns, and `GET /nodes/:ref/brief` is a route away whenever the web client
 * wants the same summary.
 *
 * **Pinned Decisions arrived in M2 and are here now.** M1's version of this comment said they
 * were absent rather than empty, because `"decisions": []` would have told an agent that nobody
 * had decided anything — a claim about the studio rather than about the milestone. Chat exists,
 * so the array means what it says. What it carries is deliberately NOT a `Message`: a decision
 * arrives as who settled it, when, why, and a capped plain-text excerpt, because this read has to
 * stay cheap enough that an agent makes it before every action rather than rationing it. Anything
 * that needs the block body has the `messageId` and can fetch exactly the ones it cares about.
 *
 * A *message digest* is still not here, and that is a decision rather than an omission. Descendant
 * activity is opt-in per node (`channel.digest_descendants`) and is its own read —
 * `getChannelDigest` — because folding an unbounded, opt-in firehose into the one call an agent
 * makes to orient is how a brief stops being cheap.
 *
 * **`facets.resolved` is the effective set, and that is a correction.** Through most of M4 this key
 * was `direct` — the rows authored on this node — which was right while inheritance did not exist
 * and wrong the moment migration 0007 made `node.facets_resolved` real. An agent could find a node
 * with `facet:discipline=art` and then read a brief for it that listed no facets at all: the
 * one-filter-two-meanings disagreement the rest of M4 exists to end, sitting on §8.4's orienting
 * read, which is the worst place for it. It now reads `node.facets_resolved`, the same column
 * `facet:` matches on every other surface, so the brief cannot disagree with the search that found
 * the node.
 *
 * **Two keys and not three**, which was the call to make here. The obvious alternative was to keep
 * `direct` and add `inherited` beside it, and it is the wrong trade for this read. Somebody who
 * cares that a value is inherited immediately wants to know *from where* — the only useful thing
 * to do with "inherited" is go and look at where the decision was made — so a bare `inherited` key
 * hands over the vocabulary without the answer, widening every brief and still costing the caller
 * the second request. `GET /nodes/:ref/facets` answers the whole question in one call: one tagged
 * list, `origin` on every entry, and the nearest authoring ancestor in `source`. So the brief
 * reports what applies, the way it reports a state rollup rather than the states, and provenance is
 * a route away — the same split `decisions` and `related` already make.
 *
 * `negated` stays, because it is not derivable from `resolved`. It is an absence this node authored
 * on purpose, it is empty on almost every node, and it is the one thing about a node's facets that
 * reading the effective set cannot tell you.
 *
 * Everything here is shaped, counted, or capped.
 */

export interface BriefState {
  key: string;
  label: string;
  category: StateCategory;
  /** The workflow the key is drawn from. Its full state list is in `lattice://registry`. */
  workflow: string;
}

export interface BriefNodeRef {
  id: string;
  path: string;
  title: string;
}

export interface BriefChild extends BriefNodeRef {
  state: string;
  category: StateCategory;
  /** The owner's handle. Handles, not ids: a brief is read by people and by agents writing prose. */
  assignee: string | null;
  /** The PM's handle. */
  pm: string | null;
  childCount: number;
}

export interface BriefEdgeRef extends BriefNodeRef {
  edgeId: string;
  state: string;
  category: StateCategory;
  note: string | null;
}

/**
 * A non-`blocks` edge, with its kind and direction.
 *
 * `relatedCounts` below has always said "two `relates-to`, one `implements`" and has never said
 * *what*. A count is enough to know the graph is not empty and is useless for rendering it, so
 * every client that wanted to draw the links made a second request per node — which is the exact
 * round trip this brief exists to remove.
 *
 * The rows were already being fetched: `blocks` and everything else come back from one query over
 * `edge`, and the non-`blocks` half was being counted and thrown away. Keeping it costs nothing
 * and it is what lets a lens result row or a node page render its dependencies inline.
 *
 * `direction` is from THIS node's point of view — `out` means this node is the edge's source —
 * because `implements` and `derived-from` read backwards otherwise, and `src`/`dst` mean nothing
 * to a reader who is looking at one end.
 */
export interface BriefRelatedEdge extends BriefEdgeRef {
  kind: string;
  direction: 'in' | 'out';
}

export interface BriefEvent {
  seq: bigint;
  at: Date;
  kind: string;
  /** The node the event is about, which for a subtree brief is often not the brief's node. */
  path: string | null;
  actor: string | null;
  payload: Record<string, unknown>;
}

/**
 * A pinned Decision on this node's channel.
 *
 * `decidedBy` is a handle rather than a UUID: the brief is read by people and by agents writing
 * prose, and neither of them can do anything with an id. `excerpt` is plain text flattened out of
 * the blocks and capped — the body itself is a block array, and rendering it is not this read's
 * job.
 */
export interface BriefDecision {
  messageId: string;
  decidedBy: string | null;
  decidedAt: Date;
  note: string | null;
  excerpt: string;
}

export interface NodeBrief {
  node: Node;
  state: BriefState;
  /** The owner. */
  assignee: Principal | null;
  /**
   * The PM: who is driving this node, as against who owns it (migration 0006 G2).
   *
   * A whole `Principal` rather than a handle, matching `assignee` — a brief's two assignment
   * fields should be the same shape, and a client rendering an avatar for one needs the same
   * fields for the other. Either may be an agent; nothing here asks.
   */
  pm: Principal | null;
  parent: BriefNodeRef | null;
  /** True when the caller reached this node through a stale path (§7.3). */
  viaAlias: boolean;
  requestedPath: string | null;
  facets: {
    /**
     * `{ system: ['ui'] }`: every facet that applies here, inherited values included.
     *
     * `node.facets_resolved` verbatim — the column `facet:` matches — so this agrees with the
     * search that found the node. Which ancestor a value came from is `GET /nodes/:ref/facets`.
     */
    resolved: Record<string, string[]>;
    /** Explicit "this node does not carry the value an ancestor set". Usually empty. */
    negated: Record<string, string[]>;
  };
  children: {
    count: number;
    byCategory: StateRollup;
    /** Blocked first, then active, then the rest: what a reader needs to see, capped. */
    notable: BriefChild[];
  };
  /** Every descendant, not just direct children, so a depth limit never makes a count lie. */
  descendants: StateRollup;
  /** Incoming `blocks` edges whose source is still live. These are what stop work here. */
  blockers: BriefEdgeRef[];
  /** Incoming `blocks` edges already satisfied — a count, because nobody needs the list. */
  resolvedBlockers: number;
  /** Outgoing `blocks` edges: what this node is holding up. */
  blocking: BriefEdgeRef[];
  /** Non-`blocks` edges, counted by kind. The whole truth, however many there are. */
  relatedCounts: Record<string, number>;
  /**
   * The same edges, listed, capped at `RELATED_LIMIT`.
   *
   * `relatedCounts` stays authoritative — this is the renderable prefix of it, so a node with
   * forty `references` reports forty and names the first twenty-five. Splitting the two is what
   * keeps the brief cheap while still being enough to draw.
   */
  related: BriefRelatedEdge[];
  /**
   * Pinned Decisions on this node's channel, most recently decided first, capped by
   * `decisionLimit`. Superseded and deleted ones are excluded: the question a brief answers is
   * what holds now, and how it got there is `GET /nodes/:ref/decisions?includeSuperseded=true`.
   */
  decisions: BriefDecision[];
  activity: {
    /** Events for this node and its descendants in the last 7 days. */
    events7d: number;
    lastEventAt: Date | null;
    /** Oldest-first, so it reads as a story. Capped by `activityLimit`. */
    recent: BriefEvent[];
  };
  /**
   * The log position this brief was taken at. Feed it to `changelog` / `listEvents({ afterSeq })`
   * instead of re-reading the brief (§8.4).
   */
  cursor: bigint | null;
}

export interface NodeBriefOptions {
  /** Recent events to include. Clamped to 0..50. */
  activityLimit?: number;
  /** Notable children to name. Clamped to 0..25. */
  notableLimit?: number;
  /** Pinned Decisions to include, newest first. Clamped to 0..25. */
  decisionLimit?: number;
  /** Include archived children and descendants in counts. Defaults to false. */
  includeArchived?: boolean;
}

const DEFAULT_ACTIVITY_LIMIT = 5;
const DEFAULT_NOTABLE_LIMIT = 5;
/**
 * Five decisions. Low on purpose: a node with more than five live, unsuperseded decisions has a
 * decision list to read, not a summary to glance at, and `GET /nodes/:ref/decisions` pages it.
 */
const DEFAULT_DECISION_LIMIT = 5;

/** The excerpt cap, matched to the one every message event carries. */
const DECISION_EXCERPT_LENGTH = 280;

/**
 * How many non-`blocks` edges the brief names.
 *
 * Not an option, unlike the three limits above, because there is no reading of this list where
 * twenty-five is the wrong number: fewer and a normal node's links are truncated, more and the
 * brief stops being a glance. `relatedCounts` carries the total, so the cap never makes the
 * summary lie.
 */
const RELATED_LIMIT = 25;

/** Blocked before active before open before done before dropped — worst news first. */
const NOTABLE_ORDER: Record<StateCategory, number> = {
  blocked: 0,
  active: 1,
  open: 2,
  done: 3,
  dropped: 4,
};

const LIVE: readonly StateCategory[] = ['open', 'active', 'blocked'];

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

function clamp(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || Number.isNaN(value)) return fallback;
  return Math.max(0, Math.min(Math.trunc(value), max));
}

/**
 * Raw `execute` hands timestamps back as strings, because Drizzle installs its own type parsers
 * on the connection and they only run for its own column mappers. Declaring a `Date` and
 * returning a string is the bug `docs/api.md` records; coerce at the source.
 */
function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toBigInt(value: string | bigint | number): bigint {
  return typeof value === 'bigint' ? value : BigInt(value);
}

export async function getNodeBrief(
  ctx: OperationContext,
  ref: NodeRef,
  options: NodeBriefOptions = {},
): Promise<NodeBrief> {
  const { exec } = ctx;
  const resolved = await resolveNodeRef(exec, ref);
  authorize(ctx, 'read', resolved.node);

  const target = resolved.node;
  const activityLimit = clamp(options.activityLimit, DEFAULT_ACTIVITY_LIMIT, 50);
  const notableLimit = clamp(options.notableLimit, DEFAULT_NOTABLE_LIMIT, 25);
  const decisionLimit = clamp(options.decisionLimit, DEFAULT_DECISION_LIMIT, 25);
  const includeArchived = options.includeArchived ?? false;
  const archivedFilter = includeArchived ? sql`true` : sql`n.archived_at IS NULL`;

  // --- state, workflow -----------------------------------------------------
  const [stateRow] = await exec
    .select({
      label: workflowState.label,
      category: workflowState.category,
      workflowKey: workflow.key,
    })
    .from(workflowState)
    .innerJoin(workflow, eq(workflow.id, workflowState.workflowId))
    .where(
      and(eq(workflowState.workflowId, target.workflowId), eq(workflowState.key, target.state)),
    )
    .limit(1);

  const state: BriefState = {
    key: target.state,
    // The three-column foreign key makes a missing row impossible; the fallbacks exist so a brief
    // still renders rather than throwing if someone bypasses the constraint with a direct write.
    label: stateRow?.label ?? target.state,
    category: stateRow?.category ?? target.stateCategory,
    workflow: stateRow?.workflowKey ?? target.workflowId,
  };

  // --- assignee and pm -----------------------------------------------------
  const loadPrincipal = async (id: string | null): Promise<Principal | null> => {
    if (id === null) return null;
    const [row] = await exec.select().from(principal).where(eq(principal.id, id)).limit(1);
    if (!row) return null;
    return {
      id: row.id,
      kind: row.kind,
      handle: row.handle,
      displayName: row.displayName,
      role: row.role,
      createdAt: row.createdAt,
      disabledAt: row.disabledAt,
    };
  };
  const assignee = await loadPrincipal(target.assigneeId);
  const pm = await loadPrincipal(target.pmId);

  // --- parent --------------------------------------------------------------
  let parent: BriefNodeRef | null = null;
  if (target.parentId !== null) {
    const [row] = await exec
      .select({ id: node.id, path: node.path, title: node.title })
      .from(node)
      .where(eq(node.id, target.parentId))
      .limit(1);
    parent = row ?? null;
  }

  // --- facets --------------------------------------------------------------
  // The effective set is already on the row: `node.facets_resolved` is trigger-maintained by
  // migration 0007 and its arrays are sorted and deduplicated in SQL, so it is read verbatim
  // rather than aggregated here — exactly as `corpus.ts` and the search planner read it. Only
  // the negations still need `node_facet`, because a negation is an authored row that resolution
  // subtracts and therefore cannot appear in the column it subtracted from.
  const negatedRows = await exec
    .select({ key: nodeFacet.key, value: nodeFacet.value })
    .from(nodeFacet)
    .where(and(eq(nodeFacet.nodeId, target.id), eq(nodeFacet.negated, true)))
    .orderBy(asc(nodeFacet.key), asc(nodeFacet.value));

  const resolvedFacets: Record<string, string[]> = target.facetsResolved;
  const negated: Record<string, string[]> = {};
  for (const row of negatedRows) (negated[row.key] ??= []).push(row.value);

  // --- children ------------------------------------------------------------
  const childCategoryRows = await exec.execute<{
    state_category: string;
    count: string | number;
  }>(sql`
    SELECT n.state_category, count(*) AS count
      FROM node n
     WHERE n.parent_id = ${target.id}::uuid
       AND ${archivedFilter}
     GROUP BY n.state_category
  `);

  const childrenByCategory = emptyRollup();
  for (const row of childCategoryRows.rows) {
    addToRollup(childrenByCategory, row.state_category, Number(row.count));
  }

  const notableRows = await exec.execute<{
    id: string;
    path: string;
    title: string;
    state: string;
    state_category: string;
    assignee: string | null;
    pm: string | null;
    child_count: string | number;
  }>(sql`
    SELECT n.id,
           n.path::text AS path,
           n.title,
           n.state,
           n.state_category,
           p.handle AS assignee,
           pm.handle AS pm,
           (SELECT count(*) FROM node c WHERE c.parent_id = n.id AND ${
             includeArchived ? sql`true` : sql`c.archived_at IS NULL`
           }) AS child_count
      FROM node n
      LEFT JOIN principal p  ON p.id = n.assignee_id
      LEFT JOIN principal pm ON pm.id = n.pm_id
     WHERE n.parent_id = ${target.id}::uuid
       AND ${archivedFilter}
     ORDER BY CASE n.state_category
                WHEN 'blocked' THEN 0 WHEN 'active' THEN 1 WHEN 'open' THEN 2
                WHEN 'done' THEN 3 ELSE 4 END,
              n.sort_key
     LIMIT ${notableLimit}
  `);

  const notable: BriefChild[] = notableRows.rows.map((row) => ({
    id: row.id,
    path: row.path,
    title: row.title,
    state: row.state,
    category: isStateCategory(row.state_category) ? row.state_category : 'open',
    assignee: row.assignee,
    pm: row.pm,
    childCount: Number(row.child_count),
  }));
  notable.sort((a, b) => NOTABLE_ORDER[a.category] - NOTABLE_ORDER[b.category]);

  // --- descendants ---------------------------------------------------------
  const descendantRows = await exec.execute<{
    state_category: string;
    count: string | number;
  }>(sql`
    SELECT n.state_category, count(*) AS count
      FROM node n
     WHERE n.path <@ ${target.path}::ltree
       AND n.id <> ${target.id}::uuid
       AND ${archivedFilter}
     GROUP BY n.state_category
  `);

  const descendants = emptyRollup();
  for (const row of descendantRows.rows) {
    addToRollup(descendants, row.state_category, Number(row.count));
  }

  // --- edges ---------------------------------------------------------------
  const edgeRows = await exec.execute<{
    edge_id: string;
    direction: 'in' | 'out';
    kind: string;
    note: string | null;
    other_id: string;
    other_path: string;
    other_title: string;
    other_state: string;
    other_category: string;
  }>(sql`
    SELECT e.id AS edge_id,
           CASE WHEN e.dst_id = ${target.id}::uuid THEN 'in' ELSE 'out' END AS direction,
           e.kind,
           e.note,
           o.id AS other_id,
           o.path::text AS other_path,
           o.title AS other_title,
           o.state AS other_state,
           o.state_category AS other_category
      FROM edge e
      JOIN node o ON o.id = CASE WHEN e.dst_id = ${target.id}::uuid THEN e.src_id ELSE e.dst_id END
     WHERE e.src_id = ${target.id}::uuid OR e.dst_id = ${target.id}::uuid
     ORDER BY e.created_at
  `);

  const blockers: BriefEdgeRef[] = [];
  const blocking: BriefEdgeRef[] = [];
  const related: BriefRelatedEdge[] = [];
  const relatedCounts: Record<string, number> = {};
  let resolvedBlockers = 0;

  for (const row of edgeRows.rows) {
    if (row.kind !== 'blocks') {
      relatedCounts[row.kind] = (relatedCounts[row.kind] ?? 0) + 1;
      if (related.length < RELATED_LIMIT) {
        related.push({
          edgeId: row.edge_id,
          kind: row.kind,
          direction: row.direction,
          id: row.other_id,
          path: row.other_path,
          title: row.other_title,
          state: row.other_state,
          category: isStateCategory(row.other_category) ? row.other_category : 'open',
          note: row.note,
        });
      }
      continue;
    }
    const category = isStateCategory(row.other_category) ? row.other_category : 'open';
    const entry: BriefEdgeRef = {
      edgeId: row.edge_id,
      id: row.other_id,
      path: row.other_path,
      title: row.other_title,
      state: row.other_state,
      category,
      note: row.note,
    };
    if (row.direction === 'in') {
      // A blocker whose source is done or dropped no longer blocks anything. Listing it would
      // put stale obstacles in front of an agent that is trying to find out what to do next.
      if (LIVE.includes(category)) blockers.push(entry);
      else resolvedBlockers += 1;
    } else {
      blocking.push(entry);
    }
  }

  // --- pinned decisions ----------------------------------------------------
  // Served by `message_decision_idx (channel_id, decided_at DESC) WHERE is_decision AND
  // deleted_at IS NULL`, which 0001 reserved and 0005 deliberately left alone. The excerpt is cut
  // in SQL by the same `jsonb_block_text()` that feeds the search index, so the brief and search
  // agree about what a message says without a second definition of "the text of a block array".
  const decisionRows =
    decisionLimit === 0
      ? { rows: [] as const }
      : await exec.execute<{
          message_id: string;
          decided_by: string | null;
          decided_at: Date | string;
          note: string | null;
          excerpt: string;
        }>(sql`
          SELECT m.id                                        AS message_id,
                 p.handle                                    AS decided_by,
                 m.decided_at                                AS decided_at,
                 m.decision_note                             AS note,
                 left(jsonb_block_text(m.body), ${DECISION_EXCERPT_LENGTH}) AS excerpt
            FROM message m
            LEFT JOIN principal p ON p.id = m.decided_by
           WHERE m.channel_id = ${target.id}::uuid
             AND m.is_decision
             AND m.deleted_at IS NULL
             AND m.superseded_by IS NULL
           ORDER BY m.decided_at DESC
           LIMIT ${decisionLimit}
        `);

  const decisions: BriefDecision[] = decisionRows.rows.map((row) => ({
    messageId: row.message_id,
    decidedBy: row.decided_by,
    decidedAt: toDate(row.decided_at),
    note: row.note,
    excerpt: row.excerpt,
  }));

  // --- activity ------------------------------------------------------------
  const [activityCounts] = (
    await exec.execute<{ events_7d: string | number; last_at: Date | string | null }>(sql`
      SELECT count(*) FILTER (WHERE e.at > now() - interval '7 days') AS events_7d,
             max(e.at) AS last_at
        FROM event e
       WHERE e.node_id IN (
               SELECT d.id FROM node d WHERE d.path <@ ${target.path}::ltree
             )
    `)
  ).rows;

  const recentRows =
    activityLimit === 0
      ? { rows: [] as const }
      : await exec.execute<{
          seq: string | bigint;
          at: Date | string;
          kind: string;
          node_path: string | null;
          actor: string | null;
          payload: Record<string, unknown>;
        }>(sql`
          SELECT e.seq, e.at, e.kind, n.path::text AS node_path, p.handle AS actor, e.payload
            FROM event e
            LEFT JOIN node n ON n.id = e.node_id
            LEFT JOIN principal p ON p.id = e.actor_id
           WHERE e.node_id IN (
                   SELECT d.id FROM node d WHERE d.path <@ ${target.path}::ltree
                 )
           ORDER BY e.seq DESC
           LIMIT ${activityLimit}
        `);

  const recent: BriefEvent[] = recentRows.rows
    .map((row) => ({
      seq: toBigInt(row.seq),
      at: toDate(row.at),
      kind: row.kind,
      path: row.node_path,
      actor: row.actor,
      payload: row.payload ?? {},
    }))
    .reverse();

  const [cursorRow] = (
    await exec.execute<{ seq: string | bigint | null }>(sql`SELECT max(e.seq) AS seq FROM event e`)
  ).rows;
  const cursor =
    cursorRow?.seq === null || cursorRow?.seq === undefined ? null : toBigInt(cursorRow.seq);

  return {
    node: target,
    state,
    assignee,
    pm,
    parent,
    viaAlias: resolved.viaAlias,
    requestedPath: resolved.requestedPath,
    facets: { resolved: resolvedFacets, negated },
    children: {
      count: childrenByCategory.total,
      byCategory: childrenByCategory,
      notable,
    },
    descendants,
    blockers,
    resolvedBlockers,
    blocking,
    relatedCounts,
    related,
    decisions,
    activity: {
      events7d: Number(activityCounts?.events_7d ?? 0),
      lastEventAt:
        activityCounts?.last_at === null || activityCounts?.last_at === undefined
          ? null
          : toDate(activityCounts.last_at),
      recent,
    },
    cursor,
  };
}
