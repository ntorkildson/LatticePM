import { describe, expect, it } from 'vitest';
import { ValidationError } from '../src/errors.js';
import {
  assertValidSlug,
  childPath,
  isAtOrBelow,
  isStrictlyBelow,
  pathDepth,
  pathLeaf,
  pathParent,
  replacePrefix,
  slugFromTitle,
} from '../src/paths.js';
import { sortKeyAfter, sortKeyBefore, sortKeyBetween } from '../src/sort-key.js';

/** Pure functions, no database. Kept separate so a Postgres outage does not hide a logic bug. */

describe('path arithmetic', () => {
  it('splits and joins', () => {
    expect(pathDepth('A')).toBe(1);
    expect(pathDepth('A.B.C')).toBe(3);
    expect(pathParent('A.B.C')).toBe('A.B');
    expect(pathParent('A')).toBeNull();
    expect(pathLeaf('A.B.C')).toBe('C');
    expect(pathLeaf('A')).toBe('A');
    expect(childPath(null, 'A')).toBe('A');
    expect(childPath('A.B', 'C')).toBe('A.B.C');
  });

  it('matches ltree containment semantics', () => {
    expect(isAtOrBelow('A.B', 'A.B')).toBe(true);
    expect(isAtOrBelow('A.B.C', 'A.B')).toBe(true);
    expect(isAtOrBelow('A.B', 'A.B.C')).toBe(false);
    // The trap: a sibling whose slug starts with the ancestor's name.
    expect(isAtOrBelow('A.Bee', 'A.B')).toBe(false);
    expect(isStrictlyBelow('A.B', 'A.B')).toBe(false);
    expect(isStrictlyBelow('A.B.C', 'A.B')).toBe(true);
  });

  it('replaces a prefix, and refuses when there is not one', () => {
    expect(replacePrefix('A.B.C', 'A.B', 'X.Y')).toBe('X.Y.C');
    expect(replacePrefix('A.B', 'A.B', 'X.Y')).toBe('X.Y');
    expect(replacePrefix('A.Bee', 'A.B', 'X.Y')).toBeNull();
    expect(replacePrefix('Q.R', 'A.B', 'X.Y')).toBeNull();
  });
});

describe('slugs', () => {
  it('accepts what ltree can hold', () => {
    for (const slug of ['A', 'Inventory', 'Vertical_Slice', 'first-pass', 'UI2', '_internal']) {
      expect(() => assertValidSlug(slug)).not.toThrow();
    }
  });

  it('rejects what ltree cannot hold, or what the query language would misread', () => {
    for (const slug of ['', 'has space', 'has.dot', 'has/slash', '-leading', 'é', 'a'.repeat(64)]) {
      expect(() => assertValidSlug(slug), slug).toThrow(ValidationError);
    }
  });

  it('derives PascalCase from a title, preserving internal capitals', () => {
    expect(slugFromTitle('inventory ui')).toBe('InventoryUi');
    expect(slugFromTitle('Inventory UI')).toBe('InventoryUI');
    expect(slugFromTitle('drag & drop')).toBe('DragDrop');
    expect(slugFromTitle('  spaced   out  ')).toBe('SpacedOut');
    expect(slugFromTitle('HUD v2')).toBe('HUDV2');
    expect(slugFromTitle('Café mix')).toBe('CafeMix');
  });

  it('refuses to guess rather than producing a mangled slug', () => {
    expect(() => slugFromTitle('???')).toThrow(ValidationError);
    expect(() => slugFromTitle('')).toThrow(ValidationError);
  });
});

describe('sort keys', () => {
  it('produces a key after, before, and between', () => {
    const first = sortKeyAfter(null);
    const second = sortKeyAfter(first);
    expect(second > first).toBe(true);

    const before = sortKeyBefore(first);
    expect(before < first).toBe(true);

    const middle = sortKeyBetween(first, second);
    expect(middle > first).toBe(true);
    expect(middle < second).toBe(true);
  });

  it('always finds room between adjacent keys, however many times you ask', () => {
    // The property that makes fractional indexing work: a drag reorders one row, forever, without
    // a renumbering pass. If this ever fails, reordering starts corrupting sibling order.
    let lower = sortKeyAfter(null);
    let upper = sortKeyAfter(lower);
    for (let i = 0; i < 200; i++) {
      const middle = sortKeyBetween(lower, upper);
      expect(middle > lower, `iteration ${i}`).toBe(true);
      expect(middle < upper, `iteration ${i}`).toBe(true);
      upper = middle;
    }

    lower = sortKeyAfter(null);
    upper = sortKeyAfter(lower);
    for (let i = 0; i < 200; i++) {
      const middle = sortKeyBetween(lower, upper);
      expect(middle > lower).toBe(true);
      expect(middle < upper).toBe(true);
      lower = middle;
    }
  });

  it('keeps appended keys in order for a long run', () => {
    const keys: string[] = [];
    let last: string | null = null;
    for (let i = 0; i < 500; i++) {
      last = sortKeyAfter(last);
      keys.push(last);
    }
    expect([...keys].sort()).toEqual(keys);
  });

  it('refuses bounds that are out of order', () => {
    expect(() => sortKeyBetween('b', 'a')).toThrow();
    expect(() => sortKeyBetween('a', 'a')).toThrow();
  });
});
