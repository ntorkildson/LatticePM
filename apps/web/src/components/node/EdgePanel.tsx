import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { EDGE_KINDS, type Edge, type EdgeKind, type Node } from '@lattice/schema';
import { queryKeys } from '../../api/keys.js';
import { useEdges } from '../../api/queries.js';
import { newIdempotencyKey } from '../../lib/idempotency.js';
import { describeError } from '../../lib/errors.js';
import { nodeHref } from '../../lib/router.js';
import { useLattice } from '../../state/lattice.js';
import { useToasts } from '../toast.js';
import { SectionTitle } from './NodePage.js';

/**
 * Edges, as navigable links.
 *
 * An edge is the third mechanism — the tree carries place, facets carry aspect, edges carry
 * dependency — and the thing that makes it useful in a UI is direction. `blocks` is not
 * symmetric, so the panel splits it: what this node blocks, and what is blocking it. The
 * symmetric kinds are listed once.
 *
 * Edges reference UUIDs, never paths, which is why a move never touches one and why these links
 * keep working across any rename.
 */
export function EdgePanel({ node }: { node: Node }): React.JSX.Element {
  const edges = useEdges(node.id);
  const { client } = useLattice();
  const queryClient = useQueryClient();
  const toasts = useToasts();
  const [adding, setAdding] = useState(false);

  const all = edges.data ?? [];
  const blocking = all.filter((edge) => edge.kind === 'blocks' && edge.srcId === node.id);
  const blockedBy = all.filter((edge) => edge.kind === 'blocks' && edge.dstId === node.id);
  const other = all.filter((edge) => edge.kind !== 'blocks');

  const remove = (edge: Edge): void => {
    void client.edges
      .delete(edge.id, { idempotencyKey: newIdempotencyKey('edge-delete') })
      .then(() => queryClient.invalidateQueries({ queryKey: queryKeys.edges(node.id) }))
      .catch((error: unknown) => toasts.push({ tone: 'error', message: describeError(error) }));
  };

  return (
    <section data-testid="edge-panel">
      <div className="flex items-baseline justify-between">
        <SectionTitle>Edges</SectionTitle>
        <button
          type="button"
          className="text-[11px] text-ink-faint hover:text-ink"
          onClick={() => setAdding((current) => !current)}
        >
          {adding ? 'cancel' : '+ link'}
        </button>
      </div>

      {adding && (
        <AddEdgeForm
          node={node}
          onDone={() => {
            setAdding(false);
            void queryClient.invalidateQueries({ queryKey: queryKeys.edges(node.id) });
          }}
        />
      )}

      {edges.isLoading && <p className="text-ink-faint">…</p>}
      {!edges.isLoading && all.length === 0 && !adding && (
        <p className="text-[12px] text-ink-faint">No links.</p>
      )}

      <EdgeGroup title="blocks" edges={blocking} otherEnd="dst" onRemove={remove} />
      <EdgeGroup title="blocked by" edges={blockedBy} otherEnd="src" onRemove={remove} />
      <EdgeGroup
        title="related"
        edges={other}
        otherEnd="either"
        selfId={node.id}
        onRemove={remove}
      />
    </section>
  );
}

function EdgeGroup({
  title,
  edges,
  otherEnd,
  selfId,
  onRemove,
}: {
  title: string;
  edges: readonly Edge[];
  otherEnd: 'src' | 'dst' | 'either';
  selfId?: string;
  onRemove: (edge: Edge) => void;
}): React.JSX.Element | null {
  if (edges.length === 0) return null;
  return (
    <div className="mt-2" data-testid={`edge-group-${title.replace(/\s+/g, '-')}`}>
      <p className="text-[11px] text-ink-faint">{title}</p>
      <ul>
        {edges.map((edge) => {
          const target =
            otherEnd === 'src'
              ? edge.srcId
              : otherEnd === 'dst'
                ? edge.dstId
                : edge.srcId === selfId
                  ? edge.dstId
                  : edge.srcId;
          return (
            <li key={edge.id} className="flex items-center gap-2">
              <a href={nodeHref(target)} className="truncate font-mono text-[12px] text-accent">
                {target.slice(0, 8)}…
              </a>
              {/*
                Kind AND direction, from rows this panel already holds. `relates-to` reads the
                same both ways; `implements` and `derived-from` do not, and a list showing only
                the kind left the reader to work out which end they were standing on. The arrow
                points away from this node when this node is the edge's source.
              */}
              {otherEnd === 'either' && (
                <span
                  className="text-[10px] text-ink-faint"
                  data-testid="edge-kind"
                  data-direction={edge.srcId === selfId ? 'out' : 'in'}
                >
                  {edge.srcId === selfId ? '→' : '←'} {edge.kind}
                </span>
              )}
              {edge.note !== null && (
                <span className="truncate text-[11px] text-ink-faint">{edge.note}</span>
              )}
              <button
                type="button"
                aria-label="Remove link"
                className="ml-auto text-ink-faint hover:text-danger"
                onClick={() => onRemove(edge)}
              >
                ×
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Adding a link.
 *
 * The target is typed as a path or a UUID and sent as-is: the API accepts either, so there is no
 * resolution step here and no picker to keep in sync with the tree. A `blocks` edge that would
 * close a cycle comes back with the chain in `details.cycle`, which `describeError` renders as
 * the chain rather than as a constraint name.
 */
function AddEdgeForm({ node, onDone }: { node: Node; onDone: () => void }): React.JSX.Element {
  const { client } = useLattice();
  const toasts = useToasts();
  const [kind, setKind] = useState<EdgeKind>('relates-to');
  const [target, setTarget] = useState('');
  const [direction, setDirection] = useState<'out' | 'in'>('out');

  return (
    <form
      className="mt-2 flex flex-col gap-1.5 rounded border border-line p-2"
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = target.trim();
        if (trimmed === '') return;
        const self = { id: node.id };
        const other =
          trimmed.includes('-') && !trimmed.includes('.') ? { id: trimmed } : { path: trimmed };
        void client.edges
          .create(
            {
              kind,
              src: direction === 'out' ? self : other,
              dst: direction === 'out' ? other : self,
            },
            { idempotencyKey: newIdempotencyKey('edge') },
          )
          .then(() => {
            setTarget('');
            onDone();
          })
          .catch((error: unknown) => toasts.push({ tone: 'error', message: describeError(error) }));
      }}
    >
      <div className="flex gap-1.5">
        <select
          aria-label="Edge kind"
          value={kind}
          onChange={(event) => setKind(event.target.value as EdgeKind)}
          className="rounded border border-line bg-surface-2 px-1 py-0.5 text-[12px]"
        >
          {EDGE_KINDS.map((edgeKind) => (
            <option key={edgeKind} value={edgeKind}>
              {edgeKind}
            </option>
          ))}
        </select>
        <select
          aria-label="Direction"
          value={direction}
          onChange={(event) => setDirection(event.target.value as 'out' | 'in')}
          className="rounded border border-line bg-surface-2 px-1 py-0.5 text-[12px]"
        >
          <option value="out">this → other</option>
          <option value="in">other → this</option>
        </select>
      </div>
      <input
        aria-label="Target node path or id"
        placeholder="Game.Inventory.UI or a UUID"
        value={target}
        onChange={(event) => setTarget(event.target.value)}
        className="rounded border border-line bg-surface px-1.5 py-1 font-mono text-[12px] outline-none focus:border-accent"
      />
      <button
        type="submit"
        className="rounded border border-line bg-surface-2 px-2 py-1 text-[12px] hover:bg-surface-3"
      >
        Link
      </button>
    </form>
  );
}
