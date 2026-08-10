/**
 * Path globs.
 *
 * `*` matches within one path segment. `**` matches zero or more whole segments. Both are
 * case-insensitive, because path casing is a convention (§3 recommends PascalCase, the schema
 * refuses to enforce it) and nobody typing a glob wants to be told their capitalisation is wrong.
 *
 * The compiled regular expression deliberately uses only constructs that POSIX and JavaScript
 * agree on — literal characters, `[^.]`, `.*`, `?`, `*`, and grouping. That is what lets the
 * Postgres provider push a glob down as `path::text ~* $1` instead of post-filtering it, and it
 * is the reason globs are a separate AST node from `regex`, which is JavaScript-only.
 */

const GLOB_CHARS = /[*]/;

/** True when a `path:` value should be treated as a glob rather than as a substring. */
export function looksLikeGlob(value: string): boolean {
  return GLOB_CHARS.test(value);
}

function escapeLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** One segment, where `*` means "any run of characters that are not a dot". */
function segmentPattern(segment: string): string {
  return segment.split('*').map(escapeLiteral).join('[^.]*');
}

export interface CompiledGlob {
  /** The regular expression source, without anchors, safe for both JS and POSIX engines. */
  readonly source: string;
  readonly regex: RegExp;
}

/**
 * Compile a dot-separated glob into an anchored, case-insensitive regular expression.
 *
 * `Game.Inventory.**` matches `Game.Inventory` and everything beneath it — a subtree glob
 * includes its root, which is what "everything in the Inventory subtree" means to the person
 * who typed it.
 */
export function compileGlob(pattern: string): CompiledGlob {
  const segments = pattern.split('.');
  let source = '';
  let pendingAnySegments = false;

  for (const segment of segments) {
    if (segment === '**') {
      pendingAnySegments = true;
      continue;
    }
    const piece = segmentPattern(segment);
    if (source === '') {
      source = pendingAnySegments ? `(?:[^.]+\\.)*${piece}` : piece;
    } else if (pendingAnySegments) {
      source += `(?:\\.[^.]+)*\\.${piece}`;
    } else {
      source += `\\.${piece}`;
    }
    pendingAnySegments = false;
  }

  if (pendingAnySegments) {
    // A trailing `**` means "this node and everything below it".
    source = source === '' ? '.*' : `${source}(?:\\..*)?`;
  }

  return { source: `^${source}$`, regex: new RegExp(`^${source}$`, 'i') };
}
