import { and, asc, eq, notInArray, sql } from 'drizzle-orm';
import {
  facetKey,
  facetValue,
  nodeKind,
  workflow,
  workflowState,
  workflowTransition,
  type Executor,
} from '@lattice/db';
import type {
  AddFacetValuesInput,
  CreateFacetKeyInput,
  CreateNodeKindInput,
  CreateWorkflowInput,
  FacetVocabularyEntry,
  NodeKind,
  UpdateWorkflowInput,
  Workflow,
} from '@lattice/schema';
import { authorize, type OperationContext } from './context.js';
import {
  ConflictError,
  NotFoundError,
  PG_ERRCODE,
  ValidationError,
  pgErrorCode,
} from './errors.js';
import { loadWorkflow } from './workflows.js';

/**
 * The registry: workflows, node kinds, and the facet vocabulary.
 *
 * All three are user-defined (D1, D2), which means all three need write paths that are not "edit
 * a migration". The rules that make them safe are in the database — a state a node still holds
 * cannot be deleted, a facet value in use cannot vanish — and the job here is to turn those
 * refusals into errors that name what to do about them.
 *
 * Nothing in this file branches on a particular workflow key, state key, or facet key. They are
 * rows.
 */

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

export async function listWorkflows(exec: Executor): Promise<Workflow[]> {
  const rows = await exec.select({ id: workflow.id }).from(workflow).orderBy(asc(workflow.key));
  const workflows: Workflow[] = [];
  for (const row of rows) {
    workflows.push(await loadWorkflow(exec, row.id));
  }
  return workflows;
}

/**
 * Insert a workflow and its states and transitions from a definition.
 *
 * Shared by `createWorkflow` and by template application so that a workflow created by a person
 * and one created by a template are the same rows written by the same code. The caller is
 * responsible for deciding what an existing key means — an error here, a skip there.
 */
export async function insertWorkflowDefinition(
  exec: Executor,
  definition: CreateWorkflowInput,
): Promise<string> {
  const [created] = await exec
    .insert(workflow)
    .values({
      key: definition.key,
      label: definition.label,
      enforceTransitions: definition.enforceTransitions,
    })
    .returning({ id: workflow.id });
  if (!created) throw new Error('workflow insert returned no row');

  const initialKey = definition.initialState ?? definition.states[0]!.key;
  await exec.insert(workflowState).values(
    definition.states.map((state, index) => ({
      workflowId: created.id,
      key: state.key,
      label: state.label,
      category: state.category,
      color: state.color ?? null,
      position: index,
      isInitial: state.key === initialKey,
    })),
  );

  if (definition.transitions.length > 0) {
    await exec.insert(workflowTransition).values(
      definition.transitions.map(([fromState, toState]) => ({
        workflowId: created.id,
        fromState,
        toState,
      })),
    );
  }

  return created.id;
}

export async function createWorkflow(
  ctx: OperationContext,
  definition: CreateWorkflowInput,
): Promise<Workflow> {
  authorize(ctx, 'admin', null);

  const [existing] = await ctx.exec
    .select({ id: workflow.id })
    .from(workflow)
    .where(eq(workflow.key, definition.key))
    .limit(1);
  if (existing) {
    throw new ConflictError(`a workflow with key '${definition.key}' already exists`, {
      key: definition.key,
      workflowId: existing.id,
    });
  }

  const id = await insertWorkflowDefinition(ctx.exec, definition);
  return loadWorkflow(ctx.exec, id);
}

/**
 * Replace a workflow's label, enforcement flag, states, and transitions.
 *
 * The two-pass position rewrite is not decoration. `UNIQUE (workflow_id, position)` and the
 * partial unique index on `is_initial` are checked per row, immediately, so reordering states in
 * place collides with the ordering that is still there. Parking every existing row at a negative
 * position first — a range no valid state can occupy — makes any permutation legal.
 */
export async function updateWorkflow(
  ctx: OperationContext,
  workflowId: string,
  patch: UpdateWorkflowInput,
): Promise<Workflow> {
  authorize(ctx, 'admin', null);
  const { exec } = ctx;

  const [existing] = await exec
    .select({ id: workflow.id })
    .from(workflow)
    .where(eq(workflow.id, workflowId))
    .limit(1);
  if (!existing) throw new NotFoundError(`workflow ${workflowId} not found`, { workflowId });

  if (patch.label !== undefined || patch.enforceTransitions !== undefined) {
    await exec
      .update(workflow)
      .set({
        ...(patch.label === undefined ? {} : { label: patch.label }),
        ...(patch.enforceTransitions === undefined
          ? {}
          : { enforceTransitions: patch.enforceTransitions }),
        updatedAt: sql`now()`,
      })
      .where(eq(workflow.id, workflowId));
  }

  if (patch.states !== undefined) {
    const states = patch.states;
    const initialKey = (states.find((s) => s.isInitial === true) ?? states[0]!).key;

    await exec.execute(sql`
      UPDATE workflow_state
         SET position = -position - 1, is_initial = false
       WHERE workflow_id = ${workflowId}::uuid
    `);

    for (const [index, state] of states.entries()) {
      await exec
        .insert(workflowState)
        .values({
          workflowId,
          key: state.key,
          label: state.label,
          category: state.category,
          color: state.color ?? null,
          position: index,
          isInitial: state.key === initialKey,
        })
        .onConflictDoUpdate({
          target: [workflowState.workflowId, workflowState.key],
          set: {
            label: state.label,
            category: state.category,
            color: state.color ?? null,
            position: index,
            isInitial: state.key === initialKey,
          },
        });
    }

    const keys = states.map((s) => s.key);
    try {
      await exec
        .delete(workflowState)
        .where(and(eq(workflowState.workflowId, workflowId), notInArray(workflowState.key, keys)));
    } catch (error) {
      if (pgErrorCode(error) === PG_ERRCODE.foreignKeyViolation) {
        throw new ConflictError(
          `cannot remove a state that nodes are still in; move those nodes to another state first`,
          { workflowId, keptStates: keys },
        );
      }
      throw error;
    }
  }

  if (patch.transitions !== undefined) {
    await exec.delete(workflowTransition).where(eq(workflowTransition.workflowId, workflowId));
    if (patch.transitions.length > 0) {
      try {
        await exec.insert(workflowTransition).values(
          patch.transitions.map(([fromState, toState]) => ({
            workflowId,
            fromState,
            toState,
          })),
        );
      } catch (error) {
        if (pgErrorCode(error) === PG_ERRCODE.foreignKeyViolation) {
          throw new ValidationError(
            'a transition references a state that is not in this workflow',
            { workflowId, transitions: patch.transitions },
          );
        }
        throw error;
      }
    }
  }

  return loadWorkflow(exec, workflowId);
}

// ---------------------------------------------------------------------------
// Node kinds
// ---------------------------------------------------------------------------

function toNodeKind(row: typeof nodeKind.$inferSelect): NodeKind {
  return {
    key: row.key,
    label: row.label,
    plugin: row.plugin,
    extSchema: row.extSchema as Record<string, unknown>,
    workflowId: row.workflowId,
  };
}

export async function listNodeKinds(exec: Executor): Promise<NodeKind[]> {
  const rows = await exec.select().from(nodeKind).orderBy(asc(nodeKind.key));
  return rows.map(toNodeKind);
}

export async function createNodeKind(
  ctx: OperationContext,
  input: CreateNodeKindInput,
): Promise<NodeKind> {
  authorize(ctx, 'admin', null);
  const { exec } = ctx;

  if (input.workflowId === undefined && input.workflowKey === undefined) {
    throw new ValidationError('a node kind needs a workflow: pass workflowId or workflowKey', {
      key: input.key,
    });
  }

  const [wf] = await exec
    .select({ id: workflow.id })
    .from(workflow)
    .where(
      input.workflowId === undefined
        ? eq(workflow.key, input.workflowKey!)
        : eq(workflow.id, input.workflowId),
    )
    .limit(1);
  if (!wf) {
    throw new NotFoundError(
      `workflow ${input.workflowId ?? `'${input.workflowKey}'`} not found`,
      input.workflowId === undefined
        ? { workflowKey: input.workflowKey }
        : { workflowId: input.workflowId },
    );
  }

  const [row] = await exec
    .insert(nodeKind)
    .values({
      key: input.key,
      label: input.label,
      workflowId: wf.id,
      ...(input.extSchema === undefined ? {} : { extSchema: input.extSchema }),
    })
    .onConflictDoNothing()
    .returning();

  if (!row) {
    throw new ConflictError(`a node kind with key '${input.key}' already exists`, {
      key: input.key,
    });
  }
  return toNodeKind(row);
}

// ---------------------------------------------------------------------------
// Facet vocabulary
// ---------------------------------------------------------------------------

/**
 * The whole facet vocabulary, keys with their values.
 *
 * This is the call an agent makes before it tags anything, and the reason facets are
 * registry-controlled at all: values are enumerable, so nobody has to guess between
 * `platform:switch` and `platform:nintendo-switch`.
 */
export async function listFacetVocabulary(exec: Executor): Promise<FacetVocabularyEntry[]> {
  const keys = await exec.select().from(facetKey).orderBy(asc(facetKey.key));
  const values = await exec
    .select()
    .from(facetValue)
    .orderBy(asc(facetValue.key), asc(facetValue.value));

  const byKey = new Map<string, { value: string; label: string | null }[]>();
  for (const row of values) {
    const list = byKey.get(row.key) ?? [];
    list.push({ value: row.value, label: row.label });
    byKey.set(row.key, list);
  }

  return keys.map((key) => ({
    key: key.key,
    valueType: key.valueType,
    multi: key.multi,
    inheritable: key.inheritable,
    description: key.description,
    values: byKey.get(key.key) ?? [],
  }));
}

function normaliseValues(
  values: readonly (string | { value: string; label?: string })[],
): { value: string; label: string | null }[] {
  return values.map((v) =>
    typeof v === 'string' ? { value: v, label: null } : { value: v.value, label: v.label ?? null },
  );
}

export async function createFacetKey(
  ctx: OperationContext,
  input: CreateFacetKeyInput,
): Promise<FacetVocabularyEntry> {
  authorize(ctx, 'admin', null);
  const { exec } = ctx;

  const [row] = await exec
    .insert(facetKey)
    .values({
      key: input.key,
      multi: input.multi,
      inheritable: input.inheritable,
      description: input.description ?? null,
    })
    .onConflictDoNothing()
    .returning();
  if (!row) {
    throw new ConflictError(`facet key '${input.key}' already exists`, { key: input.key });
  }

  const values = normaliseValues(input.values);
  if (values.length > 0) {
    await exec
      .insert(facetValue)
      .values(values.map((v) => ({ key: input.key, value: v.value, label: v.label })))
      .onConflictDoNothing();
  }

  return {
    key: row.key,
    valueType: row.valueType,
    multi: row.multi,
    inheritable: row.inheritable,
    description: row.description,
    values,
  };
}

export async function addFacetValues(
  ctx: OperationContext,
  key: string,
  input: AddFacetValuesInput,
): Promise<FacetVocabularyEntry> {
  authorize(ctx, 'admin', null);
  const { exec } = ctx;

  const [existing] = await exec.select().from(facetKey).where(eq(facetKey.key, key)).limit(1);
  if (!existing) {
    throw new NotFoundError(`facet key '${key}' does not exist; create it before adding values`, {
      key,
    });
  }

  await exec
    .insert(facetValue)
    .values(normaliseValues(input.values).map((v) => ({ key, value: v.value, label: v.label })))
    .onConflictDoUpdate({
      target: [facetValue.key, facetValue.value],
      set: { label: sql`excluded.label` },
    });

  const vocabulary = await listFacetVocabulary(exec);
  const entry = vocabulary.find((v) => v.key === key);
  if (!entry) throw new Error(`facet key '${key}' vanished while adding values`);
  return entry;
}
