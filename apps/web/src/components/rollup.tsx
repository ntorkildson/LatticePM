import type { StateRollup } from '@lattice/schema';
import { describeRollup, rollupSlices } from '../lib/tree.js';

/**
 * What a collapsed branch still tells you.
 *
 * `getSubtree` returns a rollup counting *every* descendant by category, not only the ones inside
 * the requested depth, which is the whole reason a closed row can be informative. Without this a
 * collapsed parent is a chevron and a name — you have to open it to learn whether there is
 * anything in it, and then the tree is never collapsed and virtualising it was pointless.
 */
export function RollupBar({ rollup }: { rollup: StateRollup }): React.JSX.Element | null {
  const slices = rollupSlices(rollup);
  if (slices.length === 0) return null;
  const label = describeRollup(rollup);

  return (
    <span
      className="inline-flex items-center gap-1.5"
      title={label}
      aria-label={label}
      data-testid="rollup"
      data-total={rollup.total}
    >
      <span className="flex h-1.5 w-16 overflow-hidden rounded-full bg-surface-3">
        {slices.map((slice) => (
          <span
            key={slice.category}
            style={{ width: `${slice.fraction * 100}%`, backgroundColor: slice.color }}
            data-category={slice.category}
          />
        ))}
      </span>
      <span className="tabular-nums text-[11px] text-ink-faint">{rollup.total}</span>
    </span>
  );
}
