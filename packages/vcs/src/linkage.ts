import type { VcsChange, VcsLinkage, VcsLinkTarget, VcsPathRule } from '@lattice/schema';
import { isGlobPattern } from './glob.js';
import { matchPathRules } from './path-rules.js';
import { parseNodeReferences, type ParseReferencesOptions } from './references.js';

/**
 * The fallback ordering of §11, in one pure function.
 *
 * > An explicit reference wins outright; if there is none, path rules apply and a change may
 * > attach to several nodes if it touches several mapped trees; if neither produces a match,
 * > the change lands in an unattributed bucket node.
 *
 * "Outright" is implemented literally: when the message names a node, path rules do not run at
 * all. A human who took the trouble to write `Lattice: Game.Inventory.UI` has said where the
 * change belongs, and quietly adding three more nodes from depot globs makes that statement
 * untrue. A caller that wants both can run `matchPathRules` itself and merge — but it should
 * have to say so.
 *
 * The bucket is the load-bearing part. Unmatched work is *visible and triageable* rather than
 * silently discarded, and a bucket that keeps filling up is the signal that the rules need
 * editing. Nothing here ever returns an empty target list.
 */

/** §11 names this node. Configurable, because the four roots are a recommendation (§14 q3). */
export const DEFAULT_UNATTRIBUTED_NODE = 'Meta.Unattributed.Changes';

export interface LinkChangeInput {
  /** Commit message or changelist description, verbatim. */
  message: string;
  /**
   * Changed paths, or `null` when the provider has not resolved them yet
   * (`capabilities.pathsWithEvent === false`). `null` means path rules cannot run: the change
   * either has an explicit reference or lands in the bucket until paths are resolved.
   */
  changedPaths?: readonly string[] | null;
  ref?: string | null;
  rules?: readonly VcsPathRule[];
  unattributedNode?: string;
  trailerKeys?: ParseReferencesOptions['trailerKeys'];
  /**
   * Optional existence check for an explicit reference, supplied by the caller that holds the
   * tree. Keeps this function pure — the predicate is an input like any other — while closing
   * the one hole the parser cannot close on its own.
   *
   * `#FF00AA` in "set the tint to #FF00AA" is a syntactically perfect node path, and so is a
   * typo. Without this, either would win outright over the path rules and take the change with
   * it into a node that does not exist. With it, unresolvable references are dropped and the
   * change falls through to path rules and then to the bucket, where a human can see it.
   *
   * The predicate should accept a *stale* path that resolves through `path_alias` — a reference
   * written before a rename must still land (§11).
   */
  knownNode?: (path: string) => boolean;
}

export function linkChange(input: LinkChangeInput): VcsLinkage {
  const parsed = parseNodeReferences(input.message, { trailerKeys: input.trailerKeys });
  const knownNode = input.knownNode;
  const references =
    knownNode === undefined
      ? parsed
      : // A pattern reference is resolved against the corpus later, so it bypasses the check.
        parsed.filter((reference) => isGlobPattern(reference.path) || knownNode(reference.path));

  if (references.length > 0) {
    const targets: VcsLinkTarget[] = references.map((reference) => ({
      node: {
        selector: reference.path,
        kind: isGlobPattern(reference.path) ? 'pattern' : 'path',
      },
      source: reference.source,
      facets: [],
      matchedPaths: [],
    }));
    return { resolution: 'explicit', targets };
  }

  const rules = input.rules ?? [];
  const changedPaths = input.changedPaths ?? null;
  if (changedPaths !== null && rules.length > 0) {
    const matched = matchPathRules({ changedPaths, ref: input.ref, rules });
    if (matched.targets.length > 0) {
      return { resolution: 'path-rule', targets: matched.targets };
    }
  }

  return {
    resolution: 'unattributed',
    targets: [
      {
        node: { selector: input.unattributedNode ?? DEFAULT_UNATTRIBUTED_NODE, kind: 'path' },
        source: 'unattributed',
        facets: [],
        matchedPaths: [],
      },
    ],
  };
}

/** Convenience wrapper: link a change record straight from a provider. */
export function linkVcsChange(
  change: VcsChange,
  options: Omit<LinkChangeInput, 'message' | 'changedPaths' | 'ref'> = {},
): VcsLinkage {
  return linkChange({
    ...options,
    message: change.message,
    changedPaths: change.changedPaths,
    ref: change.ref,
  });
}
