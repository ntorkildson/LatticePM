import { useEffect, useRef, useState } from 'react';
import { nodeHref } from '../../lib/router.js';
import type { TreeRow } from '../../lib/tree.js';
import { RollupBar } from '../rollup.js';
import { StateDot, type WorkflowIndex } from '../state.js';

/**
 * One row.
 *
 * Kept deliberately cheap: this renders thousands of times during a scroll, so it holds no query,
 * no context lookup beyond what it is handed, and no measurement. Everything it needs arrives as
 * props from `TreeView`, which is also what makes it renderable in a test without a server.
 */

export type DropZone = 'before' | 'into' | 'after';

/** Above this fraction of the row height is "before", below `1 - EDGE` is "after". */
const EDGE = 0.28;

/**
 * Which third of the row the pointer is in.
 *
 * Computed from the event rather than read back out of state, and used by both `dragover` (to
 * draw the indicator) and `drop` (to decide what happens). Reading the last rendered value on
 * drop would be wrong whenever the final `dragover` had not repainted yet — rare in a browser,
 * routine under a throttled main thread, and the difference between reordering and reparenting.
 */
export function dropZoneFor(bounds: DOMRect, clientY: number): DropZone {
  const height = bounds.height === 0 ? 1 : bounds.height;
  const offset = (clientY - bounds.top) / height;
  if (offset < EDGE) return 'before';
  if (offset > 1 - EDGE) return 'after';
  return 'into';
}

export function TreeRowView({
  row,
  index,
  selected,
  isCurrent,
  unread,
  unreadBelow,
  proposals,
  proposalsBelow,
  workflows,
  renaming,
  dragging,
  onSelect,
  onOpen,
  onToggle,
  onStartRename,
  onRename,
  onCancelRename,
  onCreateChild,
  onArchive,
  onDragStart,
  onDragEnd,
  onDrop,
}: {
  row: TreeRow;
  index: number;
  selected: boolean;
  isCurrent: boolean;
  /** Messages in this node's channel you have not read. 0 draws nothing. */
  unread: number;
  /** Unread strictly below this row, shown only while it is collapsed. */
  unreadBelow: number;
  /** Proposals waiting for a human decision on this node. 0 draws nothing. */
  proposals: number;
  /** Proposals waiting strictly below this row, shown only while it is collapsed. */
  proposalsBelow: number;
  workflows: WorkflowIndex;
  renaming: boolean;
  dragging: boolean;
  onSelect: () => void;
  onOpen: () => void;
  onToggle: () => void;
  onStartRename: () => void;
  onRename: (title: string) => void;
  onCancelRename: () => void;
  onCreateChild: () => void;
  onArchive: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDrop: (zone: DropZone, draggedId: string) => void;
}): React.JSX.Element {
  const { entry, depth, expanded, hasChildren, childrenLoaded } = row;
  const node = entry.node;
  const pending = node.id.startsWith('pending:');
  const [dropZone, setDropZone] = useState<DropZone | null>(null);

  return (
    <div
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={hasChildren ? expanded : undefined}
      aria-selected={selected}
      data-testid="tree-row"
      data-path={node.path}
      data-node-id={node.id}
      data-depth={depth}
      draggable={!pending && !renaming}
      onDragStart={(event) => {
        event.dataTransfer.setData('text/lattice-node', node.id);
        event.dataTransfer.effectAllowed = 'move';
        onDragStart();
      }}
      onDragEnd={() => {
        setDropZone(null);
        onDragEnd();
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('text/lattice-node')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setDropZone(dropZoneFor(event.currentTarget.getBoundingClientRect(), event.clientY));
      }}
      onDragLeave={() => setDropZone(null)}
      onDrop={(event) => {
        const draggedId = event.dataTransfer.getData('text/lattice-node');
        event.preventDefault();
        const zone = dropZoneFor(event.currentTarget.getBoundingClientRect(), event.clientY);
        setDropZone(null);
        if (draggedId !== '') onDrop(zone, draggedId);
      }}
      onClick={onSelect}
      onDoubleClick={onOpen}
      className={[
        'group relative flex h-full items-center gap-1.5 pr-3 text-[13px]',
        selected ? 'bg-surface-3' : 'hover:bg-surface-2',
        isCurrent ? 'border-l-2 border-accent' : 'border-l-2 border-transparent',
        dragging ? 'opacity-40' : '',
        pending ? 'opacity-60 italic' : '',
        dropZone === 'into' ? 'ring-1 ring-inset ring-accent' : '',
      ].join(' ')}
      style={{ paddingLeft: 8 + depth * 14 }}
    >
      {dropZone === 'before' && <DropLine position="top" />}
      {dropZone === 'after' && <DropLine position="bottom" />}

      <button
        type="button"
        tabIndex={-1}
        aria-label={expanded ? 'Collapse' : 'Expand'}
        className={`w-3 shrink-0 text-ink-faint ${hasChildren ? 'hover:text-ink' : 'invisible'}`}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
      >
        {expanded ? '▾' : '▸'}
      </button>

      <StateDot node={node} index={workflows} />

      {renaming ? (
        <RenameInput initial={node.title} onCommit={onRename} onCancel={onCancelRename} />
      ) : (
        <a
          href={nodeHref(node.id)}
          className="truncate text-ink hover:text-accent"
          onClick={(event) => {
            // Let modifier-clicks open a new tab; a plain click keeps the tree in place.
            if (event.metaKey || event.ctrlKey || event.shiftKey) return;
            event.preventDefault();
            onSelect();
            onOpen();
          }}
        >
          {node.title}
        </a>
      )}

      {/*
        Unread lives beside the title rather than in the row's right-hand rollup cluster, because
        the rollup is about the work and this is about people talking.

        Two badges, never added together. The solid one is this node's own channel. The outlined
        one is conversation somewhere below a branch you have not opened — the case that matters
        most, since most of the tree is collapsed most of the time — and keeping them separate is
        the same rule the digest follows: a parent's channel is only ever its own.
      */}
      {unread > 0 && (
        <span
          data-testid="row-unread"
          title={`${unread} unread message${unread === 1 ? '' : 's'} in this node's channel`}
          className="shrink-0 rounded-full bg-accent px-1.5 text-[10px] font-medium tabular-nums text-surface"
        >
          {unread > 99 ? '99+' : unread}
        </span>
      )}
      {unreadBelow > 0 && (
        <span
          data-testid="row-unread-below"
          title={`${unreadBelow} unread message${unreadBelow === 1 ? '' : 's'} in channels below this one`}
          className="shrink-0 rounded-full border border-accent px-1 text-[10px] tabular-nums text-accent"
        >
          {unreadBelow > 99 ? '99+' : unreadBelow}
        </span>
      )}

      {/*
        A proposal waiting on a human (§8.5).

        Amber rather than the accent, and a raised hand rather than a number alone, because this
        badge is categorically different from the unread ones beside it: unread is conversation you
        may want to read, and this is work an agent has stopped and is waiting on you to decide. It
        follows the unread pattern exactly — solid for this node, outlined for a collapsed branch —
        because that pattern is already how this tree says "something is over here", and a
        proposal nobody notices is a proposal that defeats the mechanism it belongs to.
      */}
      {proposals > 0 && (
        <span
          data-testid="row-proposals"
          title={`${proposals} proposal${proposals === 1 ? '' : 's'} waiting for a decision on this node`}
          className="shrink-0 rounded-full bg-[#f59e0b] px-1.5 text-[10px] font-medium tabular-nums text-surface"
        >
          ✋{proposals > 9 ? '9+' : proposals}
        </span>
      )}
      {proposalsBelow > 0 && (
        <span
          data-testid="row-proposals-below"
          title={`${proposalsBelow} proposal${proposalsBelow === 1 ? '' : 's'} waiting for a decision below this one`}
          className="shrink-0 rounded-full border border-[#f59e0b] px-1 text-[10px] tabular-nums text-[#f59e0b]"
        >
          ✋{proposalsBelow > 9 ? '9+' : proposalsBelow}
        </span>
      )}

      <span className="shrink-0 truncate text-[11px] text-ink-faint">{node.kind}</span>
      {node.archivedAt !== null && (
        <span className="shrink-0 rounded bg-surface-3 px-1 text-[10px] text-ink-faint">
          archived
        </span>
      )}

      <span className="ml-auto flex shrink-0 items-center gap-2">
        {expanded && !childrenLoaded && <span className="text-[11px] text-ink-faint">…</span>}
        {!expanded && <RollupBar rollup={entry.rollup} />}
        <span className="hidden gap-1 group-hover:flex">
          <RowAction label="Add child" onClick={onCreateChild}>
            +
          </RowAction>
          <RowAction label="Rename" onClick={onStartRename}>
            ✎
          </RowAction>
          <RowAction label="Archive" onClick={onArchive}>
            ⌫
          </RowAction>
        </span>
      </span>
      <span className="sr-only">{`row ${index + 1}`}</span>
    </div>
  );
}

function DropLine({ position }: { position: 'top' | 'bottom' }): React.JSX.Element {
  return (
    <span
      aria-hidden
      className={`pointer-events-none absolute left-0 right-0 h-0.5 bg-accent ${
        position === 'top' ? 'top-0' : 'bottom-0'
      }`}
    />
  );
}

function RowAction({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={label}
      title={label}
      className="rounded px-1 text-ink-faint hover:bg-surface-3 hover:text-ink"
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      {children}
    </button>
  );
}

function RenameInput({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
}): React.JSX.Element {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  return (
    <input
      ref={ref}
      aria-label="Rename node"
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onBlur={() => onCommit(value)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Enter') onCommit(value);
        if (event.key === 'Escape') onCancel();
      }}
      className="min-w-0 flex-1 rounded border border-accent bg-surface px-1 py-0 outline-none"
    />
  );
}
