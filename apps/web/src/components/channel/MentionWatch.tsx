import { useEffect, useRef } from 'react';
import type { Event } from '@lattice/schema';
import { nodeHref, useNavigate } from '../../lib/router.js';
import { useLattice } from '../../state/lattice.js';
import { useToasts } from '../toast.js';

/**
 * A mention arriving.
 *
 * This is the difference between "pulls attention across channels" and "there is a report you
 * could go and read". `reference.created` carries the **target** node as its `node_id` — that is
 * the whole cross-channel mechanism, and it rides the socket this app already has — plus a short
 * plain-text `excerpt` and the `source_path`, which is exactly enough to say what happened
 * without a second request.
 *
 * Two suppressions, both deliberate:
 *
 *   - **Your own mentions do not notify you.** You were there; you typed it.
 *   - **A mention of the node you are already looking at does not notify you either**, because it
 *     is arriving on screen in front of you, and a toast about something visible is the kind of
 *     noise that trains people to dismiss toasts without reading them.
 *
 * The toast's action navigates to the target's Mentions view rather than to the source channel:
 * the question a mention raises is "what is being said about my node", and that view answers it
 * and keeps answering it after the toast is gone.
 */
export function MentionWatch({ currentNodeId }: { currentNodeId: string | null }): null {
  const { onEvent, session } = useLattice();
  const toasts = useToasts();
  const navigate = useNavigate();

  // Everything the listener needs, read through one ref, so the listener itself is registered
  // once and never re-registered by a render. `onEvent` is the app's single socket, fanned out.
  const state = useRef({ currentNodeId, myId: session?.principal.id ?? null, toasts, navigate });
  state.current = { currentNodeId, myId: session?.principal.id ?? null, toasts, navigate };

  useEffect(
    () =>
      onEvent((event: Event) => {
        if (event.kind !== 'reference.created' || event.nodeId === null) return;
        const { currentNodeId: open, myId, toasts: toast, navigate: go } = state.current;
        if (event.actorId !== null && event.actorId === myId) return;
        if (event.nodeId === open) return;

        const payload = event.payload;
        const source = typeof payload['source_path'] === 'string' ? payload['source_path'] : null;
        const excerpt = typeof payload['excerpt'] === 'string' ? payload['excerpt'] : '';
        const targetId = event.nodeId;

        toast.push({
          tone: 'info',
          message: `Mentioned in ${source ?? 'another channel'}: ${truncate(excerpt)}`,
          action: { label: 'Open', run: () => go(nodeHref(targetId, { view: 'mentions' })) },
        });
      }),
    [onEvent],
  );

  return null;
}

const EXCERPT_MAX = 100;

function truncate(text: string): string {
  return text.length <= EXCERPT_MAX ? text : `${text.slice(0, EXCERPT_MAX - 1)}…`;
}
