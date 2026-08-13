import { useEffect, useState } from 'react';
import type { Node, Principal } from '@lattice/schema';
import { useNode, useNodeEvents, usePrincipals } from '../../api/queries.js';
import { usePatchNode } from '../../api/mutations.js';
import { describeError } from '../../lib/errors.js';
import { nodeHref, pathCrumbs, useNavigate, type NodeView } from '../../lib/router.js';
import { useToasts } from '../toast.js';
import { ChannelPanel } from '../channel/ChannelPanel.js';
import { LensView } from '../lens/LensView.js';
import { StateBadge, useWorkflowIndex } from '../state.js';
import { EdgePanel } from './EdgePanel.js';
import { EventLog } from './EventLog.js';
import { FacetPanel } from './FacetPanel.js';
import { ProposalPanel } from './ProposalPanel.js';

/**
 * The node page.
 *
 * One node, everything about it, and nothing about its subtree — the tree is next to it and
 * answers that question already.
 *
 * The state picker is built from the node's own workflow, fetched by id, never from a list in
 * this file. That is the visible consequence of D2: two nodes open side by side can offer
 * completely different state sets, and neither is special-cased.
 *
 * **The channel is the bottom two-thirds and it is not a tab off to one side.** A node's record
 * and a node's conversation are the same subject, and the layout says so: what the node *is*
 * across the top, what is being said about it below, and the panels that annotate it down the
 * right. The details block scrolls on its own so a long objective cannot squeeze the
 * conversation out of the pane.
 *
 * **A lens is one of these pages, not another one.** `kind: 'lens'` gets the same header — the
 * same title, the same breadcrumb, the same state, the same id — and a different body, because a
 * lens IS a node and giving it a page of its own would mean two places that both have to know
 * how a node is renamed. What differs is which face shows first: `view` arrives UNDEFINED when
 * the hash names none, and the default is resolved here rather than in the router because only
 * here is the node's kind known. A lens opens on its results; everything else opens on its
 * conversation. A message deep link overrides both, since somebody following `#/n/x/m/<id>` is
 * being sent to a sentence.
 */
export function NodePage({
  nodeRef,
  view,
  highlightMessageId,
}: {
  nodeRef: string;
  /** Absent means "the default face of this node", which depends on its kind. */
  view: NodeView | undefined;
  highlightMessageId: string | null;
}): React.JSX.Element {
  const navigate = useNavigate();
  const toasts = useToasts();
  const workflows = useWorkflowIndex();
  const resolved = useNode(nodeRef);
  const patch = usePatchNode();

  const node = resolved.data?.node;

  /**
   * A stale path is data, not an error.
   *
   * The SDK surfaces an alias hit as `viaAlias` rather than following it, so the URL in the
   * address bar can be corrected to the canonical path. Without this, a bookmark to a renamed
   * node keeps working but keeps *saying* the old name, and the two drift apart forever.
   */
  useEffect(() => {
    if (resolved.data?.viaAlias !== true || node === undefined) return;
    toasts.push({
      tone: 'info',
      message: `${resolved.data.requestedPath ?? 'That path'} has moved to ${node.path}.`,
    });
    navigate(nodeHref(node.path));
  }, [resolved.data, node, navigate, toasts]);

  if (resolved.isLoading) return <div className="p-6 text-ink-dim">Loading…</div>;
  if (resolved.isError) {
    return (
      <div className="p-6 text-danger" role="alert">
        {describeError(resolved.error)}
      </div>
    );
  }
  if (node === undefined) return <div className="p-6 text-ink-dim">Nothing here.</div>;

  const workflow = workflows.byId.get(node.workflowId);
  const isLens = node.kind === 'lens';
  const face: NodeView = view ?? (isLens && highlightMessageId === null ? 'lens' : 'channel');

  const apply = (patchBody: Parameters<typeof patch.mutate>[0]['patch']): void => {
    patch.mutate(
      { nodeId: node.id, patch: patchBody },
      { onError: (error) => toasts.push({ tone: 'error', message: describeError(error) }) },
    );
  };

  return (
    <article className="flex h-full min-h-0 flex-col overflow-hidden" data-testid="node-page">
      <header className="shrink-0 border-b border-line px-6 py-4">
        <Breadcrumb path={node.path} />
        <EditableTitle
          key={node.id + node.title}
          value={node.title}
          onCommit={(title) => apply({ title })}
        />
        <div className="mt-3 flex flex-wrap items-center gap-4 text-[12px]">
          <StatePicker node={node} onPick={(state) => apply({ state })} />
          <Field label="kind">
            <span className="rounded bg-surface-2 px-1.5 py-0.5">{node.kind}</span>
          </Field>
          <SlugEditor
            key={`${node.id}-${node.slug}`}
            node={node}
            onCommit={(slug) => apply({ slug })}
          />
          <Field label="workflow">
            <span className="text-ink-dim">{workflow?.label ?? '…'}</span>
          </Field>
          <PrincipalPicker
            label="assignee"
            testId="assignee-picker"
            ariaLabel="Assignee"
            value={node.assigneeId}
            onPick={(assigneeId) => apply({ assigneeId })}
          />
          <PrincipalPicker
            label="pm"
            testId="pm-picker"
            ariaLabel="PM"
            value={node.pmId}
            onPick={(pmId) => apply({ pmId })}
          />
          <Field label="id">
            <code className="text-[11px] text-ink-faint">{node.id}</code>
          </Field>
        </div>

        {/*
          Only on a lens, and only two entries: the question and the conversation about it. It is
          not a tab strip bolted onto every node — the three channel views already have one inside
          the channel, where they belong — it is the one switch a lens needs, because a lens is
          the only kind whose default face is not its channel.
        */}
        {isLens && <LensFaceSwitch node={node} face={face} />}
      </header>

      {face === 'lens' ? (
        /*
          The proposal panel is drawn above the results too, not only on the conversation face.

          An agent's `DELETE /lenses/:ref` is gated and becomes a proposal on the lens node — and a
          lens OPENS on its results, so leaving the panel on the other face meant the one thing
          waiting on the reader was on the one page they had no reason to open. The wrapper is
          `empty:hidden` rather than conditional, because `ProposalPanel` already returns null when
          nothing is pending: without it an empty div would cost every lens a strip of padding to
          say nothing, and with it the ordinary case renders exactly what it rendered before.
        */
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="shrink-0 px-6 pt-4 empty:hidden">
            <ProposalPanel node={node} />
          </div>
          <LensView node={node} />
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-6 overflow-hidden p-6 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="flex min-h-0 min-w-0 flex-col gap-4">
            {/*
            Above the record and above the conversation, because it is the one thing on this page
            that is waiting on the reader. It renders nothing at all when nothing is pending, so
            the ordinary node page is unchanged.
          */}
            <ProposalPanel node={node} />

            <div className="flex max-h-[38%] shrink-0 flex-col gap-4 overflow-auto pr-1">
              <section>
                <SectionTitle>Objective</SectionTitle>
                <EditableText
                  key={`${node.id}-objective`}
                  value={node.objective ?? ''}
                  placeholder="What does done look like?"
                  onCommit={(objective) =>
                    apply({ objective: objective === '' ? null : objective })
                  }
                />
              </section>

              <section>
                <SectionTitle>Notes</SectionTitle>
                <EditableText
                  key={`${node.id}-body`}
                  value={node.body ?? ''}
                  placeholder="Anything longer."
                  rows={4}
                  onCommit={(body) => apply({ body: body === '' ? null : body })}
                />
              </section>
            </div>

            <ChannelPanel node={node} view={face} highlightMessageId={highlightMessageId} />
          </div>

          <aside className="flex min-w-0 flex-col gap-6 overflow-auto">
            <FacetPanel node={node} />
            <EdgePanel node={node} />
            <EventLogPanel node={node} />
          </aside>
        </div>
      )}
    </article>
  );
}

/**
 * Results or conversation, for a lens.
 *
 * Links rather than buttons: both faces of a lens are addressable — `#/n/Lens.UI` and
 * `#/n/Lens.UI/channel` — so this is navigation and has to behave like it. Arrow keys move
 * between them, matching the channel's own tab strip and the tree.
 *
 * The conversation entry names `channel` in its href even though that is the router's default for
 * every other kind, because for a lens it is not: an empty view means `lens` here, so the URL has
 * to spell the other one out.
 */
function LensFaceSwitch({ node, face }: { node: Node; face: NodeView }): React.JSX.Element {
  const navigate = useNavigate();
  const entries: { key: NodeView; label: string }[] = [
    { key: 'lens', label: 'Results' },
    { key: 'channel', label: 'Conversation' },
  ];
  return (
    <div
      role="tablist"
      aria-label="Lens views"
      data-testid="lens-face-switch"
      className="mt-3 flex items-center gap-1"
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const index = entries.findIndex((entry) => entry.key === face);
        const next = entries[(index + 1) % entries.length]!;
        navigate(nodeHref(node.path, { view: next.key }));
      }}
    >
      {entries.map((entry) => (
        <a
          key={entry.key}
          role="tab"
          aria-selected={entry.key === face}
          tabIndex={entry.key === face ? 0 : -1}
          data-testid={`lens-face-${entry.key}`}
          href={nodeHref(node.path, { view: entry.key })}
          className={`rounded px-2 py-0.5 text-[12px] ${
            entry.key === face
              ? 'bg-surface-3 text-ink'
              : 'text-ink-dim hover:bg-surface-2 hover:text-ink'
          }`}
        >
          {entry.label}
        </a>
      ))}
    </div>
  );
}

function EventLogPanel({ node }: { node: Node }): React.JSX.Element {
  const events = useNodeEvents(node.id);
  return (
    <section>
      <SectionTitle>Recent activity</SectionTitle>
      <EventLog events={events.data ?? []} loading={events.isLoading} />
    </section>
  );
}

function Breadcrumb({ path }: { path: string }): React.JSX.Element {
  const crumbs = pathCrumbs(path);
  return (
    <nav aria-label="Breadcrumb" data-testid="breadcrumb" className="text-[12px] text-ink-faint">
      {crumbs.map((crumb, index) => (
        <span key={crumb.path}>
          {index > 0 && <span className="px-1">/</span>}
          <a href={nodeHref(crumb.path)} className="font-mono hover:text-accent">
            {crumb.label}
          </a>
        </span>
      ))}
    </nav>
  );
}

/**
 * The state picker.
 *
 * Options come from the node's workflow — its labels, its colours, its order. When the workflow
 * enforces transitions, the states that are not reachable from here are shown disabled rather
 * than hidden, because "why can I not set this" is a better question to be able to ask than
 * "where did that option go".
 */
function StatePicker({
  node,
  onPick,
}: {
  node: Node;
  onPick: (state: string) => void;
}): React.JSX.Element {
  const workflows = useWorkflowIndex();
  const workflow = workflows.byId.get(node.workflowId);
  const [open, setOpen] = useState(false);

  const allowed = (key: string): boolean => {
    if (workflow === undefined || !workflow.enforceTransitions) return true;
    if (key === node.state) return true;
    return workflow.transitions.some((t) => t.fromState === node.state && t.toState === key);
  };

  return (
    <div className="relative">
      <button
        type="button"
        data-testid="state-picker"
        className="flex items-center gap-1 rounded hover:bg-surface-2"
        onClick={() => setOpen((current) => !current)}
      >
        <StateBadge node={node} index={workflows} />
        <span className="text-ink-faint">▾</span>
      </button>
      {open && (
        <ul
          role="listbox"
          data-testid="state-options"
          className="absolute z-20 mt-1 min-w-40 rounded border border-line bg-surface-2 py-1 shadow-xl"
        >
          {(workflow?.states ?? []).map((state) => {
            const enabled = allowed(state.key);
            return (
              <li key={state.key}>
                <button
                  type="button"
                  role="option"
                  aria-selected={state.key === node.state}
                  disabled={!enabled}
                  title={enabled ? state.category : 'not a permitted transition from here'}
                  className={`flex w-full items-center gap-2 px-2 py-1 text-left ${
                    enabled ? 'hover:bg-surface-3' : 'cursor-not-allowed opacity-40'
                  }`}
                  onClick={() => {
                    setOpen(false);
                    if (state.key !== node.state) onPick(state.key);
                  }}
                >
                  <span
                    className="size-2 rounded-full"
                    style={{ backgroundColor: state.color ?? '#64748b' }}
                  />
                  <span>{state.label}</span>
                  <span className="ml-auto text-[10px] text-ink-faint">{state.category}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/**
 * The path segment.
 *
 * Separate from the title on purpose, because they are separate things: the title is prose and
 * changing it costs nothing, while the slug is the last segment of the path and changing it *is*
 * a move — it rewrites the path of every descendant and leaves an alias behind so every old path
 * and every stored reference still resolves. Hiding that behind the title field would make a
 * cheap edit and an expensive one look identical.
 */
function SlugEditor({
  node,
  onCommit,
}: {
  node: Node;
  onCommit: (slug: string) => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState(node.slug);
  return (
    <Field label="slug">
      <input
        data-testid="node-slug"
        aria-label="Path segment"
        size={Math.max(6, draft.length)}
        className="rounded border border-transparent bg-surface-2 px-1.5 py-0.5 font-mono outline-none focus:border-accent"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          const trimmed = draft.trim();
          if (trimmed !== '' && trimmed !== node.slug) onCommit(trimmed);
          else setDraft(node.slug);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
          if (event.key === 'Escape') {
            setDraft(node.slug);
            event.currentTarget.blur();
          }
        }}
      />
    </Field>
  );
}

/**
 * Assignment, for both of the fields that carry it.
 *
 * The owner (`assigneeId`, whose column keeps its M1 name) and the PM (`pmId`, added in 0006) are
 * the same shape of question — which principal — so they are the same control twice rather than
 * two that drift apart.
 *
 * **Agents are first-class here, and are labelled as such.** Both columns take a principal of any
 * `kind`; an agent being the PM in charge of a branch is what M3 is for. The options are grouped
 * by kind so the list reads as "people, then agents", and every non-human option also carries its
 * kind in its own text — because a `<select>` shows only the chosen option when it is closed, and
 * a group heading nobody can see while the picker is shut would not distinguish anything.
 *
 * **Setting either field needs the `assign` verb**, which a contractor holds only inside a grant.
 * There is no way to know that from here — reading grants is itself an `admin` call — so the
 * control is offered, the write is optimistic, and a 403 rolls the value back and shows the
 * server's sentence, which names the role, the verb and the node.
 */
function PrincipalPicker({
  label,
  testId,
  ariaLabel,
  value,
  onPick,
}: {
  label: string;
  testId: string;
  ariaLabel: string;
  value: string | null;
  onPick: (principalId: string | null) => void;
}): React.JSX.Element {
  const principals = usePrincipals();
  // A disabled account stays in the list while it still holds the field, so the picker never
  // silently reads as "unassigned" for a node that is in fact assigned to somebody who left.
  const selectable = (principals.data ?? []).filter(
    (principal) => principal.disabledAt === null || principal.id === value,
  );

  const groups: { kind: Principal['kind']; heading: string; members: Principal[] }[] = [
    { kind: 'human', heading: 'people', members: [] },
    { kind: 'agent', heading: 'agents', members: [] },
    { kind: 'service', heading: 'services', members: [] },
  ];
  for (const principal of selectable) {
    groups.find((group) => group.kind === principal.kind)?.members.push(principal);
  }

  return (
    <Field label={label}>
      <select
        data-testid={testId}
        aria-label={ariaLabel}
        className="rounded border border-line bg-surface-2 px-1.5 py-0.5"
        value={value ?? ''}
        onChange={(event) => onPick(event.target.value === '' ? null : event.target.value)}
      >
        <option value="">unassigned</option>
        {groups
          .filter((group) => group.members.length > 0)
          .map((group) => (
            <optgroup key={group.kind} label={group.heading}>
              {group.members.map((principal) => (
                <option key={principal.id} value={principal.id}>
                  {principal.displayName} ({principal.handle})
                  {principal.kind === 'human' ? '' : ` · ${principal.kind}`}
                </option>
              ))}
            </optgroup>
          ))}
      </select>
    </Field>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <span className="flex items-center gap-1.5">
      <span className="text-ink-faint">{label}</span>
      {children}
    </span>
  );
}

export function SectionTitle({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <h2 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
      {children}
    </h2>
  );
}

function EditableTitle({
  value,
  onCommit,
}: {
  value: string;
  onCommit: (value: string) => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState(value);
  return (
    <input
      data-testid="node-title"
      aria-label="Node title"
      className="mt-1 w-full bg-transparent text-2xl font-semibold text-ink outline-none focus:bg-surface-2"
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        const trimmed = draft.trim();
        if (trimmed !== '' && trimmed !== value) onCommit(trimmed);
        else setDraft(value);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') {
          setDraft(value);
          event.currentTarget.blur();
        }
      }}
    />
  );
}

function EditableText({
  value,
  placeholder,
  rows = 2,
  onCommit,
}: {
  value: string;
  placeholder: string;
  rows?: number;
  onCommit: (value: string) => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState(value);
  return (
    <textarea
      rows={rows}
      aria-label={placeholder}
      placeholder={placeholder}
      className="w-full resize-y rounded border border-line bg-surface-1 px-2 py-1.5 outline-none focus:border-accent"
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== value) onCommit(draft.trim());
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          setDraft(value);
          event.currentTarget.blur();
        }
      }}
    />
  );
}
