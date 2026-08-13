import type { StateRollup } from '@lattice/schema';
import { CATEGORY_COLORS, ROLLUP_ORDER } from '../../lib/tree.js';

/**
 * A lens's answer, before the list.
 *
 * The counts are over the WHOLE match set and never over the page, which is the property that
 * makes a lens worth opening: "all UI work, everywhere" is a question about a number first and a
 * list second, and a number computed from fifty visible rows out of two hundred would be a
 * confident lie.
 *
 * IT BRANCHES ON `state_category`, NEVER ON `state`. That is not a style preference — a lens is
 * the one view in this product that routinely spans four workflows at once, so `approved`,
 * `shipped` and `landed` are three different words for `done` and the reader does not know which
 * discipline uses which. The five categories are the only vocabulary every branch shares.
 *
 * **`blocked` is drawn differently on purpose.** Everything else here is a count; blocked is the
 * reason somebody opened a cross-cutting view in the first place. It gets the danger-adjacent
 * colour at full strength and it never collapses into "other", even at zero — a lens that showed
 * nothing where the blocked count belongs would make "is anything stuck?" a question you have to
 * ask twice.
 */

const EMPHASIS = 'blocked';

export function LensRollup({
  rollup,
  size = 'md',
  testId = 'lens-rollup',
}: {
  rollup: StateRollup;
  /** `sm` is the per-group heading; `md` is the one above the whole result set. */
  size?: 'sm' | 'md';
  testId?: string;
}): React.JSX.Element {
  const large = size === 'md';
  return (
    <div
      className={`flex flex-wrap items-center ${large ? 'gap-3' : 'gap-2'}`}
      data-testid={testId}
      data-total={rollup.total}
      data-blocked={rollup.blocked}
    >
      <span
        className={`tabular-nums font-semibold text-ink ${large ? 'text-[20px]' : 'text-[13px]'}`}
      >
        {rollup.total}
      </span>
      <span className={`text-ink-faint ${large ? 'text-[12px]' : 'text-[11px]'}`}>
        {rollup.total === 1 ? 'node' : 'nodes'}
      </span>

      {/* The bar. Proportions of the whole set, so its shape is the answer at a glance. */}
      <span
        className={`flex overflow-hidden rounded-full bg-surface-3 ${
          large ? 'h-2 w-40' : 'h-1.5 w-24'
        }`}
        aria-hidden
      >
        {ROLLUP_ORDER.filter((category) => rollup[category] > 0).map((category) => (
          <span
            key={category}
            data-category={category}
            style={{
              width: `${(rollup[category] / Math.max(rollup.total, 1)) * 100}%`,
              backgroundColor: CATEGORY_COLORS[category],
            }}
          />
        ))}
      </span>

      {ROLLUP_ORDER.map((category) => {
        const count = rollup[category];
        const emphasised = category === EMPHASIS;
        // Zero is worth showing for blocked and worth hiding for everything else: the first is a
        // reassurance somebody came here for, the rest are noise on every heading.
        if (count === 0 && !emphasised) return null;
        return (
          <span
            key={category}
            data-testid="rollup-count"
            data-category={category}
            className={`flex items-center gap-1 rounded px-1.5 py-0.5 tabular-nums ${
              large ? 'text-[12px]' : 'text-[11px]'
            } ${emphasised && count > 0 ? 'font-semibold' : ''}`}
            style={
              emphasised && count > 0
                ? {
                    backgroundColor: `${CATEGORY_COLORS.blocked}26`,
                    color: CATEGORY_COLORS.blocked,
                  }
                : undefined
            }
          >
            <span
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: CATEGORY_COLORS[category] }}
            />
            <span className={emphasised && count > 0 ? '' : 'text-ink-dim'}>{count}</span>
            <span className={emphasised && count > 0 ? '' : 'text-ink-faint'}>{category}</span>
          </span>
        );
      })}
    </div>
  );
}
