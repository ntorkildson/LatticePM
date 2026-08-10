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
  | { kind: 'facets'; nodeId: string }
  | { kind: 'events'; nodeId: string }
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
      plan.push({ kind: 'roots' });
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
      break;
    }

    case 'facet.set':
    case 'facet.removed': {
      if (nodeId === null) break;
      plan.push({ kind: 'facets', nodeId }, { kind: 'node', nodeId }, { kind: 'events', nodeId });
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
    const key =
      item.kind === 'roots' || item.kind === 'all' ? item.kind : `${item.kind}:${item.nodeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}
