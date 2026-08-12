import { useMemo } from 'react';
import type { Principal } from '@lattice/schema';
import { usePrincipals } from '../../api/queries.js';
import { nodeHref } from '../../lib/router.js';
import { segmentMessage } from '../../lib/mentions.js';
import { useLattice } from '../../state/lattice.js';

/**
 * The small shared pieces of the channel: who said it, when, and what a `#path` looks like.
 */

/** Author id → principal. One query for the whole app; the directory is short and cached. */
export function useAuthors(): (id: string) => Principal | undefined {
  const principals = usePrincipals();
  const byId = useMemo(() => {
    const map = new Map<string, Principal>();
    for (const principal of principals.data ?? []) map.set(principal.id, principal);
    return map;
  }, [principals.data]);
  return (id) => byId.get(id);
}

/**
 * A timestamp a person can read at a glance.
 *
 * Relative inside the last day, because "4m" is what you want to know about a conversation, and
 * absolute after that, because "17d" is not. The full value is always in the `title`, so nothing
 * is actually lost to the abbreviation.
 */
export function Timestamp({ at }: { at: Date }): React.JSX.Element {
  const elapsed = Date.now() - at.getTime();
  const minutes = Math.floor(elapsed / 60_000);
  const label =
    minutes < 1
      ? 'now'
      : minutes < 60
        ? `${minutes}m`
        : minutes < 60 * 24
          ? `${Math.floor(minutes / 60)}h`
          : at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

  return (
    <time dateTime={at.toISOString()} title={at.toLocaleString()} className="text-ink-faint">
      {label}
    </time>
  );
}

/**
 * Message text, with `#path` mentions rendered as navigable links.
 *
 * A resolved mention becomes a link to the node; an unresolvable one stays plain text, which is
 * the contract — a mention typo should look like what it is rather than like a broken link. The
 * resolution is a synchronous lookup in the corpus this browser already holds, so a message list
 * of any length costs no requests to render.
 */
export function MessageText({ text }: { text: string }): React.JSX.Element {
  const { searchIndex, corpusVersion } = useLattice();
  const segments = useMemo(
    () => segmentMessage(text, searchIndex),
    // `corpusVersion` is the dependency that matters: the index is mutable and never changes
    // identity, so this counter is the only signal that a path which did not resolve a moment ago
    // resolves now — a node created in another window turns an existing message's plain `#Foo`
    // into a link with no refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [text, searchIndex, corpusVersion],
  );

  return (
    <span className="whitespace-pre-wrap break-words">
      {segments.map((segment, index) =>
        segment.kind === 'text' ? (
          <span key={index}>{segment.text}</span>
        ) : segment.target === null ? (
          <span
            key={index}
            data-testid="mention-unresolved"
            title="No node at this path. Stored as text."
            className="text-ink-faint"
          >
            {segment.text}
          </span>
        ) : (
          <a
            key={index}
            data-testid="mention-link"
            data-path={segment.target.path}
            href={nodeHref(segment.target.path)}
            title={segment.target.title}
            className="rounded bg-accent-dim/40 px-0.5 font-medium text-accent hover:underline"
          >
            {segment.text}
          </a>
        ),
      )}
    </span>
  );
}
