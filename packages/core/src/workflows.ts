import { and, asc, eq } from 'drizzle-orm';
import { type Executor, workflow, workflowState, workflowTransition } from '@lattice/db';
import type { StateCategory, Workflow, WorkflowState } from '@lattice/schema';
import { InvalidStateError, InvalidTransitionError, NotFoundError } from './errors.js';

/**
 * Workflow reads and state validation.
 *
 * Nothing in this file — or anywhere else in the codebase — branches on a particular state key.
 * `blockout`, `in_review`, and `awaiting_vo` are rows. The only vocabulary code may depend on is
 * `StateCategory`, which is fixed in the schema package and in a CHECK constraint.
 */

export async function loadWorkflow(exec: Executor, workflowId: string): Promise<Workflow> {
  const [wf] = await exec.select().from(workflow).where(eq(workflow.id, workflowId)).limit(1);
  if (!wf) {
    throw new NotFoundError(`workflow ${workflowId} not found`, { workflowId });
  }

  const states = await exec
    .select()
    .from(workflowState)
    .where(eq(workflowState.workflowId, workflowId))
    .orderBy(asc(workflowState.position));

  const transitions = await exec
    .select()
    .from(workflowTransition)
    .where(eq(workflowTransition.workflowId, workflowId));

  return {
    id: wf.id,
    key: wf.key,
    label: wf.label,
    enforceTransitions: wf.enforceTransitions,
    plugin: wf.plugin,
    states: states.map((s): WorkflowState => ({
      key: s.key,
      label: s.label,
      category: s.category,
      color: s.color,
      position: s.position,
      isInitial: s.isInitial,
    })),
    transitions: transitions.map((t) => ({ fromState: t.fromState, toState: t.toState })),
  };
}

export async function loadWorkflowByKey(exec: Executor, key: string): Promise<Workflow> {
  const [wf] = await exec
    .select({ id: workflow.id })
    .from(workflow)
    .where(eq(workflow.key, key))
    .limit(1);
  if (!wf) {
    throw new NotFoundError(`workflow '${key}' not found`, { workflowKey: key });
  }
  return loadWorkflow(exec, wf.id);
}

/**
 * The state a node enters when it is created under this workflow.
 *
 * Falls back to the first state by position when no state is flagged initial, because a workflow
 * with an ordered list and no explicit start still has an obvious answer, and refusing to create
 * the node would be a worse response to a data problem the user can see and fix.
 */
export async function resolveInitialState(
  exec: Executor,
  workflowId: string,
): Promise<{ key: string; category: StateCategory }> {
  const [initial] = await exec
    .select({ key: workflowState.key, category: workflowState.category })
    .from(workflowState)
    .where(and(eq(workflowState.workflowId, workflowId), eq(workflowState.isInitial, true)))
    .limit(1);
  if (initial) return initial;

  const [first] = await exec
    .select({ key: workflowState.key, category: workflowState.category })
    .from(workflowState)
    .where(eq(workflowState.workflowId, workflowId))
    .orderBy(asc(workflowState.position))
    .limit(1);
  if (first) return first;

  throw new InvalidStateError(`workflow ${workflowId} has no states`, { workflowId });
}

/**
 * Assert that `state` belongs to `workflowId`, and return its category.
 *
 * The database enforces this too, via the three-column foreign key on `node`. This check exists
 * so the caller gets "state 'approved' is not in workflow 'engineering'; valid states are todo,
 * in_progress, in_review, merged, blocked, dropped" instead of a constraint name.
 */
export async function assertStateInWorkflow(
  exec: Executor,
  workflowId: string,
  state: string,
): Promise<StateCategory> {
  const [match] = await exec
    .select({ category: workflowState.category })
    .from(workflowState)
    .where(and(eq(workflowState.workflowId, workflowId), eq(workflowState.key, state)))
    .limit(1);
  if (match) return match.category;

  const wf = await loadWorkflow(exec, workflowId);
  throw new InvalidStateError(
    `state '${state}' is not in workflow '${wf.key}'; valid states are ${wf.states.map((s) => s.key).join(', ')}`,
    { workflowId, workflowKey: wf.key, state, validStates: wf.states.map((s) => s.key) },
  );
}

/**
 * Check a transition, but only when the workflow asks for it.
 *
 * M1 records the transition graph and does not enforce it unless `enforce_transitions` is set.
 * A studio discovers its real graph by using the tool; a workflow that rejects moves on day one
 * gets worked around rather than corrected, and then the graph is wrong *and* unused.
 */
export async function assertTransitionAllowed(
  exec: Executor,
  workflowId: string,
  fromState: string,
  toState: string,
): Promise<void> {
  if (fromState === toState) return;

  const [wf] = await exec
    .select({ key: workflow.key, enforceTransitions: workflow.enforceTransitions })
    .from(workflow)
    .where(eq(workflow.id, workflowId))
    .limit(1);
  if (!wf || !wf.enforceTransitions) return;

  const [allowed] = await exec
    .select({ toState: workflowTransition.toState })
    .from(workflowTransition)
    .where(
      and(
        eq(workflowTransition.workflowId, workflowId),
        eq(workflowTransition.fromState, fromState),
        eq(workflowTransition.toState, toState),
      ),
    )
    .limit(1);
  if (allowed) return;

  const permitted = await exec
    .select({ toState: workflowTransition.toState })
    .from(workflowTransition)
    .where(
      and(
        eq(workflowTransition.workflowId, workflowId),
        eq(workflowTransition.fromState, fromState),
      ),
    );

  throw new InvalidTransitionError(
    `workflow '${wf.key}' does not allow '${fromState}' -> '${toState}'`,
    {
      workflowId,
      workflowKey: wf.key,
      fromState,
      toState,
      allowedTargets: permitted.map((p) => p.toState),
    },
  );
}
