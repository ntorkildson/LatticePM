import type {
  VcsFacetAssignment,
  VcsLinkTarget,
  VcsNodeSelector,
  VcsPathRule,
} from '@lattice/schema';
import { globMatch, isGlobPattern } from './glob.js';

/**
 * Path-mapping rules: the secondary linkage mechanism (§11).
 *
 * The premise is stated bluntly in the design doc and is worth keeping in front of whoever
 * edits this file: *artists will not tag anything, ever*. A linkage design that only works when
 * a commit message names a node is a design that attributes engineering work and loses every
 * asset checkin. So depot and repo path globs map to nodes and facets, and the rules live in a
 * config node inside the tree where whoever notices the mapping is wrong can fix it.
 *
 * Pure: no I/O, no tree access, no node resolution. A rule may target a node *pattern*
 * (`Game.**.UI`), and expanding that pattern needs the node corpus — the caller does it.
 */

/** Everything the matcher needs about one change. */
export interface PathRuleInput {
  /** Changed paths as the provider reports them: repo-relative, or depot-absolute for Perforce. */
  changedPaths: readonly string[];
  /** Branch/stream the change landed on, when the provider reports one. */
  ref?: string | null;
  rules: readonly VcsPathRule[];
}

export interface PathRuleResult {
  /** One entry per distinct node selector, ordered by rule priority then declaration order. */
  targets: VcsLinkTarget[];
  /**
   * Facets contributed by rules that name no node. These describe the *change* rather than any
   * node — "anything under `//depot/Art` is `discipline:art`" holds whether or not the art tree
   * maps to a node.
   */
  changeFacets: VcsFacetAssignment[];
  /** Changed paths that no rule claimed. A persistently large set means the rules need editing. */
  unmatchedPaths: string[];
}

/** Normalised rule defaults, so callers can pass sparse literals from stored JSONB. */
type ResolvedRule = VcsPathRule & {
  priority: number;
  caseSensitive: boolean;
  facets: VcsFacetAssignment[];
};

function resolveRule(
  rule: VcsPathRule,
  declarationOrder: number,
): ResolvedRule & { order: number } {
  return {
    ...rule,
    priority: rule.priority ?? 0,
    caseSensitive: rule.caseSensitive ?? false,
    facets: rule.facets ?? [],
    order: declarationOrder,
  };
}

/**
 * Does this rule apply to the ref the change landed on?
 *
 * A rule with no `ref` constraint applies everywhere. A rule *with* one does not apply when the
 * provider reports no ref at all — better to leave a change unattributed and visible in the
 * bucket than to apply a `refs/heads/main`-scoped rule to a change that might be on a feature
 * branch.
 */
function refApplies(rule: ResolvedRule, ref: string | null | undefined): boolean {
  if (rule.ref === undefined) return true;
  if (ref === null || ref === undefined || ref === '') return false;
  return globMatch(rule.ref, ref, { caseSensitive: rule.caseSensitive });
}

function toSelector(node: string): VcsNodeSelector {
  return { selector: node, kind: isGlobPattern(node) ? 'pattern' : 'path' };
}

/**
 * Match changed paths against rules.
 *
 * **Each changed path is claimed by exactly one rule** — the highest-priority rule that matches
 * it, ties broken by declaration order. That is what makes overlapping rules usable: a studio
 * writes a broad `//depot/Art/...` rule and a specific `//depot/Art/UI/...` rule at higher
 * priority, and an inventory icon lands on the UI node rather than on both.
 *
 * Across *different* paths, multiple targets are expected and correct: §11 says a change may
 * attach to several nodes when it touches several mapped trees, which is the normal shape of a
 * Perforce changelist that moves an asset and updates the code that loads it.
 */
export function matchPathRules(input: PathRuleInput): PathRuleResult {
  const rules = input.rules.map(resolveRule);
  // Highest priority first; declaration order is the tiebreak, so rule order in the config node
  // stays meaningful to whoever wrote it.
  const ordered = [...rules].sort((a, b) => b.priority - a.priority || a.order - b.order);
  const applicable = ordered.filter((rule) => refApplies(rule, input.ref));

  const claims = new Map<string, string[]>(); // ruleId -> claimed paths
  const unmatchedPaths: string[] = [];

  for (const path of input.changedPaths) {
    const winner = applicable.find((rule) =>
      globMatch(rule.match, path, { caseSensitive: rule.caseSensitive }),
    );
    if (winner === undefined) {
      unmatchedPaths.push(path);
      continue;
    }
    const existing = claims.get(winner.id);
    if (existing === undefined) claims.set(winner.id, [path]);
    else existing.push(path);
  }

  const targetsBySelector = new Map<string, VcsLinkTarget>();
  const changeFacets: VcsFacetAssignment[] = [];
  const seenChangeFacets = new Set<string>();

  for (const rule of applicable) {
    const matchedPaths = claims.get(rule.id);
    if (matchedPaths === undefined) continue;

    if (rule.node === undefined) {
      for (const facet of rule.facets) {
        const key = `${facet.key}=${facet.value}`;
        if (seenChangeFacets.has(key)) continue;
        seenChangeFacets.add(key);
        changeFacets.push(facet);
      }
      continue;
    }

    const existing = targetsBySelector.get(rule.node);
    if (existing === undefined) {
      targetsBySelector.set(rule.node, {
        node: toSelector(rule.node),
        source: 'path-rule',
        facets: dedupeFacets(rule.facets),
        ruleId: rule.id,
        matchedPaths: [...matchedPaths],
      });
    } else {
      // Two rules, same node: merge. The first (higher-priority) rule keeps `ruleId`, because
      // that is the rule an admin should open when the attachment looks wrong.
      existing.matchedPaths.push(...matchedPaths);
      existing.facets = dedupeFacets([...existing.facets, ...rule.facets]);
    }
  }

  return {
    targets: [...targetsBySelector.values()],
    changeFacets,
    unmatchedPaths,
  };
}

function dedupeFacets(facets: readonly VcsFacetAssignment[]): VcsFacetAssignment[] {
  const seen = new Set<string>();
  const out: VcsFacetAssignment[] = [];
  for (const facet of facets) {
    const key = `${facet.key}=${facet.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(facet);
  }
  return out;
}
