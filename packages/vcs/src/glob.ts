/**
 * The glob dialect used by path-mapping rules (§11) and ref constraints.
 *
 * Pure, no I/O, and deliberately small. It is not a general-purpose glob library: it matches
 * `/`-separated paths, which covers Git repo paths (`Source/Inventory/Item.cpp`), Perforce
 * depot paths (`//depot/Art/UI/icon.png`), and refs (`refs/heads/main`) with one implementation.
 *
 * Syntax:
 *
 * | Token  | Matches                                                        |
 * |--------|----------------------------------------------------------------|
 * | `*`    | any run of characters within one segment, including empty       |
 * | `?`    | exactly one character within one segment                        |
 * | `**`   | zero or more whole segments                                     |
 * | `...`  | synonym for `**`, so Perforce depot rules paste in verbatim     |
 *
 * `**` and `...` are only globstars when they are a whole segment. `Art**` is a literal `Art`
 * followed by two within-segment wildcards, and `//depot/v1.0.0/...` keeps its dots literal.
 * Character classes, brace expansion, and negation are all deliberately absent: rules are
 * edited in-product by whoever notices the mapping is wrong, and a dialect that needs a
 * reference card is a dialect nobody will edit.
 */

const SEPARATOR = '/';

/** True when a pattern segment means "zero or more segments". */
function isGlobstar(segment: string): boolean {
  return segment === '**' || segment === '...';
}

const REGEX_SPECIALS = /[.+^${}()|[\]\\]/g;

/**
 * Compile one pattern segment to a regex source that matches exactly one path segment.
 * `*` and `?` are the only metacharacters; everything else is escaped.
 */
function segmentPattern(segment: string): string {
  let out = '';
  for (const char of segment) {
    if (char === '*') {
      out += '.*';
    } else if (char === '?') {
      out += '.';
    } else {
      out += char.replace(REGEX_SPECIALS, '\\$&');
    }
  }
  return `^${out}$`;
}

const segmentCache = new Map<string, RegExp>();

function segmentMatches(patternSegment: string, pathSegment: string): boolean {
  // Fast path: the overwhelming majority of rule segments are literal.
  if (!patternSegment.includes('*') && !patternSegment.includes('?')) {
    return patternSegment === pathSegment;
  }
  let compiled = segmentCache.get(patternSegment);
  if (compiled === undefined) {
    compiled = new RegExp(segmentPattern(patternSegment));
    segmentCache.set(patternSegment, compiled);
  }
  return compiled.test(pathSegment);
}

export interface GlobOptions {
  /**
   * Depot paths on a Windows Perforce server are case-insensitive, and so is the habit of
   * everyone typing them. Default is insensitive; a rule opts in to strictness.
   */
  caseSensitive?: boolean;
}

/**
 * Does `path` match `pattern`?
 *
 * Segment matching uses the classic wildcard backtracking algorithm rather than a compiled
 * mega-regex, because a pattern with two globstars (`**\/UI/**`) compiles to a regex with
 * ambiguous backtracking, and asset paths are long enough for that to matter.
 */
export function globMatch(pattern: string, path: string, options: GlobOptions = {}): boolean {
  const caseSensitive = options.caseSensitive ?? false;
  const pat = (caseSensitive ? pattern : pattern.toLowerCase()).split(SEPARATOR);
  const seg = (caseSensitive ? path : path.toLowerCase()).split(SEPARATOR);

  let p = 0;
  let s = 0;
  let starPattern = -1;
  let starSegment = -1;

  while (s < seg.length) {
    const patternSegment = pat[p];
    const pathSegment = seg[s];
    if (patternSegment !== undefined && pathSegment !== undefined && isGlobstar(patternSegment)) {
      // Remember where the globstar was so we can extend it on a later mismatch.
      starPattern = p;
      starSegment = s;
      p += 1;
    } else if (
      patternSegment !== undefined &&
      pathSegment !== undefined &&
      segmentMatches(patternSegment, pathSegment)
    ) {
      p += 1;
      s += 1;
    } else if (starPattern !== -1) {
      // Backtrack: let the last globstar swallow one more segment.
      starSegment += 1;
      s = starSegment;
      p = starPattern + 1;
    } else {
      return false;
    }
  }

  // Trailing globstars may match zero segments.
  while (p < pat.length && isGlobstar(pat[p] ?? '')) {
    p += 1;
  }
  return p === pat.length;
}

/**
 * Does this string look like a glob rather than a literal? Used to tell a concrete node path
 * (`Game.Inventory.UI`) from a node pattern (`Game.**.UI`) without resolving either.
 */
export function isGlobPattern(value: string): boolean {
  return value.includes('*') || value.includes('?') || value.includes('...');
}

/**
 * Node selectors are dot-separated, not slash-separated, so `Game.**.UI` has to be matched with
 * `.` as the separator. Callers that hold the node corpus use this to resolve a pattern target;
 * the linkage layer itself never does, because that would require the tree.
 */
export function globMatchDotted(pattern: string, path: string, options: GlobOptions = {}): boolean {
  return globMatch(pattern.split('.').join(SEPARATOR), path.split('.').join(SEPARATOR), options);
}
