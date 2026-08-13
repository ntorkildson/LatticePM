import { useLenses } from '../../api/queries.js';
import { nodeHref } from '../../lib/router.js';
import { useLattice } from '../../state/lattice.js';

/**
 * Where a cross-cutting concern lives when the tree cannot hold it.
 *
 * A pinned lens is, by definition, a question the hierarchy has no place for: "all UI work" is
 * spread across `Design.Inventory.UI`, `Art.HUD` and `Engineering.Frontend`, and the whole reason
 * lenses exist is so nobody solves that by making `UI` a sixth branch. But a lens IS a node, so
 * it sits *somewhere* in the tree, and hunting for `Lens.UI` under a `Lens` area every morning is
 * the same friction by a different route. Hence a list, above the tree, of the ones somebody
 * marked worth keeping to hand.
 *
 * IT IS QUIET ON PURPOSE. It renders nothing at all when nothing is pinned — a first-run install
 * has no lenses and an empty box labelled "Lenses" would be an instruction to go and make some.
 * It has no rollups, no counts, and no state: those are what the lens's own page is for, and a
 * number here would be a request per lens on every page load, which is exactly what the tree's
 * one-request-for-the-whole-thing design refuses elsewhere.
 *
 * The links are `nodeHref(id)` with no view, which resolves to the lens's results (see
 * `NodePage`) — clicking a pinned concern should show the answer, not the conversation about it.
 */
export function PinnedLenses({
  selectedNodeId,
}: {
  selectedNodeId: string | null;
}): React.JSX.Element | null {
  const { authPhase } = useLattice();
  const lenses = useLenses({ pinnedOnly: true, enabled: authPhase === 'in' });
  const pinned = lenses.data ?? [];

  if (pinned.length === 0) return null;

  return (
    <nav
      aria-label="Pinned lenses"
      data-testid="pinned-lenses"
      className="shrink-0 border-b border-line px-2 py-1.5"
    >
      <p className="px-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-ink-faint">
        Lenses
      </p>
      <ul>
        {pinned.map((lens) => (
          <li key={lens.node.id}>
            <a
              href={nodeHref(lens.node.id)}
              data-testid="pinned-lens"
              data-path={lens.node.path}
              aria-current={lens.node.id === selectedNodeId ? 'page' : undefined}
              title={lens.query}
              className={`flex items-center gap-1.5 truncate rounded px-1 py-0.5 text-[12px] ${
                lens.node.id === selectedNodeId
                  ? 'bg-surface-3 text-ink'
                  : 'text-ink-dim hover:bg-surface-2 hover:text-ink'
              }`}
            >
              {/* A lens, not a folder. The glyph is the one thing distinguishing this list from
                  the tree beneath it at a glance. */}
              <span className="shrink-0 text-ink-faint">◎</span>
              <span className="truncate">{lens.node.title}</span>
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
