import { useState } from 'react';
import type { Node, Proposal } from '@lattice/schema';
import { useNodeProposals } from '../../api/queries.js';
import { useDecideProposal } from '../../api/mutations.js';
import { describeError } from '../../lib/errors.js';
import { canDecideProposal } from '../../lib/proposals.js';
import { nodeHref } from '../../lib/router.js';
import { useLattice } from '../../state/lattice.js';
import { Timestamp, useAuthors } from '../channel/format.js';

/**
 * What an agent is waiting on, at the top of the node it wants to change.
 *
 * §8.5: an agent's destructive call does not execute, it becomes a proposal, and a human decides.
 * This is the human's half of that, and it is on the node page rather than in a queue somewhere
 * because the decision needs the node in front of it — the state, the objective, the conversation
 * underneath — and a queue is a screen you have to remember to open.
 *
 * Four things it is careful about:
 *
 *   **Nothing pending renders nothing.** No empty panel, no "no proposals" line. Most nodes never
 *   have one and a permanent empty box would cost every node page a strip of chrome to say so.
 *
 *   **The summary is the headline.** `Proposal.summary` is derived server-side from the operation
 *   and its params — "archive 'Game.Audio' and everything beneath it" — and it renders for an
 *   operation this build has never heard of, which a client-side switch on `operation` would not.
 *   The raw operation name is shown beside it, small, for the reader who wants to know which
 *   endpoint is about to be called.
 *
 *   **A control that is certain to be refused is not drawn.** An agent, a service, or a member
 *   looking at a `deleteMessage` gets the reason instead of a button. See `canDecideProposal` for
 *   the one case a browser cannot decide — a contractor's grants — and why it errs towards
 *   offering the button.
 *
 *   **A refusal stays attached to the proposal it refused.** Not a toast: the interesting failure
 *   is the stale-target 409, which means the node moved or was archived after the sentence was
 *   written, and that has to be readable next to the sentence it invalidates rather than in a
 *   notification that disappears after eight seconds.
 */
export function ProposalPanel({ node }: { node: Node }): React.JSX.Element | null {
  const proposals = useNodeProposals(node.id);
  const pending = proposals.data ?? [];

  // Deliberately silent while loading and on error. A node page whose proposal list failed still
  // shows the node; the failure surfaces the moment somebody tries to act on a proposal, and a
  // red bar above every node page because one read 500'd would be worse than the gap.
  if (pending.length === 0) return null;

  return (
    <section
      data-testid="proposal-panel"
      className="shrink-0 rounded border border-accent-dim bg-surface-1 px-3 py-2"
    >
      <h2 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-accent">
        {pending.length === 1 ? 'Proposal waiting' : `${pending.length} proposals waiting`}
      </h2>
      <ul className="flex flex-col gap-2">
        {pending.map((proposal) => (
          <ProposalRow key={proposal.id} proposal={proposal} node={node} />
        ))}
      </ul>
    </section>
  );
}

function ProposalRow({ proposal, node }: { proposal: Proposal; node: Node }): React.JSX.Element {
  const { session } = useLattice();
  const authors = useAuthors();
  const decide = useDecideProposal();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const proposer = authors(proposal.proposedBy);
  const verdict = canDecideProposal(session?.principal, proposal.operation);
  const busy = decide.isPending;

  const run = (decision: 'approve' | 'reject'): void => {
    setError(null);
    decide.mutate(
      { proposalId: proposal.id, decision, ...(note.trim() === '' ? {} : { note: note.trim() }) },
      { onError: (failure) => setError(describeError(failure)) },
    );
  };

  return (
    <li data-testid="proposal" data-proposal-id={proposal.id} className="flex flex-col gap-1">
      <p className="text-ink">{proposal.summary}</p>

      <p className="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-faint">
        <span className="text-ink-dim">{proposer?.handle ?? 'an agent'}</span>
        {proposer !== undefined && proposer.kind !== 'human' && (
          <span className="rounded bg-surface-3 px-1 text-[10px]">{proposer.kind}</span>
        )}
        <span>proposed</span>
        <Timestamp at={proposal.createdAt} />
        <span>·</span>
        {/*
          The target as it was WHEN THE PROPOSAL WAS WRITTEN, not the node's path now. They are
          normally the same string; when they are not, this is the proposal the server is about to
          refuse, and showing the current path here would hide exactly that.
        */}
        <a
          href={nodeHref(proposal.targetPath)}
          data-testid="proposal-target"
          className="font-mono hover:text-accent"
          title={
            proposal.targetPath === node.path
              ? 'The node this would change'
              : `Proposed against ${proposal.targetPath}; this node is now at ${node.path}`
          }
        >
          {proposal.targetPath}
        </a>
        <span>·</span>
        <code className="text-[10px]">{proposal.operation}</code>
      </p>

      {verdict.allowed ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            aria-label="Decision note"
            placeholder="Optional note"
            value={note}
            disabled={busy}
            onChange={(event) => setNote(event.target.value)}
            className="min-w-0 flex-1 rounded border border-line bg-surface px-1.5 py-1 text-[12px] outline-none focus:border-accent"
          />
          <button
            type="button"
            data-testid="proposal-approve"
            disabled={busy}
            className="rounded border border-accent-dim bg-surface-2 px-2 py-1 text-[12px] text-accent hover:bg-surface-3 disabled:opacity-50"
            onClick={() => run('approve')}
          >
            Approve
          </button>
          <button
            type="button"
            data-testid="proposal-reject"
            disabled={busy}
            className="rounded border border-line bg-surface-2 px-2 py-1 text-[12px] text-danger hover:bg-surface-3 disabled:opacity-50"
            onClick={() => run('reject')}
          >
            Reject
          </button>
        </div>
      ) : (
        <p data-testid="proposal-cannot-decide" className="text-[11px] text-ink-faint">
          {verdict.reason}
        </p>
      )}

      {error !== null && (
        <p role="alert" data-testid="proposal-error" className="text-[11px] text-danger">
          {error}
        </p>
      )}
    </li>
  );
}
