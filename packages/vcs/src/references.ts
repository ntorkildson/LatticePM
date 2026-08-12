import type { VcsLinkSource } from '@lattice/schema';

/**
 * Explicit node references parsed out of a commit message or changelist description (§11).
 *
 * Two forms, both explicit, both winning outright over path rules:
 *
 * ```
 * Fix stack-split rounding on partial pickups
 *
 * Lattice: Game.Inventory.UI
 * ```
 *
 * and inline `#Game.Inventory.UI` anywhere in the body.
 *
 * This module is pure. It takes a string and returns paths; it does not resolve them, does not
 * touch `path_alias`, and does not know whether the node exists. Resolution is the caller's
 * job precisely because it needs the database and this needs to be exhaustively testable.
 */

/** One parsed reference, before any resolution against the tree. */
export interface NodeReference {
  /** The dot path as written, e.g. `Game.Inventory.UI`. May be stale; resolve through aliases. */
  path: string;
  /** `explicit-trailer` when the path appeared in a `Lattice:` line, else `explicit-inline`. */
  source: Extract<VcsLinkSource, 'explicit-inline' | 'explicit-trailer'>;
}

export interface ParseReferencesOptions {
  /**
   * Trailer keys to honour, case-insensitively. Defaults to `Lattice`, which is the trailer the
   * design doc bakes in. Configurable because the codename is a placeholder (§14 q2) and a
   * studio that renames the product should not have to rewrite its commit history.
   */
  trailerKeys?: string[];
}

const DEFAULT_TRAILER_KEYS = ['Lattice'];

const SEGMENT_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const SEGMENT_MAX_LENGTH = 63;

/**
 * Characters that may appear in a reference token after the `#`. Deliberately includes `.`, so
 * `#Game..Inventory` is consumed whole and then *rejected*, rather than silently degrading to
 * `#Game` — a half-parsed reference attaches a commit to the wrong node, which is worse than
 * not attaching it at all.
 */
const REFERENCE_TOKEN = /(^|[^A-Za-z0-9_#])#([A-Za-z0-9_.-]+)/g;

/**
 * Is this a well-formed node path?
 *
 * Rejects empty segments (`Game..UI`), segments starting with a hyphen (which would collide
 * with negation in the query language of §6.4), over-long segments, and the all-numeric case.
 *
 * The all-numeric rule earns its place: `#1234` is muscle memory from every issue tracker
 * anyone on the team has used, and turning it into a reference to a node named `1234` produces
 * a permanently wrong attachment that nobody notices. A numeric *leaf* under a real parent
 * (`Ops.Release.2026`) is still fine — only a bare number is rejected.
 */
export function isValidNodePath(value: string): boolean {
  if (value.length === 0) return false;
  const segments = value.split('.');
  const allValid = segments.every(
    (segment) => segment.length <= SEGMENT_MAX_LENGTH && SEGMENT_PATTERN.test(segment),
  );
  if (!allValid) return false;
  if (segments.length === 1 && /^[0-9]+$/.test(segments[0] ?? '')) return false;
  return true;
}

/**
 * Blank out fenced code blocks and inline code spans, preserving length and line structure.
 *
 * Commit messages quote diffs, shell transcripts, and log lines constantly, and those are full
 * of `#`. A `#` inside a fence is a comment marker or a CSS colour, never a node reference, and
 * a parser that cannot tell the difference will attach half the studio's commits to nodes named
 * after shell comments. Replacing with spaces rather than deleting keeps every offset stable so
 * a caller can still map a reference back to a position in the original text.
 */
export function maskCodeRegions(message: string): string {
  const masked = maskFencedBlocks(message);
  return maskInlineCode(masked);
}

function blank(text: string): string {
  // Newlines survive so that line-oriented trailer parsing still sees the right line numbers.
  return text.replace(/[^\n]/g, ' ');
}

function maskFencedBlocks(message: string): string {
  const lines = message.split('\n');
  const out: string[] = [];
  let fence: { char: string; length: number } | null = null;

  for (const line of lines) {
    const opener = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === null) {
      if (opener !== null) {
        const marker = opener[1] ?? '';
        fence = { char: marker[0] ?? '`', length: marker.length };
        out.push(blank(line));
      } else {
        out.push(line);
      }
      continue;
    }
    // Inside a fence: everything is masked, including the closing line.
    out.push(blank(line));
    if (opener !== null) {
      const marker = opener[1] ?? '';
      if ((marker[0] ?? '') === fence.char && marker.length >= fence.length) {
        fence = null;
      }
    }
  }

  return out.join('\n');
}

function maskInlineCode(message: string): string {
  let out = '';
  let index = 0;
  while (index < message.length) {
    if (message[index] !== '`') {
      out += message[index];
      index += 1;
      continue;
    }
    let runLength = 0;
    while (message[index + runLength] === '`') runLength += 1;
    const open = message.slice(index, index + runLength);
    const closeIndex = message.indexOf(open, index + runLength);
    if (closeIndex === -1) {
      // Unbalanced backtick run: not a code span, so leave the text alone.
      out += open;
      index += runLength;
      continue;
    }
    const end = closeIndex + runLength;
    out += blank(message.slice(index, end));
    index = end;
  }
  return out;
}

/** One inline `#path` token, with where it sits in the ORIGINAL string. */
export interface InlineReferenceSpan {
  /** Index of the `#`. */
  start: number;
  /** Index one past the last character of the accepted path. */
  end: number;
  /** The path as written, trailing prose punctuation already trimmed. */
  path: string;
}

/**
 * Every inline `#path` in a message, with its offsets.
 *
 * The offsets are the reason this exists separately from `parseNodeReferences`, which answers
 * "which nodes does this mention" and throws the positions away. A renderer needs them: to draw
 * `#Game.Inventory.UI` as a link and the prose around it as prose, it has to know exactly which
 * characters the parser accepted — and a UI that ran its own regex would eventually draw a link
 * over something the server did not record, or fail to draw one it did.
 *
 * Offsets index the original string. `maskCodeRegions` is length-preserving precisely so that
 * stays true: a `#` inside a fence or a code span is skipped without shifting anything after it.
 */
export function scanInlineReferences(message: string): InlineReferenceSpan[] {
  const masked = maskCodeRegions(message);
  const spans: InlineReferenceSpan[] = [];

  REFERENCE_TOKEN.lastIndex = 0;
  let match = REFERENCE_TOKEN.exec(masked);
  while (match !== null) {
    const raw = match[2] ?? '';
    // Trailing dots and hyphens are prose, not path: "closes #Game.Inventory." ends a sentence.
    const trimmed = raw.replace(/[.-]+$/, '');
    if (isValidNodePath(trimmed)) {
      // `match[1]` is the single character of context the pattern consumed before the `#`, empty
      // at the start of the string.
      const start = match.index + (match[1] ?? '').length;
      spans.push({ start, end: start + 1 + trimmed.length, path: trimmed });
    }
    match = REFERENCE_TOKEN.exec(masked);
  }

  return spans;
}

/**
 * Parse both reference forms out of a message.
 *
 * Results are deduplicated by path, preserving first-appearance order. When a path appears both
 * inline and in a trailer, the trailer wins the `source` label: writing the trailer is the
 * deliberate act, and the ingest UI shows the deliberate form.
 */
export function parseNodeReferences(
  message: string,
  options: ParseReferencesOptions = {},
): NodeReference[] {
  const masked = maskCodeRegions(message);
  const trailerKeys = options.trailerKeys ?? DEFAULT_TRAILER_KEYS;

  const trailerPaths = parseTrailers(masked, trailerKeys);
  const inlinePaths = parseInline(masked);

  const trailerSet = new Set(trailerPaths);
  const ordered = [...inlinePaths, ...trailerPaths];
  const seen = new Set<string>();
  const references: NodeReference[] = [];

  for (const path of ordered) {
    if (seen.has(path)) continue;
    seen.add(path);
    references.push({
      path,
      source: trailerSet.has(path) ? 'explicit-trailer' : 'explicit-inline',
    });
  }

  return references;
}

/**
 * Already masked, so `scanInlineReferences` masking again is idempotent — masking replaces code
 * with spaces, and there is no code left in the output to find. One acceptance rule, one place.
 */
function parseInline(masked: string): string[] {
  return scanInlineReferences(masked).map((span) => span.path);
}

function parseTrailers(masked: string, trailerKeys: string[]): string[] {
  if (trailerKeys.length === 0) return [];
  const keyAlternation = trailerKeys
    .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const trailerLine = new RegExp(`^[ \\t]*(?:${keyAlternation})[ \\t]*:[ \\t]*(.+)$`, 'gim');

  const found: string[] = [];
  let match = trailerLine.exec(masked);
  while (match !== null) {
    // One trailer may carry several nodes: `Lattice: Game.Inventory.UI, Game.Combat.HUD`.
    for (const token of (match[1] ?? '').split(/[,;\s]+/)) {
      const candidate = token.replace(/^#/, '').replace(/[.-]+$/, '');
      if (candidate.length > 0 && isValidNodePath(candidate)) found.push(candidate);
    }
    match = trailerLine.exec(masked);
  }
  return found;
}
