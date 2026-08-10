import type { SubscriptionStatus } from '@lattice/sdk';
import { useLattice } from '../state/lattice.js';

/**
 * The socket's real state, not a green dot.
 *
 * `subscribe()` has six statuses and each of them means something different to a person looking
 * at a tree that has stopped moving. Collapsing them into connected/disconnected would throw away
 * the two most useful ones — catching up (your data is behind but arriving) and unauthenticated
 * (nothing will arrive, ever, and it is not the network's fault).
 *
 * The index has its own phase, shown next to it, because a live socket with a stale corpus is a
 * real state: the tree updates and the search box does not.
 */
const COPY: Record<SubscriptionStatus, { label: string; detail: string; color: string }> = {
  connecting: { label: 'connecting', detail: 'Opening the change feed.', color: '#94a3b8' },
  'catching-up': {
    label: 'catching up',
    detail: 'Replaying events missed while disconnected.',
    color: '#f59e0b',
  },
  live: { label: 'live', detail: 'Changes arrive as they happen.', color: '#22c55e' },
  reconnecting: {
    label: 'reconnecting',
    detail: 'The socket dropped. Retrying with backoff, then replaying from the last seq.',
    color: '#f97316',
  },
  closed: { label: 'closed', detail: 'Not listening for changes.', color: '#6b7280' },
  unauthenticated: {
    label: 'unauthenticated',
    detail: 'The server refused this credential. Nothing will arrive until it is replaced.',
    color: '#f26d6d',
  },
};

export function ConnectionBadge(): React.JSX.Element {
  const { connection, indexPhase, indexCount, resyncCount, lastResyncReason } = useLattice();
  const copy = COPY[connection];

  const indexDetail =
    indexPhase === 'live'
      ? `${indexCount} nodes indexed in this browser`
      : indexPhase === 'resyncing'
        ? `Re-downloading the corpus (${lastResyncReason ?? 'gap'}).`
        : indexPhase === 'failed'
          ? 'The corpus could not be loaded; search is empty.'
          : 'Loading the node corpus.';

  return (
    <span
      className="flex items-center gap-1.5 text-[11px] text-ink-faint"
      title={`${copy.detail}\n${indexDetail}${resyncCount > 1 ? `\nResyncs: ${resyncCount}` : ''}`}
      data-testid="connection-badge"
      data-status={connection}
      data-index-phase={indexPhase}
    >
      <span className="size-2 rounded-full" style={{ backgroundColor: copy.color }} />
      {copy.label}
      {indexPhase !== 'live' && <span className="text-ink-faint">· index {indexPhase}</span>}
    </span>
  );
}
