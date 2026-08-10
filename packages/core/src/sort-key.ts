/**
 * Sibling ordering lives in `@lattice/schema` — see `packages/schema/src/sort-key.ts`.
 *
 * The implementation moved there when the web client needed it: a drag computes the key for the
 * drop position in the browser and sends it, and a browser cannot import this package. Core
 * keeps the same names so nothing that already imported them had to change.
 */
export { sortKeyAfter, sortKeyBefore, sortKeyBetween } from '@lattice/schema';
