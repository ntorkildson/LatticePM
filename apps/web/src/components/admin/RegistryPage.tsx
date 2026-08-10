import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { STATE_CATEGORIES, type StateCategory, type Workflow } from '@lattice/schema';
import { queryKeys } from '../../api/keys.js';
import { useFacetVocabulary, useNodeKinds, useWorkflows } from '../../api/queries.js';
import { describeError } from '../../lib/errors.js';
import { newIdempotencyKey } from '../../lib/idempotency.js';
import type { AdminSection } from '../../lib/router.js';
import { useLattice } from '../../state/lattice.js';
import { useToasts } from '../toast.js';

/**
 * The registry.
 *
 * Without these screens the studio cannot actually build its own taxonomy, which is the point of
 * D1 and D2 — the tool ships with no roots, no facet vocabulary, and four example workflows that
 * are ordinary rows. A tool whose states can only be changed by editing a migration has fixed
 * states in practice, and fixed states are the thing that was rejected.
 *
 * Deliberately plain. These are edited rarely and by one person; the tree and the search box are
 * where effort belongs.
 */
export function RegistryPage({ section }: { section: AdminSection }): React.JSX.Element {
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 overflow-auto p-6">
      <nav className="flex gap-4 border-b border-line pb-2 text-[12px]">
        {(
          [
            ['workflows', 'Workflows'],
            ['kinds', 'Node kinds'],
            ['facets', 'Facet vocabulary'],
          ] as [AdminSection, string][]
        ).map(([key, label]) => (
          <a
            key={key}
            href={`#/admin/${key}`}
            className={section === key ? 'text-accent' : 'text-ink-dim hover:text-ink'}
          >
            {label}
          </a>
        ))}
      </nav>

      {section === 'workflows' && <WorkflowsPanel />}
      {section === 'kinds' && <NodeKindsPanel />}
      {section === 'facets' && <FacetsPanel />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

function WorkflowsPanel(): React.JSX.Element {
  const workflows = useWorkflows();
  const [creating, setCreating] = useState(false);

  return (
    <section className="flex flex-col gap-4" data-testid="workflows-panel">
      <header className="flex items-baseline justify-between">
        <h1 className="text-lg font-semibold">Workflows</h1>
        <button
          type="button"
          className="rounded border border-line bg-surface-2 px-2 py-1 text-[12px] hover:bg-surface-3"
          onClick={() => setCreating((current) => !current)}
        >
          {creating ? 'cancel' : 'new workflow'}
        </button>
      </header>

      <p className="text-[12px] text-ink-dim">
        A workflow is a named, editable list of states. Nothing in the code knows any state key —
        rename every one of them and nothing breaks. Each state maps to one of the five fixed
        categories, and that mapping is what makes cross-discipline rollups mean anything.
      </p>

      {creating && <CreateWorkflowForm onDone={() => setCreating(false)} />}

      {(workflows.data ?? []).map((workflow) => (
        <WorkflowEditor key={workflow.id} workflow={workflow} />
      ))}
    </section>
  );
}

function WorkflowEditor({ workflow }: { workflow: Workflow }): React.JSX.Element {
  const { client } = useLattice();
  const queryClient = useQueryClient();
  const toasts = useToasts();
  const [states, setStates] = useState(() =>
    [...workflow.states].sort((a, b) => a.position - b.position),
  );
  const [enforce, setEnforce] = useState(workflow.enforceTransitions);
  const [dirty, setDirty] = useState(false);

  const update = (index: number, patch: Partial<(typeof states)[number]>): void => {
    setStates((current) =>
      current.map((state, i) => (i === index ? { ...state, ...patch } : state)),
    );
    setDirty(true);
  };

  const move = (index: number, delta: number): void => {
    const target = index + delta;
    if (target < 0 || target >= states.length) return;
    const next = [...states];
    const [row] = next.splice(index, 1);
    next.splice(target, 0, row!);
    setStates(next.map((state, position) => ({ ...state, position })));
    setDirty(true);
  };

  const save = (): void => {
    void client.workflows
      .update(
        workflow.id,
        {
          enforceTransitions: enforce,
          states: states.map((state) => ({
            key: state.key,
            label: state.label,
            category: state.category,
            color: state.color ?? null,
            isInitial: state.isInitial,
          })),
        },
        { idempotencyKey: newIdempotencyKey('workflow-update') },
      )
      .then(() => {
        setDirty(false);
        return queryClient.invalidateQueries({ queryKey: queryKeys.workflows() });
      })
      .catch((error: unknown) => toasts.push({ tone: 'error', message: describeError(error) }));
  };

  return (
    <article className="rounded border border-line p-3" data-testid="workflow-editor">
      <header className="flex items-baseline gap-3">
        <h2 className="font-medium">{workflow.label}</h2>
        <code className="text-[11px] text-ink-faint">{workflow.key}</code>
        <label className="ml-auto flex items-center gap-1.5 text-[12px] text-ink-dim">
          <input
            type="checkbox"
            checked={enforce}
            onChange={(event) => {
              setEnforce(event.target.checked);
              setDirty(true);
            }}
          />
          enforce transitions
        </label>
      </header>

      <table className="mt-2 w-full text-[12px]">
        <thead className="text-ink-faint">
          <tr>
            <th className="text-left font-normal">key</th>
            <th className="text-left font-normal">label</th>
            <th className="text-left font-normal">category</th>
            <th className="text-left font-normal">colour</th>
            <th className="text-left font-normal">initial</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {states.map((state, index) => (
            <tr key={state.key}>
              <td className="pr-2 font-mono">{state.key}</td>
              <td className="pr-2">
                <input
                  aria-label={`Label for ${state.key}`}
                  className="w-full rounded border border-line bg-surface px-1"
                  value={state.label}
                  onChange={(event) => update(index, { label: event.target.value })}
                />
              </td>
              <td className="pr-2">
                <select
                  aria-label={`Category for ${state.key}`}
                  className="rounded border border-line bg-surface px-1"
                  value={state.category}
                  onChange={(event) =>
                    update(index, { category: event.target.value as StateCategory })
                  }
                >
                  {STATE_CATEGORIES.map((category) => (
                    <option key={category} value={category}>
                      {category}
                    </option>
                  ))}
                </select>
              </td>
              <td className="pr-2">
                <input
                  type="color"
                  aria-label={`Colour for ${state.key}`}
                  className="h-5 w-8 bg-transparent"
                  value={state.color ?? '#64748b'}
                  onChange={(event) => update(index, { color: event.target.value })}
                />
              </td>
              <td className="pr-2">
                <input
                  type="radio"
                  name={`initial-${workflow.id}`}
                  aria-label={`Make ${state.key} the initial state`}
                  checked={state.isInitial}
                  onChange={() => {
                    setStates((current) =>
                      current.map((s, i) => ({ ...s, isInitial: i === index })),
                    );
                    setDirty(true);
                  }}
                />
              </td>
              <td className="text-right">
                <button
                  type="button"
                  aria-label={`Move ${state.key} up`}
                  className="px-1 text-ink-faint hover:text-ink"
                  onClick={() => move(index, -1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  aria-label={`Move ${state.key} down`}
                  className="px-1 text-ink-faint hover:text-ink"
                  onClick={() => move(index, 1)}
                >
                  ↓
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-2 flex items-center gap-3">
        <button
          type="button"
          disabled={!dirty}
          onClick={save}
          className="rounded border border-line bg-surface-2 px-2 py-1 text-[12px] disabled:opacity-40"
        >
          Save
        </button>
        <span className="text-[11px] text-ink-faint">
          Removing a state that nodes still hold is refused by the database, not by this screen.
        </span>
      </div>
    </article>
  );
}

function CreateWorkflowForm({ onDone }: { onDone: () => void }): React.JSX.Element {
  const { client } = useLattice();
  const queryClient = useQueryClient();
  const toasts = useToasts();
  const [key, setKey] = useState('');
  const [label, setLabel] = useState('');
  const [stateText, setStateText] = useState('todo:open\nin_progress:active\ndone:done');

  return (
    <form
      className="flex flex-col gap-2 rounded border border-line p-3"
      data-testid="create-workflow"
      onSubmit={(event) => {
        event.preventDefault();
        const states = stateText
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '')
          .map((line) => {
            const [stateKey, category] = line.split(':');
            return {
              key: (stateKey ?? '').trim(),
              label: titleCase((stateKey ?? '').trim()),
              category: (category ?? 'open').trim() as StateCategory satisfies StateCategory,
            };
          });
        void client.workflows
          .create(
            {
              key,
              label: label === '' ? key : label,
              enforceTransitions: false,
              states,
              transitions: [],
            },
            { idempotencyKey: newIdempotencyKey('workflow') },
          )
          .then(() => {
            onDone();
            return queryClient.invalidateQueries({ queryKey: queryKeys.workflows() });
          })
          .catch((error: unknown) => toasts.push({ tone: 'error', message: describeError(error) }));
      }}
    >
      <div className="flex gap-2">
        <input
          aria-label="Workflow key"
          placeholder="key (e.g. audio)"
          value={key}
          onChange={(event) => setKey(event.target.value)}
          className="rounded border border-line bg-surface px-2 py-1 font-mono"
        />
        <input
          aria-label="Workflow label"
          placeholder="Label"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          className="flex-1 rounded border border-line bg-surface px-2 py-1"
        />
      </div>
      <label className="text-[11px] text-ink-faint">
        one state per line, <code>key:category</code> — categories are {STATE_CATEGORIES.join(', ')}
      </label>
      <textarea
        aria-label="States"
        rows={5}
        value={stateText}
        onChange={(event) => setStateText(event.target.value)}
        className="rounded border border-line bg-surface px-2 py-1 font-mono text-[12px]"
      />
      <button
        type="submit"
        className="self-start rounded border border-line bg-surface-2 px-2 py-1 text-[12px] hover:bg-surface-3"
      >
        Create workflow
      </button>
    </form>
  );
}

function titleCase(value: string): string {
  const words = value.split(/[_-]/).filter((word) => word !== '');
  if (words.length === 0) return value;
  return words.map((word, index) => (index === 0 ? capitalise(word) : word)).join(' ');
}

function capitalise(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

// ---------------------------------------------------------------------------
// Node kinds
// ---------------------------------------------------------------------------

function NodeKindsPanel(): React.JSX.Element {
  const kinds = useNodeKinds();
  const workflows = useWorkflows();
  const { client } = useLattice();
  const queryClient = useQueryClient();
  const toasts = useToasts();
  const [key, setKey] = useState('');
  const [label, setLabel] = useState('');
  const [workflowKey, setWorkflowKey] = useState('');

  const byId = new Map((workflows.data ?? []).map((workflow) => [workflow.id, workflow]));
  const effectiveWorkflow = workflowKey === '' ? (workflows.data?.[0]?.key ?? '') : workflowKey;

  return (
    <section className="flex flex-col gap-4" data-testid="kinds-panel">
      <h1 className="text-lg font-semibold">Node kinds</h1>
      <p className="text-[12px] text-ink-dim">
        A kind is what a node <em>is</em>, and it is where a node gets its workflow from at creation
        time. The resolved workflow is then stored on the node, so re-pointing a kind later cannot
        strand existing nodes on states their workflow no longer contains.
      </p>

      <table className="w-full text-[12px]">
        <thead className="text-ink-faint">
          <tr>
            <th className="text-left font-normal">key</th>
            <th className="text-left font-normal">label</th>
            <th className="text-left font-normal">workflow</th>
          </tr>
        </thead>
        <tbody>
          {(kinds.data ?? []).map((kind) => (
            <tr key={kind.key}>
              <td className="font-mono">{kind.key}</td>
              <td>{kind.label}</td>
              <td className="text-ink-dim">
                {byId.get(kind.workflowId)?.label ?? kind.workflowId}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (key === '') return;
          void client.nodeKinds
            .create(
              { key, label: label === '' ? key : label, workflowKey: effectiveWorkflow },
              { idempotencyKey: newIdempotencyKey('kind') },
            )
            .then(() => {
              setKey('');
              setLabel('');
              return queryClient.invalidateQueries({ queryKey: queryKeys.nodeKinds() });
            })
            .catch((error: unknown) =>
              toasts.push({ tone: 'error', message: describeError(error) }),
            );
        }}
      >
        <input
          aria-label="Kind key"
          placeholder="key"
          value={key}
          onChange={(event) => setKey(event.target.value)}
          className="rounded border border-line bg-surface px-2 py-1 font-mono"
        />
        <input
          aria-label="Kind label"
          placeholder="Label"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          className="rounded border border-line bg-surface px-2 py-1"
        />
        <select
          aria-label="Workflow"
          value={effectiveWorkflow}
          onChange={(event) => setWorkflowKey(event.target.value)}
          className="rounded border border-line bg-surface-2 px-2 py-1"
        >
          {(workflows.data ?? []).map((workflow) => (
            <option key={workflow.key} value={workflow.key}>
              {workflow.label}
            </option>
          ))}
        </select>
        <button
          type="submit"
          className="rounded border border-line bg-surface-2 px-2 py-1 hover:bg-surface-3"
        >
          Add kind
        </button>
      </form>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Facet vocabulary
// ---------------------------------------------------------------------------

function FacetsPanel(): React.JSX.Element {
  const vocabulary = useFacetVocabulary();
  const { client } = useLattice();
  const queryClient = useQueryClient();
  const toasts = useToasts();
  const [key, setKey] = useState('');
  const [values, setValues] = useState('');

  const refresh = (): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: queryKeys.facetVocabulary() });
  const fail = (error: unknown): void => {
    toasts.push({ tone: 'error', message: describeError(error) });
  };

  return (
    <section className="flex flex-col gap-4" data-testid="facets-panel">
      <h1 className="text-lg font-semibold">Facet vocabulary</h1>
      <p className="text-[12px] text-ink-dim">
        Nothing is seeded here — the vocabulary is yours. Values are enumerable so that a person or
        an agent picks from a list instead of inventing three spellings of the same platform.{' '}
        <code>facet:</code> search matches the values authored on a node today; inheritance into{' '}
        <code>facets_resolved</code>, so that a child matches what its parent carries, arrives in
        M2.
      </p>

      {(vocabulary.data ?? []).map((entry) => (
        <article key={entry.key} className="rounded border border-line p-3">
          <header className="flex items-baseline gap-2">
            <h2 className="font-mono">{entry.key}</h2>
            <span className="text-[11px] text-ink-faint">
              {entry.multi ? 'multi' : 'single'} · {entry.inheritable ? 'inheritable' : 'local'}
            </span>
          </header>
          <ul className="mt-1 flex flex-wrap gap-1.5">
            {entry.values.map((value) => (
              <li
                key={value.value}
                className="rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-ink-dim"
              >
                {value.value}
              </li>
            ))}
            {entry.values.length === 0 && (
              <li className="text-[11px] text-ink-faint">no values yet</li>
            )}
          </ul>
          <AddValues
            onAdd={(newValues) => {
              void client.facets
                .addValues(
                  entry.key,
                  { values: newValues },
                  { idempotencyKey: newIdempotencyKey('facet-values') },
                )
                .then(refresh)
                .catch(fail);
            }}
          />
        </article>
      ))}

      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (key === '') return;
          void client.facets
            .createKey(
              {
                key,
                multi: true,
                inheritable: true,
                values: values
                  .split(',')
                  .map((value) => value.trim())
                  .filter((value) => value !== ''),
              },
              { idempotencyKey: newIdempotencyKey('facet-key') },
            )
            .then(() => {
              setKey('');
              setValues('');
              return refresh();
            })
            .catch(fail);
        }}
      >
        <input
          aria-label="Facet key"
          placeholder="key (e.g. discipline)"
          value={key}
          onChange={(event) => setKey(event.target.value)}
          className="rounded border border-line bg-surface px-2 py-1 font-mono"
        />
        <input
          aria-label="Initial values"
          placeholder="art, code, design"
          value={values}
          onChange={(event) => setValues(event.target.value)}
          className="flex-1 rounded border border-line bg-surface px-2 py-1"
        />
        <button
          type="submit"
          className="rounded border border-line bg-surface-2 px-2 py-1 hover:bg-surface-3"
        >
          Add key
        </button>
      </form>
    </section>
  );
}

function AddValues({ onAdd }: { onAdd: (values: string[]) => void }): React.JSX.Element {
  const [text, setText] = useState('');
  return (
    <form
      className="mt-2 flex gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = text
          .split(',')
          .map((value) => value.trim())
          .filter((value) => value !== '');
        if (parsed.length === 0) return;
        onAdd(parsed);
        setText('');
      }}
    >
      <input
        aria-label="New values"
        placeholder="add values, comma separated"
        value={text}
        onChange={(event) => setText(event.target.value)}
        className="flex-1 rounded border border-line bg-surface px-2 py-1 text-[12px]"
      />
      <button
        type="submit"
        className="rounded border border-line bg-surface-2 px-2 text-[12px] hover:bg-surface-3"
      >
        Add
      </button>
    </form>
  );
}
