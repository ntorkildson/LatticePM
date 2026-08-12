import { useEffect, useRef } from 'react';
import type { Event } from '@lattice/schema';
import { nodeHref, useNavigate } from '../../lib/router.js';
import { useLattice } from '../../state/lattice.js';
import { useToasts } from '../toast.js';

/**
 * A proposal arriving while you are looking somewhere else.
 *
 * The twin of `MentionWatch`, on the same socket, with the same two suppressions — not your own,
 * and not the node already open in front of you — for the same reason: a toast about something
 * visible trains people to dismiss toasts without reading them.
 *
 * It exists because the failure mode of §8.5 is not a wrong decision, it is no decision: an agent
 * has stopped and is waiting, and if nobody notices, the gate has quietly become a way to make
 * agents useless. `proposal.created` carries the rendered `summary` and the target `path`, so the
 * toast says what is waiting and where without a second request.
 *
 * Non-humans get nothing. Only a human may decide (§8.5 P3), so an agent signed into this app
 * would be told about work it is forbidden to do anything about.
 */
export function ProposalWatch({ currentNodeId }: { currentNodeId: string | null }): null {
  const { onEvent, session } = useLattice();
  const toasts = useToasts();
  const navigate = useNavigate();

  // One ref, so the listener is registered once and never re-registered by a render.
  const state = useRef({ currentNodeId, principal: session?.principal ?? null, toasts, navigate });
  state.current = { currentNodeId, principal: session?.principal ?? null, toasts, navigate };

  useEffect(
    () =>
      onEvent((event: Event) => {
        if (event.kind !== 'proposal.created' || event.nodeId === null) return;
        const { currentNodeId: open, principal, toasts: toast, navigate: go } = state.current;
        if (principal === null || principal.kind !== 'human') return;
        if (event.actorId !== null && event.actorId === principal.id) return;
        if (event.nodeId === open) return;

        const payload = event.payload;
        const summary = typeof payload['summary'] === 'string' ? payload['summary'] : null;
        const path = typeof payload['path'] === 'string' ? payload['path'] : null;
        if (summary === null) return;
        const targetId = event.nodeId;

        toast.push({
          tone: 'info',
          message: `Waiting on you${path === null ? '' : ` at ${path}`}: ${truncate(summary)}`,
          action: { label: 'Open', run: () => go(nodeHref(targetId)) },
        });
      }),
    [onEvent],
  );

  return null;
}

const SUMMARY_MAX = 100;

function truncate(text: string): string {
  return text.length <= SUMMARY_MAX ? text : `${text.slice(0, SUMMARY_MAX - 1)}…`;
}
