import type { Highlight } from '@lattice/search';

export interface HighlightSpan {
  text: string;
  hit: boolean;
}

/**
 * Split a field's text at the ranges the matcher reported.
 *
 * Ranges are half-open `[start, end)` into that field's string, they may overlap, and they arrive
 * unordered, so they are merged before slicing — overlapping ranges rendered naively produce
 * doubled characters, which looks like a rendering bug rather than a match.
 */
export function highlightSpans(
  text: string,
  highlights: readonly Highlight[],
  field: Highlight['field'],
): HighlightSpan[] {
  const ranges = highlights
    .filter((highlight) => highlight.field === field)
    .map((highlight) => [
      Math.max(0, Math.min(highlight.start, text.length)),
      Math.max(0, Math.min(highlight.end, text.length)),
    ])
    .filter(([start, end]) => end! > start!)
    .sort((a, b) => a[0]! - b[0]!);

  if (ranges.length === 0) return [{ text, hit: false }];

  const merged: [number, number][] = [];
  for (const [start, end] of ranges as [number, number][]) {
    const last = merged[merged.length - 1];
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }

  const spans: HighlightSpan[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) spans.push({ text: text.slice(cursor, start), hit: false });
    spans.push({ text: text.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < text.length) spans.push({ text: text.slice(cursor), hit: false });
  return spans;
}
