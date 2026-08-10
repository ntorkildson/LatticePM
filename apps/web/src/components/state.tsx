import { useMemo } from 'react';
import type { Node, StateCategory, Workflow, WorkflowState } from '@lattice/schema';
import { useWorkflows } from '../api/queries.js';

/**
 * States, as the studio defined them.
 *
 * No state key appears in this file or anywhere else in the client. A node carries a
 * `workflowId` and a `state`; the workflow row carries that state's label, its colour, and the
 * fixed category it rolls up to. Everything the UI shows about a state is read from there, which
 * is what makes "rename every state and nothing breaks" true of the web app too.
 *
 * The one fixed vocabulary is `StateCategory`, and it is used only where a generic answer is
 * required: the fallback colour for a state whose workflow has not loaded yet, and the rollup
 * bar, which spans every workflow in a subtree at once.
 */

export interface WorkflowIndex {
  byId: Map<string, Workflow>;
  /** The workflow state row for a node, or undefined while the registry is still loading. */
  stateOf: (node: Pick<Node, 'workflowId' | 'state'>) => WorkflowState | undefined;
  loading: boolean;
}

export function useWorkflowIndex(): WorkflowIndex {
  const workflows = useWorkflows();
  return useMemo(() => {
    const byId = new Map((workflows.data ?? []).map((workflow) => [workflow.id, workflow]));
    return {
      byId,
      stateOf: (node) => byId.get(node.workflowId)?.states.find((s) => s.key === node.state),
      loading: workflows.isLoading,
    };
  }, [workflows.data, workflows.isLoading]);
}

/** Only reached before the workflow arrives, or for a state a workflow no longer defines. */
const CATEGORY_FALLBACK: Record<StateCategory, string> = {
  open: '#64748b',
  active: '#3b82f6',
  blocked: '#f97316',
  done: '#22c55e',
  dropped: '#4b5563',
};

export function stateColor(
  node: Pick<Node, 'state' | 'stateCategory' | 'workflowId'>,
  index: WorkflowIndex,
): string {
  return index.stateOf(node)?.color ?? CATEGORY_FALLBACK[node.stateCategory];
}

export function stateLabel(
  node: Pick<Node, 'state' | 'stateCategory' | 'workflowId'>,
  index: WorkflowIndex,
): string {
  return index.stateOf(node)?.label ?? node.state;
}

export function StateDot({
  node,
  index,
}: {
  node: Pick<Node, 'state' | 'stateCategory' | 'workflowId'>;
  index: WorkflowIndex;
}): React.JSX.Element {
  const color = stateColor(node, index);
  return (
    <span
      className="inline-block size-2 shrink-0 rounded-full"
      style={{ backgroundColor: color }}
      title={`${stateLabel(node, index)} (${node.stateCategory})`}
      data-testid="state-dot"
      data-state={node.state}
      data-category={node.stateCategory}
    />
  );
}

export function StateBadge({
  node,
  index,
}: {
  node: Pick<Node, 'state' | 'stateCategory' | 'workflowId'>;
  index: WorkflowIndex;
}): React.JSX.Element {
  const color = stateColor(node, index);
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 text-[11px] font-medium"
      style={{ backgroundColor: `${color}22`, color }}
      data-testid="state-badge"
      data-state={node.state}
    >
      <span className="size-1.5 rounded-full" style={{ backgroundColor: color }} />
      {stateLabel(node, index)}
    </span>
  );
}
