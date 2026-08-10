/**
 * Fractional indexing for sibling order.
 *
 * A drag reorders one row instead of renumbering a branch (§2). Keys are base-62 strings ordered
 * by plain lexicographic comparison, which is also how Postgres orders the `sort_key` column, so
 * `ORDER BY sort_key` needs no collation awareness and no integer gap maintenance.
 *
 * The invariant: for any two adjacent keys there is always a third key strictly between them.
 * The algorithm guarantees this by appending digits when a position has no room, so the only
 * cost of many reorderings in the same gap is key length.
 */

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = DIGITS.length;

function digitValue(char: string): number {
  const value = DIGITS.indexOf(char);
  if (value === -1) {
    throw new Error(`invalid sort key character ${JSON.stringify(char)}`);
  }
  return value;
}

/**
 * A key strictly between `lower` and `upper`.
 *
 * `lower === null` means "before everything", `upper === null` means "after everything".
 */
export function sortKeyBetween(lower: string | null, upper: string | null): string {
  const lo = lower ?? '';
  if (upper !== null && lo >= upper) {
    throw new Error(
      `sort key bounds out of order: ${JSON.stringify(lower)} >= ${JSON.stringify(upper)}`,
    );
  }

  let prefix = '';
  for (let i = 0; ; i++) {
    const loDigit = i < lo.length ? digitValue(lo[i]!) : 0;
    const hiDigit = upper !== null && i < upper.length ? digitValue(upper[i]!) : BASE;

    if (loDigit + 1 < hiDigit) {
      return prefix + DIGITS[Math.floor((loDigit + hiDigit) / 2)]!;
    }

    // No room at this position. Adopt the lower bound's digit and look one place deeper.
    prefix += i < lo.length ? lo[i]! : DIGITS[0]!;
  }
}

/** The key for a new last sibling. */
export function sortKeyAfter(last: string | null): string {
  return sortKeyBetween(last, null);
}

/** The key for a new first sibling. */
export function sortKeyBefore(first: string | null): string {
  return sortKeyBetween(null, first);
}
