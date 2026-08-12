import { isValidNodePath, scanInlineReferences } from '@lattice/vcs';
import type { LocalNodeProvider } from '@lattice/search';
import type { Query } from '@lattice/search';

/**
 * `#path` mentions, in the browser.
 *
 * Two jobs, both answered without a request, and both leaning on things that already exist.
 *
 * **Rendering.** `scanInlineReferences` from `@lattice/vcs` is the same acceptance rule the
 * server used when it decided whether to write a `message_reference` row — same regex, same
 * code-fence masking, same rejection of `#1234`. Using it here is what stops the client drawing
 * a link over something the server did not record. Whether the path *resolves* is then answered
 * against the in-browser node corpus, which is already synced and already current; an
 * unresolvable token renders as plain text, exactly as the contract says it should.
 *
 * **Autocomplete.** The same corpus the ⌘K palette searches, queried the same synchronous way,
 * so typing `#` costs nothing over the network. The corpus is a `LocalNodeProvider` and it is
 * already in the app's context — reusing it is the point, and building a second index of paths
 * would be a second thing to keep current.
 *
 * The one honest divergence from the server: a **stale** path resolves server-side through
 * `path_alias`, and the corpus holds only current paths, so a mention typed against an old
 * address renders as plain text here while the server has recorded the reference correctly. The
 * failure direction is the safe one — text rather than a link to the wrong place — and the
 * mention still shows up on the target node, which is where it matters.
 */

export interface ResolvedMention {
  id: string;
  path: string;
  title: string;
}

export type MessageSegment =
  { kind: 'text'; text: string } | { kind: 'ref'; text: string; target: ResolvedMention | null };

/**
 * Look one path up in the corpus, exactly.
 *
 * `path:` is a contains match, so the candidates are filtered down to the exact path afterwards.
 * The AST is built here rather than by handing `parseQuery` a string: a path is user text and
 * the query language has its own metacharacters, so composing a query out of it would be the
 * client's own little injection bug.
 */
export function resolveMention(index: LocalNodeProvider, path: string): ResolvedMention | null {
  if (!isValidNodePath(path)) return null;
  const query: Query = { op: 'field', field: 'path', cmp: 'contains', value: path };
  const { results } = index.querySync(query, { limit: 50, includeArchived: true });
  const hit = results.find((result) => result.path === path);
  return hit === undefined ? null : { id: hit.id, path: hit.path, title: hit.title };
}

/**
 * Split message text into prose and mentions, in order.
 *
 * Adjacent prose is not merged across a rejected token: a `#` the parser did not accept is
 * ordinary text and lands in the surrounding segment, which is the whole point of driving this
 * from the parser's offsets rather than from a split on `#`.
 */
export function segmentMessage(text: string, index: LocalNodeProvider | null): MessageSegment[] {
  const spans = scanInlineReferences(text);
  if (spans.length === 0) return text === '' ? [] : [{ kind: 'text', text }];

  const segments: MessageSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      segments.push({ kind: 'text', text: text.slice(cursor, span.start) });
    }
    segments.push({
      kind: 'ref',
      text: text.slice(span.start, span.end),
      target: index === null ? null : resolveMention(index, span.path),
    });
    cursor = span.end;
  }
  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) });
  return segments;
}

// ---------------------------------------------------------------------------
// The composer's `#` autocomplete
// ---------------------------------------------------------------------------

export interface MentionToken {
  /** Index of the `#`. */
  start: number;
  /** Index one past the last typed character — the caret. */
  end: number;
  /** What has been typed after the `#`, possibly empty. */
  query: string;
}

/**
 * The `#…` token the caret is currently inside, if any.
 *
 * Scans backwards from the caret over the characters a path may contain and stops at the `#`.
 * The character *before* the `#` has to be a boundary — the same rule the parser uses — so a
 * `#` in the middle of a word (`C#`, `rgb(#fff)`) never opens the menu.
 *
 * Returns null the moment the caret leaves the token, which is what closes the menu when
 * somebody types a space.
 */
export function mentionTokenAt(text: string, caret: number): MentionToken | null {
  let index = caret;
  while (index > 0 && /[A-Za-z0-9_.-]/.test(text[index - 1]!)) index -= 1;
  if (index === 0 || text[index - 1] !== '#') return null;

  const start = index - 1;
  const before = start === 0 ? '' : text[start - 1]!;
  if (before !== '' && /[A-Za-z0-9_#]/.test(before)) return null;

  return { start, end: caret, query: text.slice(index, caret) };
}

/**
 * Candidates for a `#…` token, straight out of the corpus.
 *
 * Zero network per keystroke, because this is the same synchronous scan the palette runs. An
 * empty token offers the most recently touched nodes rather than nothing: `#` on its own is a
 * question, and "nothing matches" is the wrong answer to it.
 */
export function mentionCandidates(
  index: LocalNodeProvider,
  token: string,
  limit = 8,
): ResolvedMention[] {
  const query: Query =
    token === '' ? { op: 'all' } : { op: 'field', field: 'path', cmp: 'contains', value: token };
  const { results } = index.querySync(query, { limit });
  return results.map((result) => ({ id: result.id, path: result.path, title: result.title }));
}

/**
 * Replace the token under the caret with a full path, and say where the caret goes next.
 *
 * A trailing space is appended so typing continues cleanly — unless the text already carries on
 * with whitespace, in which case adding one would leave a double space in the middle of a
 * sentence somebody is still writing.
 */
export function applyMention(
  text: string,
  token: MentionToken,
  path: string,
): { text: string; caret: number } {
  const rest = text.slice(token.end);
  const inserted = /^\s/.test(rest) ? `#${path}` : `#${path} `;
  return {
    text: text.slice(0, token.start) + inserted + rest,
    caret: token.start + inserted.length,
  };
}
