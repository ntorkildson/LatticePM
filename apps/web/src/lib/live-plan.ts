import type { Event } from '@lattice/schema';

/**
 * What one event invalidates.
 *
 * The tree is cached as one query per expanded parent, so "refetch everything on any change" is
 * technically correct and visibly wrong — a teammate renaming something in another branch should
 * not blank and reload the branch you are reading. This turns an event into the smallest set of
 * cache entries that could have changed.
 *
 * Pure on purpose. It takes the event and a lookup for a node's cached parent, and returns
 * descriptors; the caller does the invalidating. That way the interesting half — which is
 * entirely "which of these payload fields means what" — is testable without a QueryClient, a
 * socket, or a server.
 */

export type Invalidation =
  | { kind: 'roots' }
  /** The children list of this node. */
  | { kind: 'children'; nodeId: string }
  /** Whichever cached children list contains this node; the caller scans. */
  | { kind: 'containing'; nodeId: string }
  | { kind: 'node'; nodeId: string }
  | { kind: 'edges'; nodeId: string }
  /**
   * Every open facet panel, not one.
   *
   * Not keyed by node, and it used to be. `facet.set` names ONE node, but since migration 0007 a
   * facet applies to that node and every descendant, and the event says nothing about the
   * subtree — the server fans a corpus delta out per affected descendant precisely because the
   * one event does not carry them. This planner has no ancestry either: it knows a node's cached
   * parent and nothing above that, so "is the open node beneath the tagged one" is a question it
   * cannot answer.
   *
   * The precise-looking alternative is the wrong one. Invalidating only the tagged node leaves a
   * descendant's panel showing the facets it had before somebody tagged its area — stale, silent,
   * and only fixed by a reload. At most one facet panel is mounted at a time, so the honest broad
   * invalidation costs one refetch. Same trade, same reasoning, as `digests` below.
   */
  | { kind: 'facets' }
  | { kind: 'events'; nodeId: string }
  /** The directory, for a role change or a new account. */
  | { kind: 'principals' }
  /**
   * One channel's messages. Both the top level and every open thread under it — a reply is a
   * page of the same channel, and the event that carries it names only the channel.
   */
  | { kind: 'messages'; nodeId: string }
  | { kind: 'decisions'; nodeId: string }
  /** Inbound references — what other channels have said *about* this node. */
  | { kind: 'references'; nodeId: string }
  | { kind: 'channelSettings'; nodeId: string }
  /**
   * Every open digest, not one.
   *
   * A digest is a read over a subtree, so a message posted anywhere changes the digest of every
   * ancestor — and this planner does not know a node's ancestors, only its cached parent. At most
   * one digest is on screen at a time, so the honest broad invalidation costs one refetch and the
   * alternative would be a wrong narrow one.
   */
  | { kind: 'digests' }
  /** The unread rollup for the whole tree. One query, so no id. */
  | { kind: 'unread' }
  /**
   * Every pending-proposal list: the open node page's and the tree's.
   *
   * Not keyed by node, on purpose. The two reads answer different questions about the same rows —
   * "waiting on this node" and "waiting anywhere" — and any decision changes both, so a narrow
   * invalidation would leave a badge on a row whose proposal has just been approved.
   */
  | { kind: 'proposals' }
  /**
   * One lens's own row: its query, its grouping, its pinned flag.
   *
   * Keyed by the id on the event, which for `lens.created` / `lens.updated` IS the lens node —
   * `lens.id REFERENCES node(id)` — so there is no lookup to do.
   */
  | { kind: 'lens'; nodeId: string }
  /** The sidebar's list of lenses. One query per filter, so no id. */
  | { kind: 'lenses' }
  /**
   * Every open lens evaluation.
   *
   * Not keyed by lens, and that is the decision in this file that needed the most thought. A lens
   * is a query over the WHOLE tree: a task created in `Art`, a state moved to blocked in
   * `Engineering`, a facet set on an ancestor six branches away — any of them can add a row to a
   * lens, remove one, or move a count between categories. Working out *which* lenses a given
   * event touches means evaluating every lens's query against the changed node, in the browser,
   * on every event. That is a matcher this planner does not have and should not grow.
   *
   * The broad answer is affordable for one specific reason: an evaluation query is only ever
   * mounted while somebody is looking at a lens, which is at most one at a time, and React Query
   * refetches only active queries. So "every open lens evaluation" is "the one on screen, if
   * there is one" — one request, and the rollup a person is reading stays true while somebody
   * else changes a state in another branch. That is the whole point of a cross-cutting view.
   */
  | { kind: 'lensResults' }
  /**
   * Everything. Reserved for a move or rename, which rewrites the path of every descendant —
   * there is no smaller honest answer, because the paths in every cached row below the moved
   * node are now wrong.
   */
  | { kind: 'all' };

/** `undefined` when the node is not in the cache at all; `null` when it is a root. */
export type ParentLookup = (nodeId: string) => string | null | undefined;

function str(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' ? value : null;
}

function bool(payload: Record<string, unknown>, key: string): boolean {
  return payload[key] === true;
}

/** A payload's array of node ids, tolerant of a producer that has not started sending it yet. */
function ids(payload: Record<string, unknown>, key: string): string[] {
  const value = payload[key];
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/** The parent's children list, or the roots list when the parent is null. */
function levelOf(parentId: string | null): Invalidation {
  return parentId === null ? { kind: 'roots' } : { kind: 'children', nodeId: parentId };
}

export function planInvalidation(event: Event, parentOf: ParentLookup): Invalidation[] {
  const payload = event.payload;
  const nodeId = event.nodeId;
  const plan: Invalidation[] = [];

  switch (event.kind) {
    case 'node.created': {
      const parentId = str(payload, 'parent_id');
      plan.push(levelOf(parentId));
      if (nodeId !== null) plan.push({ kind: 'node', nodeId }, { kind: 'events', nodeId });
      plan.push({ kind: 'lensResults' });
      break;
    }

    case 'node.moved': {
      const renamed = bool(payload, 'renamed');
      const reparented = bool(payload, 'reparented');
      if (renamed || reparented) {
        // A path rewrite reaches every descendant. Nothing smaller is true.
        plan.push({ kind: 'all' });
        break;
      }
      // A pure reorder touches one sibling list and nothing else.
      plan.push(levelOf(str(payload, 'to_parent_id')));
      if (nodeId !== null) plan.push({ kind: 'node', nodeId });
      break;
    }

    case 'node.archived': {
      if (nodeId !== null) {
        plan.push(
          { kind: 'containing', nodeId },
          { kind: 'children', nodeId },
          { kind: 'node', nodeId },
          { kind: 'events', nodeId },
        );
      }
      plan.push({ kind: 'roots' }, { kind: 'lenses' }, { kind: 'lensResults' });
      break;
    }

    case 'node.updated':
    case 'state.changed': {
      if (nodeId === null) break;
      plan.push({ kind: 'node', nodeId }, { kind: 'events', nodeId });
      const parentId = parentOf(nodeId);
      // A node the cache has never seen needs no invalidation; one whose parent is known gets a
      // precise one; one that is cached but whose parent is not gets the scan.
      if (parentId !== undefined) plan.push(levelOf(parentId));
      else plan.push({ kind: 'containing', nodeId });
      // A state change is the single most common reason a lens's rollup is now wrong: the row
      // stays in the set and moves between categories, so the list looks identical and the
      // number above it does not.
      plan.push({ kind: 'lensResults' });
      break;
    }

    /**
     * Facets, on this node and — since 0007 — on everything beneath it.
     *
     * The event names one node and changed the resolved set of a whole subtree, which is why both
     * of the invalidations that matter here are broad: `facets` for the panel of whatever node is
     * open, which may be a descendant of the tagged one, and `lensResults` for a `facet:` lens
     * whose membership just changed in a branch nobody is looking at. Each is one refetch, and
     * the narrow version of either is a stale panel that only a reload fixes.
     */
    case 'facet.set':
    case 'facet.removed': {
      if (nodeId === null) break;
      plan.push(
        { kind: 'facets' },
        { kind: 'node', nodeId },
        { kind: 'events', nodeId },
        { kind: 'lensResults' },
      );
      break;
    }

    case 'edge.created':
    case 'edge.deleted': {
      // The event is attributed to the destination, but both ends' edge lists changed.
      for (const key of ['src_id', 'dst_id']) {
        const id = str(payload, key);
        if (id !== null) plan.push({ kind: 'edges', nodeId: id });
      }
      if (nodeId !== null) plan.push({ kind: 'events', nodeId });
      // A lens row carries its own edges, so the chips on it are stale now.
      plan.push({ kind: 'lensResults' });
      break;
    }

    /**
     * Lenses (§4).
     *
     * `event.node_id` IS the lens node — `lens.id REFERENCES node(id)` — so both of these are
     * keyed without a lookup, and a subtree subscription already delivers them.
     *
     * `lens.created` is emitted BESIDE the `node.created` of the same transaction rather than
     * instead of it, so the tree-level invalidation above has already been planned by the time
     * this case runs; what is left is the two things only a lens has, which is its own row and
     * the sidebar list it may have just joined.
     *
     * `lens.updated` invalidates the results as well, and it is the entry this whole case exists
     * for: without it a lens edited in another tab keeps showing the answer to the old question.
     */
    case 'lens.created': {
      if (nodeId !== null) plan.push({ kind: 'lens', nodeId });
      plan.push({ kind: 'lenses' });
      break;
    }

    case 'lens.updated': {
      if (nodeId !== null) plan.push({ kind: 'lens', nodeId }, { kind: 'events', nodeId });
      plan.push({ kind: 'lenses' }, { kind: 'lensResults' });
      break;
    }

    /**
     * Chat.
     *
     * `event.node_id` on a message event is the channel's node, and `channel.id IS node.id`, so
     * there is no lookup to do: the id on the event is the id the message queries are keyed by.
     */
    case 'message.posted': {
      if (nodeId === null) break;
      plan.push(
        { kind: 'messages', nodeId },
        { kind: 'events', nodeId },
        { kind: 'digests' },
        // Someone else's message makes you behind; your own does not, but the server decides
        // that (your own messages never count) and answering it here would be a second policy.
        { kind: 'unread' },
      );
      break;
    }

    case 'message.edited': {
      if (nodeId === null) break;
      plan.push({ kind: 'messages', nodeId }, { kind: 'events', nodeId }, { kind: 'digests' });
      // An edited message may be a Decision, and the pinned excerpt is cut from its body.
      if (bool(payload, 'is_decision')) plan.push({ kind: 'decisions', nodeId });
      // The mentions this message still makes. They emit no reference event — nothing appeared
      // or disappeared — but the referenced node renders the message's text, and it changed.
      for (const target of ids(payload, 'reference_targets')) {
        plan.push({ kind: 'references', nodeId: target });
      }
      break;
    }

    case 'message.deleted': {
      if (nodeId === null) break;
      plan.push(
        { kind: 'messages', nodeId },
        { kind: 'decisions', nodeId },
        { kind: 'events', nodeId },
        { kind: 'digests' },
        { kind: 'unread' },
      );
      // A delete emits no `reference.removed` — the rows survive a soft delete — so this is the
      // only notice the mentioned nodes get that the sentence naming them has gone.
      for (const target of ids(payload, 'reference_targets')) {
        plan.push({ kind: 'references', nodeId: target });
      }
      break;
    }

    case 'message.decided':
    case 'message.undecided': {
      if (nodeId === null) break;
      plan.push(
        { kind: 'decisions', nodeId },
        { kind: 'messages', nodeId },
        // A Decision is part of the node's brief, so the node itself reads differently now.
        { kind: 'node', nodeId },
        { kind: 'events', nodeId },
      );
      break;
    }

    /**
     * A mention.
     *
     * `event.node_id` is the **target**, not the channel the message was posted in — that is the
     * whole cross-channel attention mechanism and it means these two invalidate the referenced
     * node's panes, not the poster's. The poster's channel already got its own `message.posted`.
     */
    case 'reference.created':
    case 'reference.removed': {
      if (nodeId === null) break;
      plan.push({ kind: 'references', nodeId }, { kind: 'events', nodeId });
      break;
    }

    case 'channel.digest.changed': {
      if (nodeId === null) break;
      plan.push(
        { kind: 'channelSettings', nodeId },
        { kind: 'digests' },
        { kind: 'events', nodeId },
      );
      break;
    }

    /** Auth. `node_id` is null on all of these except the two grant kinds. */
    case 'principal.registered':
    case 'principal.role.changed':
    case 'principal.disabled':
    case 'principal.enabled': {
      plan.push({ kind: 'principals' });
      break;
    }

    /**
     * Proposals (§8.5).
     *
     * `event.node_id` is the node the operation TARGETS, which is the id both proposal queries are
     * keyed by and the id the tree badge is drawn on, so there is no lookup to do here either.
     *
     * Nothing invalidates the node or its lists: an approval that applied something emitted the
     * underlying event too — `node.archived`, `state.changed`, `node.moved` — in the same
     * transaction and a moment earlier, and that event is already planned for by the cases above.
     * Re-deriving what `archiveNode` touches from `proposal.applied` would be a second, worse copy
     * of that knowledge, and it would be wrong for the operations this build has never heard of.
     */
    case 'proposal.created':
    case 'proposal.approved':
    case 'proposal.rejected':
    case 'proposal.withdrawn':
    case 'proposal.applied':
    case 'proposal.failed': {
      plan.push({ kind: 'proposals' });
      if (nodeId !== null) plan.push({ kind: 'events', nodeId });
      break;
    }

    default: {
      // Forward compatibility: `event.kind` is text in the database precisely so plugins can add
      // kinds. An unknown kind is not an error and not a reason to reload the world; the socket
      // will carry a node delta for anything that actually changed the corpus.
      if (nodeId !== null) plan.push({ kind: 'events', nodeId });
      break;
    }
  }

  return dedupe(plan);
}

function dedupe(plan: readonly Invalidation[]): Invalidation[] {
  if (plan.some((item) => item.kind === 'all')) return [{ kind: 'all' }];
  const seen = new Set<string>();
  const out: Invalidation[] = [];
  for (const item of plan) {
    const key = 'nodeId' in item ? `${item.kind}:${item.nodeId}` : item.kind;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}
