import { SLUG_MAX_LENGTH, SLUG_PATTERN } from '@lattice/schema';
import { ValidationError } from './errors.js';

/**
 * Path arithmetic.
 *
 * Paths are dot-separated `ltree` values. The functions here are pure string operations on
 * purpose: the alternative is a database round trip per prefix comparison during a move, and the
 * rules — prefix, remainder, depth — are simple enough that doing them in SQL buys nothing and
 * costs legibility.
 */

export function pathSegments(path: string): string[] {
  return path.split('.');
}

export function pathDepth(path: string): number {
  return pathSegments(path).length;
}

export function pathParent(path: string): string | null {
  const idx = path.lastIndexOf('.');
  return idx === -1 ? null : path.slice(0, idx);
}

export function pathLeaf(path: string): string {
  const idx = path.lastIndexOf('.');
  return idx === -1 ? path : path.slice(idx + 1);
}

export function childPath(parentPath: string | null, slug: string): string {
  return parentPath === null ? slug : `${parentPath}.${slug}`;
}

/** True when `path` is `ancestor` or lives beneath it — the JS twin of ltree's `<@`. */
export function isAtOrBelow(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}.`);
}

export function isStrictlyBelow(path: string, ancestor: string): boolean {
  return path.startsWith(`${ancestor}.`);
}

/**
 * Rewrite `path` by swapping one prefix for another.
 *
 * This is the operation a move performs on every descendant, and the operation alias resolution
 * performs in reverse. Returns `null` when `path` is not under `oldPrefix`, so callers cannot
 * accidentally produce a path from an unrelated branch.
 */
export function replacePrefix(path: string, oldPrefix: string, newPrefix: string): string | null {
  if (!isAtOrBelow(path, oldPrefix)) return null;
  return newPrefix + path.slice(oldPrefix.length);
}

export function assertValidSlug(slug: string): void {
  if (slug.length === 0) {
    throw new ValidationError('slug must not be empty', { slug });
  }
  if (slug.length > SLUG_MAX_LENGTH) {
    throw new ValidationError(`slug must be at most ${SLUG_MAX_LENGTH} characters`, { slug });
  }
  if (!SLUG_PATTERN.test(slug)) {
    throw new ValidationError(
      'slug must contain only letters, digits, underscores, and hyphens, and must not start with a hyphen',
      { slug },
    );
  }
}

/**
 * Derive a slug from a title.
 *
 * PascalCase, because §3 recommends it and a machine-generated slug should follow the house
 * style rather than invent a second one. A caller who disagrees passes an explicit slug; the
 * schema does not enforce casing, so this is a default and not a rule.
 *
 * Non-ASCII input is a real case — a studio will write a title in its own language — and the
 * honest failure is to say so rather than to silently produce an empty or mangled slug.
 */
export function slugFromTitle(title: string): string {
  const words = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w.length > 0);

  if (words.length === 0) {
    throw new ValidationError(
      `cannot derive a slug from title ${JSON.stringify(title)}: it contains no letters or digits. Pass an explicit slug.`,
      { title },
    );
  }

  const joined = words
    .map((w) => {
      // Preserve existing internal capitalisation (`UI`, `HUD`, `iOS`) instead of flattening it.
      const head = w[0]!.toUpperCase();
      return head + w.slice(1);
    })
    .join('');

  const truncated = joined.slice(0, SLUG_MAX_LENGTH);
  assertValidSlug(truncated);
  return truncated;
}
