import { useCallback, useState } from 'react';
import { readJson, STORAGE_KEYS, writeJson } from '../lib/storage.js';

/**
 * Which branches are open, across reloads.
 *
 * Stored as node UUIDs rather than paths, so a branch stays open through a rename or a move —
 * which is the case where losing your place is most annoying, because a rename is exactly when
 * you were looking at that branch. Ids of nodes that no longer exist are harmless: they are set
 * membership tests against a tree that never asks about them.
 */
export interface Expansion {
  expanded: ReadonlySet<string>;
  isExpanded: (nodeId: string) => boolean;
  toggle: (nodeId: string) => void;
  expand: (nodeId: string) => void;
  collapse: (nodeId: string) => void;
  /** Open every ancestor of a node, so a search result can be revealed in place. */
  expandAll: (nodeIds: readonly string[]) => void;
  collapseAll: () => void;
}

export function useExpansion(): Expansion {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(readJson<string[]>(STORAGE_KEYS.expanded, [])),
  );

  const commit = useCallback((next: Set<string>): void => {
    writeJson(STORAGE_KEYS.expanded, [...next]);
    setExpanded(next);
  }, []);

  return {
    expanded,
    isExpanded: useCallback((nodeId: string) => expanded.has(nodeId), [expanded]),
    toggle: useCallback(
      (nodeId: string) => {
        const next = new Set(expanded);
        if (!next.delete(nodeId)) next.add(nodeId);
        commit(next);
      },
      [expanded, commit],
    ),
    expand: useCallback(
      (nodeId: string) => {
        if (expanded.has(nodeId)) return;
        commit(new Set(expanded).add(nodeId));
      },
      [expanded, commit],
    ),
    collapse: useCallback(
      (nodeId: string) => {
        if (!expanded.has(nodeId)) return;
        const next = new Set(expanded);
        next.delete(nodeId);
        commit(next);
      },
      [expanded, commit],
    ),
    expandAll: useCallback(
      (nodeIds: readonly string[]) => {
        const next = new Set(expanded);
        let changed = false;
        for (const id of nodeIds) {
          if (!next.has(id)) {
            next.add(id);
            changed = true;
          }
        }
        if (changed) commit(next);
      },
      [expanded, commit],
    ),
    collapseAll: useCallback(() => {
      commit(new Set());
    }, [commit]),
  };
}
